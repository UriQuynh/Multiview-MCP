import { safeStorage } from 'electron'
import { AtomicJsonFile } from '../util/atomicJson'

/**
 * Named login profiles (e.g. "admin", "staff-1") that MCP agents save once and reuse
 * to log viewports in without anyone typing credentials by hand.
 *
 * Passwords are encrypted with Electron safeStorage (macOS Keychain, Windows DPAPI,
 * libsecret/kwallet on Linux) and never returned over MCP. The file is written 0600.
 * If the OS offers no encryption backend, passwords fall back to base64 and
 * list_credentials says so.
 */
export interface Credential {
  name: string
  role?: string
  loginUrl?: string
  username: string
  password: string
  usernameSelector?: string
  passwordSelector?: string
  submitSelector?: string
  successUrlContains?: string
  successText?: string
}

interface StoredCredential extends Omit<Credential, 'password'> {
  password: string
  encrypted: boolean
  updatedAt: string
}

export type PublicCredential = Omit<Credential, 'password'> & { encrypted: boolean; updatedAt: string }

export class CredentialStore {
  private file: AtomicJsonFile<Record<string, StoredCredential>>

  constructor(path: string) {
    this.file = new AtomicJsonFile(path, {}, 0o600)
  }

  private static key(name: string): string {
    const k = name.trim().toLowerCase()
    if (!k) throw new Error('Credential name is required')
    return k
  }

  async save(c: Credential): Promise<PublicCredential> {
    if (!c.username) throw new Error('username is required')
    if (!c.password) throw new Error('password is required')
    const all = await this.file.read()
    const encrypted = safeStorage.isEncryptionAvailable()
    const password = encrypted ? safeStorage.encryptString(c.password).toString('base64') : Buffer.from(c.password, 'utf8').toString('base64')
    const stored: StoredCredential = { ...c, name: c.name.trim(), password, encrypted, updatedAt: new Date().toISOString() }
    all[CredentialStore.key(c.name)] = stored
    await this.file.write(all)
    return CredentialStore.toPublic(stored)
  }

  async get(name: string): Promise<Credential> {
    const s = (await this.file.read())[CredentialStore.key(name)]
    if (!s) throw new Error(`No saved credential "${name}". See list_credentials.`)
    const buf = Buffer.from(s.password, 'base64')
    const password = s.encrypted ? safeStorage.decryptString(buf) : buf.toString('utf8')
    const { encrypted: _e, updatedAt: _u, ...rest } = s
    return { ...rest, password }
  }

  async list(): Promise<PublicCredential[]> {
    return Object.values(await this.file.read())
      .map(CredentialStore.toPublic)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async delete(name: string): Promise<boolean> {
    const all = await this.file.read()
    const k = CredentialStore.key(name)
    if (!(k in all)) return false
    delete all[k]
    await this.file.write(all)
    return true
  }

  private static toPublic(s: StoredCredential): PublicCredential {
    const { password: _p, ...rest } = s
    return rest
  }
}
