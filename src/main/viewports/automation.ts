import { promises as fs } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Viewport } from './Viewport'
import { sleep } from '../util/serial'

/**
 * Deterministic element automation over CDP. Every function is scoped to ONE viewport;
 * nothing here can reach another viewport's page or session.
 *
 * Targets:
 *   - ref:      backendDOMNodeId from get_accessibility_tree / query_dom (most stable for agents)
 *   - selector: CSS selector, or "text=Sign in", or "xpath=//button[1]"
 */
export interface Target {
  selector?: string
  ref?: number
}

interface Resolved {
  objectId: string
  backendNodeId?: number
}

const FIND_FN = `function(sel){
  if (sel.startsWith('xpath=')) {
    return document.evaluate(sel.slice(6), document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
  }
  if (sel.startsWith('text=')) {
    const want = sel.slice(5).trim().toLowerCase();
    const exact = want.startsWith('"') && want.endsWith('"');
    const needle = exact ? want.slice(1, -1) : want;
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
    let best = null;
    for (let n = walker.currentNode; n; n = walker.nextNode()) {
      const el = n;
      if (['SCRIPT','STYLE','NOSCRIPT','TEMPLATE'].includes(el.tagName)) continue;
      const t = ((el.innerText ?? el.textContent) || '').trim().toLowerCase();
      const ok = exact ? t === needle : t.includes(needle);
      if (ok) best = el; // keep descending: last match is the deepest
    }
    if (!best) return null;
    return best.closest('a,button,[role=button],input,label,summary,select,textarea,[onclick]') || best;
  }
  return document.querySelector(sel);
}`

export async function resolveTarget(vp: Viewport, t: Target, timeoutMs = 10_000): Promise<Resolved> {
  if (t.ref !== undefined) {
    const { object } = await vp.cdp.send('DOM.resolveNode', { backendNodeId: t.ref })
    if (!object?.objectId) throw new Error(`ref ${t.ref} no longer exists (page changed). Re-query the DOM/AX tree.`)
    return { objectId: object.objectId, backendNodeId: t.ref }
  }
  if (!t.selector) throw new Error('Provide either "selector" or "ref".')
  const deadline = Date.now() + timeoutMs
  // Auto-wait: poll until the element exists (pages render asynchronously).
  for (;;) {
    const { result, exceptionDetails } = await vp.cdp.send('Runtime.evaluate', {
      expression: `(${FIND_FN})(${JSON.stringify(t.selector)})`,
      returnByValue: false
    })
    if (exceptionDetails) throw new Error(`Invalid selector "${t.selector}": ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    if (result?.objectId && result.subtype === 'node') return { objectId: result.objectId }
    if (Date.now() > deadline) throw new Error(`No element matches "${t.selector}" after ${timeoutMs} ms`)
    await sleep(150)
  }
}

async function callOn<T = any>(vp: Viewport, objectId: string, fn: string, args: unknown[] = []): Promise<T> {
  const { result, exceptionDetails } = await vp.cdp.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result?.value as T
}

const ACTIONABLE_FN = `function(){
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = this.getBoundingClientRect();
  const style = getComputedStyle(this);
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const visible = r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  const top = visible ? document.elementFromPoint(x, y) : null;
  const hit = !!top && (top === this || this.contains(top) || top.contains(this));
  const describe = (el) => el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0,2).join('.') : '') : null;
  // Input events are delivered in visual-viewport space (differs after pinch-zoom or
  // when a mobile page pans to keep a focused input visible).
  const vv = window.visualViewport;
  const sx = vv ? (x - vv.offsetLeft) * vv.scale : x, sy = vv ? (y - vv.offsetTop) * vv.scale : y;
  return { x: sx, y: sy, visible, hit, disabled: !!this.disabled, obscuredBy: hit ? null : describe(top) };
}`

export async function click(
  vp: Viewport,
  t: Target,
  opts: { button?: 'left' | 'right' | 'middle'; clickCount?: number; force?: boolean; timeoutMs?: number } = {}
): Promise<{ x: number; y: number }> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const deadline = Date.now() + timeoutMs
  const el = await resolveTarget(vp, t, timeoutMs)
  let state: { x: number; y: number; visible: boolean; hit: boolean; disabled: boolean; obscuredBy: string | null }
  // Actionability wait (visible, enabled, not covered by an overlay) — avoids flaky clicks.
  for (;;) {
    state = await callOn(vp, el.objectId, ACTIONABLE_FN)
    if (opts.force || (state.visible && state.hit && !state.disabled)) break
    if (Date.now() > deadline) {
      const why = !state.visible ? 'not visible' : state.disabled ? 'disabled' : `covered by <${state.obscuredBy}>`
      throw new Error(`Element is ${why}; pass force=true to click anyway.`)
    }
    await sleep(150)
  }
  if (vp.device.touch && (opts.button ?? 'left') === 'left' && (opts.clickCount ?? 1) === 1) {
    // Touch devices get a real tap. (Synthetic mouse events on a page with touch
    // emulation are converted to gestures and the CDP call can stall until timeout.)
    const k = vp.inputScale
    const pt = [{ x: state.x * k, y: state.y * k, radiusX: 4, radiusY: 4, force: 1, id: 1 }]
    await vp.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt })
    await vp.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    return { x: Math.round(state.x), y: Math.round(state.y) }
  }
  const button = opts.button ?? 'left'
  const clickCount = opts.clickCount ?? 1
  // Page CSS px -> scaled widget px (see Viewport.inputScale).
  const k = vp.inputScale
  const base = { x: state.x * k, y: state.y * k, button, clickCount }
  await vp.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y })
  await vp.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
  await vp.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  return { x: Math.round(state.x), y: Math.round(state.y) }
}

export async function fill(vp: Viewport, t: Target, value: string, opts: { clear?: boolean; timeoutMs?: number } = {}): Promise<string> {
  const el = await resolveTarget(vp, t, opts.timeoutMs)
  const kind = await callOn<string>(
    vp,
    el.objectId,
    `function(clear){
      this.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (this.tagName === 'SELECT') return 'select';
      this.focus();
      if (this.isContentEditable) {
        if (clear) { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
        return 'editable';
      }
      if (!('value' in this)) throw new Error('Element is not fillable: <' + this.tagName.toLowerCase() + '>');
      if (clear) this.select?.();
      return 'input';
    }`,
    [opts.clear !== false]
  )
  if (kind === 'select') {
    return callOn(
      vp,
      el.objectId,
      `function(v){
        const opt = [...this.options].find(o => o.value === v || o.textContent.trim() === v);
        if (!opt) throw new Error('No <option> with value or label ' + JSON.stringify(v));
        this.value = opt.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return this.value;
      }`,
      [value]
    )
  }
  if (value === '') {
    await vp.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
    await vp.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
  } else {
    // insertText goes through the real editing pipeline: React/Vue/Angular see native input events.
    await vp.cdp.send('Input.insertText', { text: value })
  }
  return callOn(vp, el.objectId, `function(){ return this.isContentEditable ? this.innerText : this.value }`)
}

// ---------------------------------------------------------------- keyboard

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, { code: `F${i + 1}`, keyCode: 112 + i }]))
}
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 }
const EDIT_COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' }

/** Accepts "Enter", "a", "Shift+Tab", "Control+A", "Meta+Enter". */
export async function pressKey(vp: Viewport, combo: string, repeat = 1): Promise<void> {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean)
  const keyName = parts.pop() ?? ''
  let modifiers = 0
  for (const m of parts) {
    const bit = MODIFIERS[m]
    if (bit === undefined) throw new Error(`Unknown modifier "${m}" in "${combo}"`)
    modifiers |= bit
  }
  let key = keyName
  let code: string
  let keyCode: number
  let text: string | undefined
  const known = KEYS[keyName] ?? KEYS[keyName.charAt(0).toUpperCase() + keyName.slice(1)]
  if (known) {
    key = keyName === 'Space' ? ' ' : (KEYS[keyName] ? keyName : keyName.charAt(0).toUpperCase() + keyName.slice(1))
    ;({ code, keyCode, text } = known)
  } else if (keyName.length === 1) {
    const ch = keyName
    const upper = ch.toUpperCase()
    code = /[a-z]/i.test(ch) ? `Key${upper}` : /\d/.test(ch) ? `Digit${ch}` : ''
    keyCode = upper.charCodeAt(0)
    const shift = (modifiers & 8) !== 0
    key = shift ? upper : ch
    text = modifiers & ~8 ? undefined : key // no text when Ctrl/Alt/Meta held
  } else {
    throw new Error(`Unknown key "${keyName}". Use a single character or one of: ${Object.keys(KEYS).join(', ')}`)
  }
  const commands = modifiers & (2 | 4) && keyName.length === 1 && EDIT_COMMANDS[keyName.toLowerCase()] ? [EDIT_COMMANDS[keyName.toLowerCase()]] : undefined
  for (let i = 0; i < repeat; i++) {
    await vp.cdp.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers,
      text,
      unmodifiedText: text,
      commands
    })
    await vp.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers })
  }
}

// ---------------------------------------------------------------- scroll

export async function scroll(
  vp: Viewport,
  opts: { target?: Target; deltaX?: number; deltaY?: number; to?: 'top' | 'bottom' }
): Promise<{ scrollX: number; scrollY: number; scrollHeight: number }> {
  if (opts.target && (opts.target.selector || opts.target.ref !== undefined)) {
    const el = await resolveTarget(vp, opts.target)
    await callOn(vp, el.objectId, `function(){ this.scrollIntoView({ block: 'center', behavior: 'instant' }) }`)
  } else if (opts.to) {
    await vp.cdp.send('Runtime.evaluate', {
      expression: opts.to === 'top' ? 'window.scrollTo(0,0)' : 'window.scrollTo(0, document.scrollingElement.scrollHeight)'
    })
  } else {
    // Real wheel event at the viewport centre: scrolls whatever scroll container is under it.
    const d = vp.device
    await vp.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: (d.width / 2) * vp.inputScale,
      y: (d.height / 2) * vp.inputScale,
      deltaX: opts.deltaX ?? 0,
      deltaY: opts.deltaY ?? 0
    })
    await sleep(120)
  }
  const { result } = await vp.cdp.send('Runtime.evaluate', {
    expression: '({ scrollX, scrollY, scrollHeight: document.scrollingElement.scrollHeight })',
    returnByValue: true
  })
  return result.value
}

// ---------------------------------------------------------------- upload

/**
 * Uploads are restricted to allow-listed folders: a remote agent must not be able to
 * attach arbitrary local files (e.g. ~/.ssh) to a web form. Agents without local files
 * can send content_base64, which is written under <userData>/uploads/<uuid>/.
 */
export async function localFiles(files: LocalFile[], allowedRoots: string[], uploadsDir: string): Promise<string[]> {
  const real: string[] = []
  for (const f of files) {
    if (f.contentBase64 !== undefined) {
      const dir = join(uploadsDir, randomUUID())
      await fs.mkdir(dir, { recursive: true })
      const p = join(dir, basename(f.name || 'upload.bin'))
      await fs.writeFile(p, Buffer.from(f.contentBase64, 'base64'))
      real.push(p)
    } else if (f.path) {
      const abs = await fs.realpath(resolve(f.path))
      const ok = [uploadsDir, ...allowedRoots].some((root) => abs === root || abs.startsWith(resolve(root) + sep))
      if (!ok) throw new Error(`Path not in an allowed upload root: ${abs}. Allowed: ${[uploadsDir, ...allowedRoots].join(', ')}`)
      real.push(abs)
    }
  }
  if (real.length === 0) throw new Error('No files given.')
  return real
}

export interface LocalFile {
  path?: string
  name?: string
  contentBase64?: string
}

export async function uploadFile(vp: Viewport, t: Target, files: LocalFile[], allowedRoots: string[], uploadsDir: string): Promise<string[]> {
  const real = await localFiles(files, allowedRoots, uploadsDir)
  const el = await resolveTarget(vp, t)
  const isFile = await callOn<boolean>(vp, el.objectId, `function(){ return this.tagName === 'INPUT' && this.type === 'file' }`)
  if (!isFile) throw new Error('Target is not an <input type="file">. Target the input itself (it may be visually hidden).')
  await vp.cdp.send('DOM.setFileInputFiles', { files: real, objectId: el.objectId })
  return real
}

// ---------------------------------------------------------------- inspection

export interface DomMatch {
  ref?: number
  tag: string
  text: string
  attributes: Record<string, string>
  rect: { x: number; y: number; width: number; height: number }
  visible: boolean
}

export async function queryDom(vp: Viewport, selector: string, limit = 20, includeHtml = false): Promise<DomMatch[]> {
  const { result, exceptionDetails } = await vp.cdp.send('Runtime.evaluate', {
    expression: `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).slice(0, ${Math.max(1, Math.min(limit, 200))})`,
    returnByValue: false
  })
  if (exceptionDetails) throw new Error(`Invalid selector: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
  if (!result?.objectId) return []
  const { result: props } = await vp.cdp.send('Runtime.getProperties', { objectId: result.objectId, ownProperties: true })
  const out: DomMatch[] = []
  for (const p of props as any[]) {
    if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue
    const info = await callOn<Omit<DomMatch, 'ref'>>(
      vp,
      p.value.objectId,
      `function(includeHtml){
        const r = this.getBoundingClientRect();
        const s = getComputedStyle(this);
        const attributes = {};
        for (const a of this.attributes) if (a.value.length < 300) attributes[a.name] = a.value;
        if ('value' in this && typeof this.value === 'string') attributes['(value)'] = this.value;
        const o = { tag: this.tagName.toLowerCase(), text: (this.innerText || this.textContent || '').trim().replace(/\\s+/g,' ').slice(0, 200),
          attributes, rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          visible: r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' };
        if (includeHtml) o.html = this.outerHTML.slice(0, 2000);
        return o;
      }`,
      [includeHtml]
    )
    const { node } = await vp.cdp.send('DOM.describeNode', { objectId: p.value.objectId }).catch(() => ({ node: undefined as any }))
    out.push({ ref: node?.backendNodeId, ...info })
  }
  return out
}

interface AXNode {
  nodeId: string
  ignored: boolean
  role?: { value: string }
  name?: { value: string }
  value?: { value: unknown }
  properties?: { name: string; value: { value: unknown } }[]
  childIds?: string[]
  parentId?: string
  backendDOMNodeId?: number
}

const NOISE_ROLES = new Set(['generic', 'none', 'presentation', 'LineBreak'])
const TEXT_ROLES = new Set(['StaticText', 'InlineTextBox'])
const INTERESTING_PROPS = ['checked', 'selected', 'expanded', 'disabled', 'required', 'focused', 'level', 'invalid', 'pressed']

/**
 * Compact, LLM-friendly accessibility snapshot. Each interactive node carries
 * [ref=N] (backendDOMNodeId) that click/fill/... accept directly.
 */
export async function accessibilityTree(vp: Viewport, opts: { rootSelector?: string; maxNodes?: number; interestingOnly?: boolean } = {}): Promise<string> {
  const { nodes } = (await vp.cdp.send('Accessibility.getFullAXTree')) as { nodes: AXNode[] }
  const byId = new Map(nodes.map((n) => [n.nodeId, n]))
  let root = nodes.find((n) => !n.parentId) ?? nodes[0]
  if (opts.rootSelector) {
    const el = await resolveTarget(vp, { selector: opts.rootSelector }, 3000)
    const { node } = await vp.cdp.send('DOM.describeNode', { objectId: el.objectId })
    root = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId) ?? root
  }
  const maxNodes = opts.maxNodes ?? 800
  const interestingOnly = opts.interestingOnly !== false
  const lines: string[] = []
  let count = 0
  const walk = (n: AXNode | undefined, depth: number) => {
    if (!n || count >= maxNodes) return
    const role = n.role?.value ?? ''
    const name = (n.name?.value ?? '').toString().trim()
    const skip = n.ignored || (interestingOnly && NOISE_ROLES.has(role) && !name) || (interestingOnly && TEXT_ROLES.has(role) && (n.parentId ? !!byId.get(n.parentId)?.name?.value : true))
    let nextDepth = depth
    if (!skip) {
      const props = (n.properties ?? [])
        .filter((p) => INTERESTING_PROPS.includes(p.name) && p.value?.value !== false && p.value?.value !== 'false' && p.value?.value !== undefined)
        .map((p) => (p.value.value === true ? p.name : `${p.name}=${p.value.value}`))
      const value = n.value?.value !== undefined && n.value.value !== '' ? ` value=${JSON.stringify(n.value.value)}` : ''
      const ref = n.backendDOMNodeId !== undefined ? ` [ref=${n.backendDOMNodeId}]` : ''
      lines.push(`${'  '.repeat(depth)}- ${role}${name ? ` ${JSON.stringify(name.slice(0, 120))}` : ''}${value}${props.length ? ` [${props.join(', ')}]` : ''}${ref}`)
      count++
      nextDepth = depth + 1
    }
    for (const c of n.childIds ?? []) walk(byId.get(c), nextDepth)
  }
  walk(root, 0)
  if (count >= maxNodes) lines.push(`… truncated at ${maxNodes} nodes (use root_selector to narrow)`)
  return lines.join('\n')
}

export async function waitFor(
  vp: Viewport,
  opts: { selector?: string; state?: 'attached' | 'visible' | 'hidden' | 'detached'; text?: string; urlContains?: string; timeoutMs?: number }
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000
  const deadline = Date.now() + timeoutMs
  const state = opts.state ?? 'visible'
  let last = { attached: false, visible: false, text: false, count: 0 }
  for (;;) {
    let ok = true
    if (opts.urlContains) ok &&= vp.wc.getURL().includes(opts.urlContains)
    if (ok && (opts.selector || opts.text)) {
      // CSS selectors can match several elements (e.g. hidden inputs before the real one):
      // "visible" means ANY match is visible, "hidden" means NONE is, and text is checked on
      // the visible matches when there are any.
      const { result } = await vp.cdp.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const find = ${FIND_FN};
          const sel = ${JSON.stringify(opts.selector ?? null)};
          const text = ${JSON.stringify(opts.text ?? null)};
          let els;
          if (!sel) els = [document.body];
          else if (sel.startsWith('text=') || sel.startsWith('xpath=')) { const e = find(sel); els = e ? [e] : []; }
          else els = [...document.querySelectorAll(sel)];
          const isVisible = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
          const shown = els.filter(isVisible);
          const pool = shown.length ? shown : els;
          return { attached: els.length > 0, visible: shown.length > 0, count: els.length,
                   text: text === null || pool.some(el => (el.innerText || el.textContent || '').includes(text)) };
        })()`
      })
      const v = result?.value ?? { attached: false, visible: false, text: false, count: 0 }
      last = v
      const stateOk = state === 'attached' ? v.attached : state === 'visible' ? v.visible : state === 'hidden' ? !v.visible : !v.attached
      ok &&= stateOk && v.text
    }
    if (ok) return
    if (Date.now() > deadline) {
      let why = ''
      if (opts.urlContains && !vp.wc.getURL().includes(opts.urlContains)) why = ` URL is ${vp.wc.getURL()}.`
      else if (opts.selector && state === 'visible' && last.attached && !last.visible)
        why = ` ${last.count} element(s) match "${opts.selector}" but all are hidden.`
      else if (opts.selector && !last.attached && state !== 'detached') why = ` Nothing matches "${opts.selector}".`
      else if (opts.text && !last.text) why = ` Text ${JSON.stringify(opts.text)} not found.`
      throw new Error(`wait_for timed out after ${timeoutMs} ms (${JSON.stringify(opts)}).${why}`)
    }
    await sleep(150)
  }
}

export async function evaluate(vp: Viewport, script: string, timeoutMs = 10_000): Promise<unknown> {
  const { result, exceptionDetails } = await vp.cdp.send('Runtime.evaluate', {
    expression: script,
    returnByValue: true,
    awaitPromise: true,
    timeout: timeoutMs,
    userGesture: true
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
  return result?.value
}

// ---------------------------------------------------------------- screenshots

export async function screenshot(
  vp: Viewport,
  opts: { fullPage?: boolean; format?: 'png' | 'jpeg'; quality?: number; resolution?: 'css' | 'device' } = {}
): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  const format = opts.format ?? 'png'
  const d = vp.device
  const factor = opts.resolution === 'device' ? 1 : 1 / d.deviceScaleFactor
  let width = d.width
  let height = d.height
  if (opts.fullPage) {
    const m = await vp.cdp.send('Page.getLayoutMetrics')
    width = Math.ceil(m.cssContentSize?.width ?? m.contentSize.width)
    height = Math.min(Math.ceil(m.cssContentSize?.height ?? m.contentSize.height), 16_000)
  }
  const params: Record<string, unknown> = {
    format,
    quality: format === 'jpeg' ? (opts.quality ?? 80) : undefined,
    captureBeyondViewport: !!opts.fullPage,
    fromSurface: true,
    clip: { x: 0, y: 0, width, height, scale: factor }
  }
  try {
    const { data } = await Promise.race([
      vp.cdp.send('Page.captureScreenshot', params),
      sleep(8000).then(() => {
        throw new Error('captureScreenshot timeout')
      })
    ])
    return { data, mimeType: `image/${format}`, width: Math.round(width * factor * d.deviceScaleFactor), height: Math.round(height * factor * d.deviceScaleFactor) }
  } catch {
    // Hidden/occluded views may not produce compositor frames: fall back to Electron's capture.
    const img = await vp.wc.capturePage(undefined, { stayHidden: true })
    const buf = format === 'jpeg' ? img.toJPEG(opts.quality ?? 80) : img.toPNG()
    const size = img.getSize()
    return { data: buf.toString('base64'), mimeType: `image/${format}`, width: size.width, height: size.height }
  }
}
