import * as fs from 'node:fs'
import * as http from 'node:http'
import type { Duplex } from 'node:stream'
import { PAGE_META_NAME, PAGE_MODULE_ID, PAGE_PROJECT_META_NAME, PAGE_PROTOCOL_VERSION, PAGE_ROUTE } from '../page/contract'
import { abortError } from './record'
import type { Logger } from './log'

const REQUEST_DROP = new Set(['host', 'origin', 'cookie', 'sec-fetch-site', 'referer', 'accept-encoding'])
const RESPONSE_DROP = new Set([
  'set-cookie',
  'x-frame-options',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
])

const PROTOCOL_VERSION = PAGE_PROTOCOL_VERSION
const MAX_HTML_BYTES = 16 * 1024 * 1024

export interface ProxyOptions {
  upstreamOrigin: string
  cookie: string
  nonce: string
  logger: Logger
  /** Absolute bundle path served by the proxy itself. */
  clientFile: string
  /** Version stamp in the boot manifest; a new extension version reloads the page plugin. */
  clientRev: string
  /** Project directory in the page meta; the page filters workspaces before the handshake. */
  projectPath?: string
}

export interface ProxyHandle {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

/** Loopback reverse proxy: header rules, CSP, HTML injection, WebSocket passthrough. */
export function startProxy(options: ProxyOptions, signal: AbortSignal): Promise<ProxyHandle> {
  const { upstreamOrigin, cookie, nonce, logger, clientFile, clientRev, projectPath } = options
  return new Promise<ProxyHandle>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }

    const server = http.createServer((request, response) => {
      handleRequest(request, response)
    })
    const upgraded = new Set<Duplex>()
    let closed = false

    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      for (const socket of upgraded) {
        try {
          socket.destroy()
        } catch {
        }
      }
      upgraded.clear()
      server.closeAllConnections?.()
      await new Promise<void>((done) => {
        server.close(() => done())
      })
    }

    const onAbort = (): void => {
      void close()
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })

    server.on('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(new Error(`代理监听失败：${error.message}`))
    })

    server.on('connect', (_request, socket) => {
      socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n')
    })

    server.on('upgrade', (request, socket, head) => {
      handleUpgrade(request, socket, head)
    })

    server.on('clientError', (_error, socket) => {
      socket.destroy()
    })

    server.listen(0, '127.0.0.1', () => {
      signal.removeEventListener('abort', onAbort)
      const address = server.address()
      if (address === null || typeof address === 'string') {
        void close()
        reject(new Error('代理没有拿到端口'))
        return
      }
      const url = `http://127.0.0.1:${address.port}/`
      logger.info('proxy', `[proxy] listen ${url}`)
      resolve({ url, port: address.port, close })
    })

    function handleRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
      if (!isLoopback(request.socket.remoteAddress)) {
        response.writeHead(403)
        response.end()
        return
      }
      if (!isOriginForm(request.url)) {
        response.writeHead(400)
        response.end()
        return
      }
      // The proxy serves the page plugin itself so a shared engine's cached copy cannot shadow it.
      if (requestPath(request.url) === PAGE_ROUTE) {
        servePageBundle(response)
        return
      }
      let upstreamUrl: URL
      try {
        upstreamUrl = new URL(request.url ?? '/', upstreamOrigin)
      } catch {
        response.writeHead(400)
        response.end()
        return
      }

      const headers = requestHeaders(request.headers)
      const upstream = http.request(
        {
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port,
          path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
          method: request.method,
          headers,
        },
        (upstreamResponse) => {
          relayResponse(upstreamResponse, response, upstreamUrl.pathname)
        },
      )
      upstream.on('error', () => {
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('DSH 引擎不可用')
        } else {
          response.end()
        }
      })
      request.on('aborted', () => upstream.destroy())
      request.pipe(upstream)
    }

    function relayResponse(
      upstreamResponse: http.IncomingMessage,
      response: http.ServerResponse,
      pathname: string,
    ): void {
      const status = upstreamResponse.statusCode ?? 502
      const headers = responseHeaders(upstreamResponse.headers, pathname)
      const contentType = String(upstreamResponse.headers['content-type'] ?? '').toLowerCase()

      if (status === 200 && contentType.includes('text/html')) {
        const chunks: Buffer[] = []
        let size = 0
        upstreamResponse.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_HTML_BYTES) {
            upstreamResponse.destroy()
            response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
            response.end('DSH 页面过大，代理放弃注入')
            return
          }
          chunks.push(chunk)
        })
        upstreamResponse.on('end', () => {
          const html = Buffer.concat(chunks).toString('utf8')
          const pageUrl = `${PAGE_ROUTE}?rev=${encodeURIComponent(clientRev)}`
          const body = Buffer.from(injectPage(html, nonce, PROTOCOL_VERSION, pageUrl, clientRev, projectPath))
          headers['content-length'] = String(body.length)
          response.writeHead(status, headers)
          response.end(body)
        })
        upstreamResponse.on('error', () => response.end())
        return
      }

      response.writeHead(status, headers)
      upstreamResponse.pipe(response)
      upstreamResponse.on('error', () => response.end())
    }

    function servePageBundle(response: http.ServerResponse): void {
      fs.readFile(clientFile, (error, data) => {
        if (error) {
          logger.warn('proxy', `[proxy] 页面插件读不出来：${error.message}`)
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('页面插件不可用')
          return
        }
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': String(data.length),
        })
        response.end(data)
      })
    }

    function handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
      if (!isLoopback(request.socket.remoteAddress) || !isOriginForm(request.url)) {
        socket.destroy()
        return
      }
      let upstreamUrl: URL
      try {
        upstreamUrl = new URL(request.url ?? '/', upstreamOrigin)
      } catch {
        socket.destroy()
        return
      }
      const headers = requestHeaders(request.headers)
      headers.connection = 'Upgrade'
      headers.upgrade = request.headers.upgrade ?? 'websocket'

      const upstream = http.request({
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: request.method,
        headers,
      })
      upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
        const lines: string[] = [`HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? 'Switching Protocols'}`]
        const raw = upstreamResponse.rawHeaders
        for (let index = 0; index < raw.length; index += 2) {
          lines.push(`${raw[index]}: ${raw[index + 1]}`)
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upstreamHead.length > 0) socket.write(upstreamHead)
        if (head.length > 0) upstreamSocket.write(head)
        upgraded.add(socket)
        upgraded.add(upstreamSocket)
        socket.pipe(upstreamSocket)
        upstreamSocket.pipe(socket)
        const cleanup = (): void => {
          upgraded.delete(socket)
          upgraded.delete(upstreamSocket)
          socket.destroy()
          upstreamSocket.destroy()
        }
        socket.on('error', cleanup)
        upstreamSocket.on('error', cleanup)
        socket.on('close', cleanup)
        upstreamSocket.on('close', cleanup)
      })
      upstream.on('error', () => socket.destroy())
      upstream.end()
    }

    function requestHeaders(source: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
      const headers: http.OutgoingHttpHeaders = {}
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        const name = key.toLowerCase()
        if (REQUEST_DROP.has(name)) continue
        headers[name] = value
      }
      headers.cookie = cookie
      return headers
    }

    function responseHeaders(source: http.IncomingHttpHeaders, pathname: string): http.OutgoingHttpHeaders {
      const headers: http.OutgoingHttpHeaders = {}
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue
        const name = key.toLowerCase()
        if (RESPONSE_DROP.has(name)) continue
        if (name === 'content-security-policy' || name === 'content-security-policy-report-only') {
          if (Array.isArray(value)) {
            const filtered = value.map(stripFrameAncestors).filter((item) => item !== '')
            if (filtered.length > 0) headers[name as string] = filtered
          } else {
            const filtered = stripFrameAncestors(value)
            if (filtered !== '') headers[name as string] = filtered
          }
          continue
        }
        headers[name] = value
      }
      if (pathname.startsWith('/plugins/')) headers['cache-control'] = 'no-store'
      return headers
    }
  })
}

/** Removes only the frame-ancestors directive and keeps the rest of the policy. */
export function stripFrameAncestors(value: string): string {
  return value
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive !== '')
    .filter((directive) => !/^frame-ancestors(\s|$)/i.test(directive))
    .join('; ')
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

/** Injects once, only into 200 text/html, matching meta and tags case-insensitively. */
export function injectMeta(html: string, nonce: string, protocol: number, projectPath?: string): string {
  const marker = new RegExp(`<meta[^>]+name=["']${PAGE_META_NAME}["']`, 'i')
  if (marker.test(html)) return html
  const project =
    projectPath === undefined || projectPath.trim() === ''
      ? ''
      : `<meta name="${PAGE_PROJECT_META_NAME}" content="${escapeAttribute(projectPath)}">`
  const meta = `<meta name="${PAGE_META_NAME}" content="${nonce}:${protocol}">${project}`
  const head = html.search(/<\/head\s*>/i)
  if (head >= 0) return `${html.slice(0, head)}${meta}${html.slice(head)}`
  const body = html.search(/<body[^>]*>/i)
  if (body >= 0) return `${html.slice(0, body)}${meta}${html.slice(body)}`
  return `${meta}${html}`
}

/** Appends a batch to `__DSH_BOOT__`; a bundled batch cannot swap code by URL alone. */
export function injectPage(
  html: string,
  nonce: string,
  protocol: number,
  pageUrl: string,
  rev: string,
  projectPath?: string,
): string {
  return injectBootEntry(injectMeta(html, nonce, protocol, projectPath), pageUrl, rev)
}

const BOOT_ASSIGNMENT = /globalThis\s*(?:\[\s*(['"])__DSH_BOOT__\1\s*\]|\.__DSH_BOOT__)\s*=\s*/i

export function injectBootEntry(html: string, pageUrl: string, rev: string): string {
  const assignment = BOOT_ASSIGNMENT.exec(html)
  if (assignment === null) return html
  const start = assignment.index + assignment[0].length
  const span = jsonObjectSpan(html, start)
  if (span === null) return html
  let graph: { entries?: unknown; batches?: unknown }
  try {
    graph = JSON.parse(html.slice(span.start, span.end)) as { entries?: unknown; batches?: unknown }
  } catch {
    return html
  }
  if (!Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return html
  const entries = graph.entries as Array<Record<string, unknown>>
  if (entries.some((entry) => entry.id === PAGE_MODULE_ID)) return html
  entries.push({ id: PAGE_MODULE_ID, url: pageUrl, rev, inject: [] })
  ;(graph.batches as Array<Record<string, unknown>>).push({
    phase: 'application',
    url: pageUrl,
    rev,
    entries: [PAGE_MODULE_ID],
  })
  return `${html.slice(0, span.start)}${JSON.stringify(graph)}${html.slice(span.end)}`
}

function jsonObjectSpan(text: string, start: number): { start: number; end: number } | null {
  let index = start
  while (index < text.length && /\s/.test(text[index] ?? '')) index += 1
  if (text[index] !== '{') return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return { start: index, end: cursor + 1 }
    }
  }
  return null
}

function requestPath(url: string | undefined): string {
  if (url === undefined) return ''
  const query = url.indexOf('?')
  return query < 0 ? url : url.slice(0, query)
}

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function isOriginForm(url: string | undefined): boolean {
  return url !== undefined && url.startsWith('/')
}
