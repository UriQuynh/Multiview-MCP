import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { AppFileInfo, DevicePlatform } from '../../shared/types'
import { run, runText } from './exec'

/** What the file picker offers. Expo's simulator builds are .tar.gz, hence "gz". */
export const APP_EXTENSIONS: Record<DevicePlatform, string[]> = { android: ['apk'], ios: ['app', 'ipa', 'zip', 'gz', 'tgz'] }

/** An app file that is ready to be installed. */
export interface AppFile extends AppFileInfo {
  /** Package name / bundle id; unknown if the Android build tools are missing. */
  appId?: string
  /** The .apk or the (unpacked) .app. */
  installPath: string
  /** Removes what was unpacked. */
  cleanup(): Promise<void>
}

type Kind = 'apk' | 'app' | 'zip' | 'tar'

/** Tells an app file by its name; throws with advice for the ones no device can take directly. */
export function appFileKind(path: string): Kind {
  const name = basename(path).toLowerCase()
  if (name.endsWith('.apk')) return 'apk'
  if (name.endsWith('.app')) return 'app'
  if (name.endsWith('.ipa') || name.endsWith('.zip')) return 'zip'
  if (name.endsWith('.tar.gz') || name.endsWith('.tgz')) return 'tar'
  if (name.endsWith('.aab')) throw new Error('An .aab is only for uploading to Google Play; no device can install it. Build an .apk instead (Expo EAS: "android": { "buildType": "apk" } in the build profile).')
  if (/\.(apks|xapk|apkm)$/.test(name)) throw new Error('This is a bundle of split packages. Use a single .apk instead.')
  throw new Error('Not an app file. Android takes .apk; the iOS Simulator takes .app, or a .zip, .tar.gz or .ipa with a simulator build inside.')
}

/** Reads the useful parts of `aapt2 dump badging`. */
export function parseBadging(out: string): { appId?: string; label?: string } {
  return { appId: /^package: name='([^']+)'/m.exec(out)?.[1], label: /^application-label:'(.+)'$/m.exec(out)?.[1] }
}

/** Why a build cannot run in the Simulator, or null. `platforms` is CFBundleSupportedPlatforms. */
export function simulatorProblem(name: string, platforms: string[]): string | null {
  if (platforms.length === 0 || platforms.includes('iPhoneSimulator')) return null
  if (!platforms.includes('iPhoneOS')) return `"${name}" is not an iPhone or iPad app (it is built for ${platforms.join(', ')}).`
  return `"${name}" is built for real iPhones, and such a build cannot run in the iOS Simulator. Make a simulator build of the same app and open that one: in Xcode choose a simulator and build (.app), or with Expo EAS set "ios": { "simulator": true } in the build profile (.tar.gz).`
}

/** adb's and simctl's install errors in words a tester can act on. */
export function installProblem(message: string): string {
  const known: [RegExp, string][] = [
    [/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/, 'This app is already on the device, signed with another key. Uninstall that one on the device first (its data is lost), then try again.'],
    [/INSTALL_FAILED_VERSION_DOWNGRADE/, 'A newer version of this app is already on the device. Uninstall it on the device first (its data is lost), then try again.'],
    [/INSTALL_FAILED_NO_MATCHING_ABIS/, "This .apk has no native code for this device's processor. Build it for arm64-v8a as well."],
    [/INSTALL_FAILED_OLDER_SDK|Requires newer sdk/, "The app needs a newer Android version than this device's."],
    [/INSTALL_FAILED_INSUFFICIENT_STORAGE|not enough space|No space left/i, 'Not enough storage left to install the app.'],
    [/INSTALL_FAILED_USER_RESTRICTED|INSTALL_FAILED_ABORTED/, 'The phone refused the installation. Allow "Install via USB" in its developer options and accept the question on its screen.'],
    [/INSTALL_PARSE_FAILED_NO_CERTIFICATES/, 'This .apk is not signed.'],
    [/INSTALL_PARSE_FAILED|failed to parse|INSTALL_FAILED_INVALID_APK/i, 'This .apk is damaged or incomplete. Download or build it again.'],
    [/MinimumOSVersion|requires a newer version of iOS|lower than the minimum/i, "The app needs a newer iOS version than this simulator's."]
  ]
  return known.find(([re]) => re.test(message))?.[1] ?? message
}

/** The newest aapt2 of the SDK; it reads an .apk's name and id. */
async function findAapt(sdk: string): Promise<string | null> {
  const dir = join(sdk, 'build-tools')
  const versions = (await readdir(dir).catch(() => [])).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  const exe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2'
  return versions.map((v) => join(dir, v, exe)).find((p) => existsSync(p)) ?? null
}

async function openApk(path: string, sdk: string | null): Promise<AppFile> {
  const aapt = sdk && (await findAapt(sdk))
  const info = aapt
    ? parseBadging(
        await runText(aapt, ['dump', 'badging', path], { timeoutMs: 60_000 }).catch(() => {
          throw new Error(`${basename(path)} is not a readable .apk. Download or build it again.`)
        })
      )
    : {}
  return { platform: 'android', path, name: info.label ?? basename(path), appId: info.appId, installPath: path, cleanup: async () => undefined }
}

/** Finds the .app in an unpacked archive: at the top, in "Payload" (.ipa) or a folder or two down. */
async function findApp(dir: string, depth = 3): Promise<string | null> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== '__MACOSX')
  const app = entries.find((e) => e.name.endsWith('.app'))
  if (app) return join(dir, app.name)
  if (depth > 0) {
    for (const e of entries) {
      const found = await findApp(join(dir, e.name), depth - 1)
      if (found) return found
    }
  }
  return null
}

async function openIosApp(path: string, app: string, cleanup: () => Promise<void>): Promise<AppFile> {
  const plist = join(app, 'Info.plist')
  if (!existsSync(plist)) throw new Error(`${basename(app)} is not an iOS app${existsSync(join(app, 'Contents')) ? ' (it is a Mac app)' : ''}.`)
  const read = (key: string, format = 'raw') => runText('/usr/bin/plutil', ['-extract', key, format, '-o', '-', plist]).then((s) => s.trim(), () => '')
  const [appId, display, plain, platforms] = await Promise.all([read('CFBundleIdentifier'), read('CFBundleDisplayName'), read('CFBundleName'), read('CFBundleSupportedPlatforms', 'json')])
  const name = display || plain || basename(app, '.app')
  const problem = simulatorProblem(name, platforms ? (JSON.parse(platforms) as string[]) : [])
  if (problem) throw new Error(problem)
  if (!appId) throw new Error(`${basename(app)} has no bundle identifier in its Info.plist.`)
  return { platform: 'ios', path, name, appId, installPath: app, cleanup }
}

/** Checks an app file and, for archives, unpacks it. Call `cleanup` when done. */
export async function openAppFile(path: string, sdk: string | null): Promise<AppFile> {
  if (!isAbsolute(path)) throw new Error('Give the full path of the app file.')
  const kind = appFileKind(path)
  const info = await stat(path).catch(() => null)
  if (!info) throw new Error(`File not found: ${path}`)
  if (kind === 'apk') return openApk(path, sdk)
  if (process.platform !== 'darwin') throw new Error('iOS apps can be opened on a Mac only.')
  if (kind === 'app') return openIosApp(path, path, async () => undefined)

  const dir = await mkdtemp(join(tmpdir(), 'multiview-app-'))
  const cleanup = () => rm(dir, { recursive: true, force: true })
  try {
    const [tool, args] = kind === 'zip' ? ['/usr/bin/ditto', ['-x', '-k', path, dir]] : ['/usr/bin/tar', ['-xzf', path, '-C', dir]]
    await run(tool as string, args as string[], { timeoutMs: 180_000 }).catch((err: Error) => {
      throw new Error(/no space left/i.test(err.message) ? 'Not enough disk space to unpack the app.' : `${basename(path)} could not be unpacked. Download or build it again.`)
    })
    const app = await findApp(dir)
    if (!app) throw new Error(`There is no iOS app (.app) inside ${basename(path)}.`)
    return await openIosApp(path, app, cleanup)
  } catch (err) {
    await cleanup()
    throw err
  }
}
