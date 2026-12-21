import type { ClientHints, DeviceProfile } from './types'

/**
 * Device presets. User-Agent strings follow Chromium's "reduced UA" format, so the
 * Chrome major version is filled in at runtime from the embedded Chromium
 * (process.versions.chrome) to keep UA, Client Hints and real engine features consistent.
 * Safari presets keep a fixed WebKit UA on purpose: the page still runs on Blink,
 * so this only tests server-side UA sniffing, not real WebKit rendering.
 */
interface PresetSeed {
  id: string
  label: string
  deviceClass: DeviceProfile['deviceClass']
  width: number
  height: number
  dpr: number
  ua: (chromeMajor: string) => string
  hints?: (chromeMajor: string, chromeFull: string) => ClientHints
}

const chromeBrands = (major: string, full?: string) => [
  { brand: 'Chromium', version: full ?? major },
  { brand: 'Google Chrome', version: full ?? major },
  { brand: 'Not_A Brand', version: full ? '24.0.0.0' : '24' }
]

const androidHints =
  (model: string, platformVersion: string) =>
  (major: string, full: string): ClientHints => ({
    platform: 'Android',
    platformVersion,
    architecture: '',
    model,
    mobile: true,
    brands: chromeBrands(major),
    fullVersionList: chromeBrands(major, full)
  })

const desktopHints =
  (platform: 'Windows' | 'macOS' | 'Linux', platformVersion: string) =>
  (major: string, full: string): ClientHints => ({
    platform,
    platformVersion,
    architecture: 'x86',
    model: '',
    mobile: false,
    brands: chromeBrands(major),
    fullVersionList: chromeBrands(major, full)
  })

const IOS_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'
const IPAD_SAFARI =
  'Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'

const SEEDS: PresetSeed[] = [
  { id: 'iphone-15-pro', label: 'iPhone 15 Pro', deviceClass: 'mobile', width: 393, height: 852, dpr: 3, ua: () => IOS_SAFARI },
  { id: 'iphone-se', label: 'iPhone SE', deviceClass: 'mobile', width: 375, height: 667, dpr: 2, ua: () => IOS_SAFARI },
  { id: 'iphone-15-pro-max', label: 'iPhone 15 Pro Max', deviceClass: 'mobile', width: 430, height: 932, dpr: 3, ua: () => IOS_SAFARI },
  {
    id: 'pixel-8',
    label: 'Pixel 8',
    deviceClass: 'mobile',
    width: 412,
    height: 915,
    dpr: 2.625,
    ua: (m) => `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Mobile Safari/537.36`,
    hints: androidHints('Pixel 8', '14.0.0')
  },
  {
    id: 'galaxy-s23',
    label: 'Galaxy S23',
    deviceClass: 'mobile',
    width: 360,
    height: 780,
    dpr: 3,
    ua: (m) => `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Mobile Safari/537.36`,
    hints: androidHints('SM-S911B', '14.0.0')
  },
  { id: 'ipad-air', label: 'iPad Air', deviceClass: 'tablet', width: 820, height: 1180, dpr: 2, ua: () => IPAD_SAFARI },
  { id: 'ipad-pro-13', label: 'iPad Pro 13"', deviceClass: 'tablet', width: 1032, height: 1376, dpr: 2, ua: () => IPAD_SAFARI },
  {
    id: 'galaxy-tab-s9',
    label: 'Galaxy Tab S9',
    deviceClass: 'tablet',
    width: 800,
    height: 1280,
    dpr: 2,
    ua: (m) => `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    hints: androidHints('SM-X710', '14.0.0')
  },
  {
    id: 'laptop-1366',
    label: 'Laptop 1366×768',
    deviceClass: 'desktop',
    width: 1366,
    height: 768,
    dpr: 1,
    ua: (m) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    hints: desktopHints('Windows', '15.0.0')
  },
  {
    id: 'macbook-1440',
    label: 'MacBook 1440×900',
    deviceClass: 'desktop',
    width: 1440,
    height: 900,
    dpr: 2,
    ua: (m) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    hints: desktopHints('macOS', '15.5.0')
  },
  {
    id: 'desktop-1920',
    label: 'Desktop 1920×1080',
    deviceClass: 'desktop',
    width: 1920,
    height: 1080,
    dpr: 1,
    ua: (m) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${m}.0.0.0 Safari/537.36`,
    hints: desktopHints('Windows', '15.0.0')
  }
]

export function buildPresets(chromeFullVersion: string): DeviceProfile[] {
  const major = chromeFullVersion.split('.')[0] ?? '140'
  return SEEDS.map((s) => ({
    presetId: s.id,
    label: s.label,
    deviceClass: s.deviceClass,
    width: s.width,
    height: s.height,
    deviceScaleFactor: s.dpr,
    mobile: s.deviceClass !== 'desktop',
    touch: s.deviceClass !== 'desktop',
    userAgent: s.ua(major),
    clientHints: s.hints?.(major, chromeFullVersion)
  }))
}

export const DEFAULT_PRESET_ID = 'iphone-15-pro'
