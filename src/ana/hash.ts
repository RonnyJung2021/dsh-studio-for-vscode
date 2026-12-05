import { createHash } from 'node:crypto'

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

/** `sess_` plus 16 hex chars; the raw session id names a local directory and never leaves the device. */
export function hashSession(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  return `sess_${sha256Hex(raw).slice(0, 16)}`
}
