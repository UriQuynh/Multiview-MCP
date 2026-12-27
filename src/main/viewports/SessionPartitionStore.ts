import { safeStorage, session } from 'electron'
import { AtomicJsonFile } from '../util/atomicJson'
import type { ViewportSettings } from '../../shared/types'

export interface StoredProfile {
  id: string
  partition: string
  settings: ViewportSettings
  /** Encrypted with the OS keychain (safeStorage) when available. */
  proxyPasswordEnc?: string
  createdAt: string
  /** Set while its pane is closed. The login stays on disk and can be reopened. */
  closedAt?: string
}

interface StoreFile {
  version: 1
  profiles: StoredProfile[]
}

/**
 * Persists *persistent* viewport profiles (partition name + settings) so that
 * logged-in accounts survive restarts. Ephemeral viewports are never written here,
 * and their in-memory partitions vanish with the process.
 *
 * Partition naming: `persist:session_<uuid>` / `session_<uuid>`. The UUID is generated
 * once per profile and never reused, so two profiles can never map onto the same
 * on-disk Chromium profile directory (no shared LevelDB / cache locks).
 */
export class SessionPartitionStore {
  private file: AtomicJsonFile<StoreFile>
  private cache: StoreFile | null = null

  constructor(path: string) {
    this.file = new AtomicJsonFile<StoreFile>(path, { version: 1, profiles: [] })
  }

  static partitionFor(id: string, persistent: boolean): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Invalid viewport id: ${id}`)
    return persistent ? `persist:session_${id}` : `session_${id}`
  }

  async load(): Promise<StoredProfile[]> {
    // Later calls must see changes that are still on their way to disk.
    this.cache ??= await this.file.read()
    return this.cache.profiles.map((p) => this.decrypt(p))
  }

  async upsert(id: string, partition: string, settings: ViewportSettings): Promise<void> {
    if (!settings.persistent) return
    const data = this.cache ?? (await this.file.read())
    const { proxy, ...rest } = settings
    const stored: StoredProfile = {
      id,
      partition,
      settings: { ...rest, proxy: proxy ? { ...proxy, password: undefined } : null },
      proxyPasswordEnc: proxy?.password ? this.encrypt(proxy.password) : undefined,
      createdAt: data.profiles.find((p) => p.id === id)?.createdAt ?? new Date().toISOString()
    }
    data.profiles = [...data.profiles.filter((p) => p.id !== id), stored]
    this.cache = data
    await this.file.write(data)
  }

  /** The pane was closed: keep the profile, but do not reopen it at the next start. */
  async close(id: string): Promise<void> {
    const data = this.cache ?? (await this.file.read())
    const found = data.profiles.find((p) => p.id === id)
    if (found) found.closedAt = new Date().toISOString()
    this.cache = data
    await this.file.write(data)
  }

  /** Forget a profile and wipe its login. */
  async remove(id: string): Promise<void> {
    const data = this.cache ?? (await this.file.read())
    const found = data.profiles.find((p) => p.id === id)
    data.profiles = data.profiles.filter((p) => p.id !== id)
    this.cache = data
    await this.file.write(data)
    if (found) {
      // Wipe the partition's storage. The empty directory is left for Chromium to reuse:
      // deleting it while the BrowserContext is alive corrupts LevelDB.
      const s = session.fromPartition(found.partition)
      await s.clearStorageData()
      await s.clearCache()
    }
  }

  private encrypt(plain: string): string {
    if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(plain).toString('base64')
    return 'b64:' + Buffer.from(plain).toString('base64') // no keychain (e.g. headless Linux CI)
  }

  private decrypt(p: StoredProfile): StoredProfile {
    if (!p.proxyPasswordEnc || !p.settings.proxy) return p
    const v = p.proxyPasswordEnc
    let password: string | undefined
    try {
      password = v.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')) : Buffer.from(v.slice(4), 'base64').toString()
    } catch {
      password = undefined
    }
    return { ...p, settings: { ...p.settings, proxy: { ...p.settings.proxy, password } } }
  }
}
