export interface KeyStroke {
  /** USB HID keyboard usage. */
  usage: number
  modifier?: number
}

/** x / y are fractions (0..1) of the unrotated panel. */
export type HelperRequest = { id: number } & (
  | { op: 'start' | 'screen' | 'screenshot' | 'ui' }
  | { op: 'stream'; on: boolean }
  | { op: 'touch'; phase: 'begin' | 'move' | 'end'; x: number; y: number }
  | { op: 'keys'; strokes: KeyStroke[] }
  | { op: 'button'; name: string }
  | { op: 'hardware'; page: number; usage: number }
  /** UIDeviceOrientation: 1 portrait, 3 landscape. */
  | { op: 'orient'; value: 1 | 3 }
)
export type HelperReply = { id: number; result: unknown } | { id: number; error: string }
/** JPEG of the unrotated panel. */
export type HelperEvent = { frame: Uint8Array }
