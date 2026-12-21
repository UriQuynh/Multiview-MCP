import type { Viewport } from './Viewport'
import type { Credential } from '../credentials/CredentialStore'
import * as auto from './automation'
import { sleep } from '../util/serial'

const MARK = 'data-mv-login'

/**
 * Finds the login form fields and tags them with data-mv-login="user|pass|submit" so the
 * regular fill/click automation can target them. Explicit selectors win; otherwise:
 *  - password: first visible input[type=password]
 *  - username: autocomplete=username / type=email / name|id|placeholder that looks like a
 *    login field, else the last visible text-like input before the password field
 *  - submit:   submit button of the password's (or username's) form, else a visible button
 *    whose text reads like "Log in / Sign in / Đăng nhập / Next / Tiếp tục"
 */
const DETECT_FN = `(sel) => {
  const MARK = ${JSON.stringify(MARK)};
  document.querySelectorAll('[' + MARK + ']').forEach(e => e.removeAttribute(MARK));
  const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled; };
  const q = (s) => { try { return document.querySelector(s); } catch { return null; } };
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const pass = sel.pass ? q(sel.pass) : inputs.find(i => i.type === 'password');
  const textLike = inputs.filter(i => ['text', 'email', 'tel', ''].includes(i.type) || !i.getAttribute('type'));
  const looksUser = (i) => i.autocomplete === 'username' || i.type === 'email' ||
    /user|email|e-mail|login|account|phone|mobile|tai.?khoan|sdt|tên đăng nhập|tài khoản|số điện thoại/i.test([i.name, i.id, i.placeholder, i.getAttribute('aria-label')].join(' '));
  let user = sel.user ? q(sel.user) : textLike.find(looksUser);
  if (!user && !sel.user) {
    const before = pass ? textLike.filter(i => i.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING) : textLike;
    user = before[before.length - 1] || null;
  }
  let submit = sel.submit ? q(sel.submit) : null;
  if (!submit && !sel.submit) {
    const form = (pass || user)?.closest('form');
    const scope = form || document;
    const buttons = [...scope.querySelectorAll('button, input[type=submit], [role=button]')].filter(visible);
    submit = buttons.find(b => b.type === 'submit') ||
      buttons.find(b => /log ?in|sign ?in|đăng nhập|dang nhap|continue|next|tiếp|submit/i.test(b.innerText || b.value || b.getAttribute('aria-label') || '')) ||
      (form ? buttons.find(b => b.tagName === 'BUTTON' && !b.getAttribute('type')) : null) || null;
  }
  if (user) user.setAttribute(MARK, 'user');
  if (pass) pass.setAttribute(MARK, 'pass');
  if (submit) submit.setAttribute(MARK, 'submit');
  return { user: !!user, pass: !!(pass && visible(pass)), submit: !!submit, url: location.href };
}`

interface Detected {
  user: boolean
  pass: boolean
  submit: boolean
  url: string
}

async function detect(vp: Viewport, c: Credential): Promise<Detected> {
  const sel = { user: c.usernameSelector ?? null, pass: c.passwordSelector ?? null, submit: c.submitSelector ?? null }
  return (await auto.evaluate(vp, `(${DETECT_FN})(${JSON.stringify(sel)})`)) as Detected
}

async function waitDetect(vp: Viewport, c: Credential, need: (d: Detected) => boolean, deadline: number): Promise<Detected> {
  for (;;) {
    const d = await detect(vp, c)
    if (need(d)) return d
    if (Date.now() > deadline) return d
    await sleep(250)
  }
}

/**
 * Submits with a real click (or Enter). If nothing happens within a moment, which is what a
 * touch tap does when a mobile viewport shows a non-responsive page (no meta viewport),
 * falls back to a DOM click on the same button so the form still submits.
 */
async function submit(vp: Viewport, c: Credential, d: Detected, done: (now: Detected) => boolean): Promise<string> {
  const how = d.submit ? 'click' : 'enter'
  if (d.submit) await auto.click(vp, { selector: `[${MARK}=submit]` }, { timeoutMs: 5_000 })
  else await auto.pressKey(vp, 'Enter')
  const until = Date.now() + 2_000
  while (Date.now() < until) {
    await sleep(200)
    if (vp.wc.isLoading()) return how
    const now = await detect(vp, c).catch(() => null)
    if (!now || done(now)) return how
  }
  if (!d.submit) return how
  await auto.evaluate(vp, `(() => { const b = document.querySelector('[${MARK}=submit]'); if (b) b.click(); })()`)
  return `${how}, then DOM click`
}

export interface LoginResult {
  ok: true
  url: string
  title: string
  steps: string[]
}

/**
 * Logs one viewport in with a credential. Handles single-page forms and two-step flows
 * (username → Next → password). Never echoes the password in results or errors.
 */
export async function autoLogin(vp: Viewport, c: Credential, timeoutMs = 30_000): Promise<LoginResult> {
  const deadline = Date.now() + timeoutMs
  const steps: string[] = []
  if (c.loginUrl) {
    await vp.navigate({ url: c.loginUrl }, 'load', timeoutMs)
    steps.push(`opened ${c.loginUrl}`)
  }
  const startUrl = vp.wc.getURL()

  let d = await waitDetect(vp, c, (x) => x.user || x.pass, deadline)
  if (!d.user && !d.pass) throw new Error(`No login form found on ${d.url}. Pass username_selector / password_selector, or navigate to the login page first.`)

  if (d.user) {
    await auto.fill(vp, { selector: `[${MARK}=user]` }, c.username, { timeoutMs: 5_000 })
    steps.push('filled username')
  }
  if (!d.pass) {
    // Two-step login: submit the username, then wait for the password field.
    steps.push(`submitted username (${await submit(vp, c, d, (x) => x.pass)})`)
    d = await waitDetect(vp, c, (x) => x.pass, deadline)
    if (!d.pass) throw new Error(`Password field never appeared after submitting the username (${d.url}).`)
  }
  await auto.fill(vp, { selector: `[${MARK}=pass]` }, c.password, { timeoutMs: 5_000 })
  steps.push('filled password')
  steps.push(`submitted (${await submit(vp, c, d, (x) => !x.pass || x.url !== startUrl)})`)

  // Success: explicit checks if given, else the password field disappears or the URL changes.
  const remaining = () => Math.max(1_000, deadline - Date.now())
  if (c.successUrlContains || c.successText) {
    await auto.waitFor(vp, { urlContains: c.successUrlContains, text: c.successText, timeoutMs: remaining() })
  } else {
    for (;;) {
      await sleep(300)
      const now = await detect(vp, c).catch(() => null) // null while the page is navigating
      if (now && (!now.pass || now.url !== startUrl)) break
      if (Date.now() > deadline) {
        throw new Error(`Login did not complete: still on ${vp.wc.getURL()} with the password field visible. Check the credential, or capture_screenshot to see the error message.`)
      }
    }
  }
  await auto.evaluate(vp, `document.querySelectorAll('[${MARK}]').forEach(e => e.removeAttribute('${MARK}'))`).catch(() => undefined)
  steps.push('logged in')
  return { ok: true, url: vp.wc.getURL(), title: vp.wc.getTitle(), steps }
}
