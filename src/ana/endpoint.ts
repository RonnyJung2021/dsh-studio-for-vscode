/** The endpoint is injected at build time; an empty value disables telemetry for the whole build. */
declare const __TELEMETRY_ENDPOINT__: unknown

export function buildEndpoint(): string {
  try {
    return typeof __TELEMETRY_ENDPOINT__ === 'string' ? __TELEMETRY_ENDPOINT__.trim() : ''
  } catch {
    return ''
  }
}

/** https only; plain http is accepted for loopback addresses alone, and embedded credentials are rejected. */
export function normalizeEndpoint(raw: string): string | undefined {
  const text = raw.trim()
  if (text === '') return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.username !== '' || url.password !== '') return undefined
  if (url.protocol === 'https:') return url.toString()
  if (url.protocol !== 'http:') return undefined
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return url.toString()
  return undefined
}
