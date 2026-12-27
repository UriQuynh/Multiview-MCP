import { safeStorage, type Cookie, type CookiesSetDetails, type Session } from 'electron'
import { AtomicJsonFile } from '../util/atomicJson'

/** The parts of a signed-in pane that Chromium does not bring back by itself. */
export interface LoginState {
  cookies: Cookie[]
  /** Page storage of the site the pane was on. */
  page?: { origin: string; local?: Record<string, string>; session: Record<string, string> }
}

/** How to put a cookie back exactly as it was: a host-only cookie must not become a domain cookie. */
export function cookieDetails(c: Cookie): CookiesSetDetails {
  const host = (c.domain ?? '').replace(/^\./, '')
  return {
    url: `${c.secure ? 'https' : 'http'}://${host}${c.path ?? '/'}`,
    name: c.name,
    value: c.value,
    ...(c.hostOnly ? {} : { domain: c.domain }),
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    ...(c.session ? {} : { expirationDate: c.expirationDate })
  }
}

export async function restoreCookies(session: Session, cookies: Cookie[]): Promise<void> {
  // One refused cookie must not cost the others.
  await Promise.all(cookies.map((c) => session.cookies.set(cookieDetails(c)).catch(() => undefined)))
}

/** Runs before the site's own scripts. Never replaces a value the site already has. */
export function pageStorageScript(page: NonNullable<LoginState['page']>): string {
  return `(() => {
  const s = ${JSON.stringify(page)}
  if (window !== window.top || location.origin !== s.origin) return
  const fill = (store, values) => { for (const [k, v] of Object.entries(values ?? {})) if (store.getItem(k) === null) store.setItem(k, v) }
  try { fill(localStorage, s.local); fill(sessionStorage, s.session) } catch {}
})()`
}

export const READ_PAGE_STORAGE = `(async () => ({
  origin: location.origin,
  local: { ...localStorage },
  session: { ...sessionStorage },
  databases: ((await indexedDB.databases?.()) ?? []).length
}))()`

/**
 * Session-only cookies and sessionStorage of persistent panes, kept across restarts the way
 * a browser's "continue where you left off" does. Encrypted with the OS keychain; where the
 * OS offers no encryption nothing is written at all.
 */
export class LoginStateStore {
  private file: AtomicJsonFile<Record<string, string>>
  private all: Record<string, string> | null = null
  /** Plain JSON last written, so an unchanged login is not written every few seconds. */
  private written = new Map<string, string>()

  constructor(path: string) {
    this.file = new AtomicJsonFile(path, {}, 0o600)
  }

  private async data(): Promise<Record<string, string>> {
    const read = this.all ?? (await this.file.read())
    return (this.all ??= read)
  }

  async save(id: string, state: LoginState): Promise<void> {
    if (state.cookies.length === 0 && Object.keys(state.page?.session ?? {}).length === 0) return this.delete(id)
    const plain = JSON.stringify(state)
    if (this.written.get(id) === plain || !safeStorage.isEncryptionAvailable()) return
    const all = await this.data()
    all[id] = safeStorage.encryptString(plain).toString('base64')
    this.written.set(id, plain)
    await this.file.write(all)
  }

  async get(id: string): Promise<LoginState | null> {
    const enc = (await this.data())[id]
    if (!enc) return null
    try {
      return JSON.parse(safeStorage.decryptString(Buffer.from(enc, 'base64'))) as LoginState
    } catch {
      return null // written under another keychain: signing in again is the only way
    }
  }

  async delete(id: string): Promise<void> {
    const all = await this.data()
    this.written.delete(id)
    if (!(id in all)) return
    delete all[id]
    await this.file.write(all)
  }
}
