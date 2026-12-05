import type { HttpPost } from './transport'

export interface FetchResponseLike {
  status: number
  arrayBuffer?: () => Promise<ArrayBuffer>
}

export type FetchLike = (input: string, init: RequestInit) => Promise<FetchResponseLike>

/** POST helper: `x-tls-bodyrawsize` carries the UTF-8 byte count, redirects fail the batch, and the timeout aborts it. */
export function createFetchPost(fetchImpl: FetchLike): HttpPost {
  return {
    async post(endpoint, body, timeoutMs) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs))
      timer.unref?.()
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-tls-bodyrawsize': String(new TextEncoder().encode(body).byteLength),
          },
          body,
          redirect: 'error',
          signal: controller.signal,
        })
        try {
          await response.arrayBuffer?.()
        } catch {
          // Only the status matters; an unreadable body does not change the per-batch result.
        }
        return response.status
      } catch {
        return -1
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
