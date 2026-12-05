import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import * as esbuild from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')

// Vendored shared artifacts must match vendor.json before the rest of the build runs.
execFileSync(process.execPath, [path.join(root, 'scripts', 'vendor-verify.mjs'), '--mode=local'], {
  stdio: 'inherit',
  cwd: root,
})

execFileSync(process.execPath, [tsc, '--noEmit', '-p', root], {
  stdio: 'inherit',
  cwd: root,
})

const endpoint = telemetryEndpoint()

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'extension.ts')],
  outfile: path.join(root, 'dist', 'extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['vscode'],
  // The endpoint is injected at build time; the repository never stores the real address.
  define: { __TELEMETRY_ENDPOINT__: JSON.stringify(endpoint) },
  logLevel: 'info',
})

await esbuild.build({
  entryPoints: [path.join(root, 'page', 'index.ts')],
  outfile: path.join(root, 'plugins', 'dsh-studio-for-vscode-page', 'lib', 'client.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome120',
  logLevel: 'info',
})

console.log(`build ok（telemetry endpoint: ${endpoint === '' ? '未配置，埋点整体关闭' : '已配置'}）`)

// Only https, or http on a loopback address, is accepted for the telemetry endpoint.
function telemetryEndpoint() {
  const raw = (process.env.DSH_TELEMETRY_ENDPOINT ?? readDotEnv()).trim()
  if (raw === '') return ''
  let url
  try {
    url = new URL(raw)
  } catch {
    fail(`DSH_TELEMETRY_ENDPOINT 不是合法 URL：${raw.slice(0, 120)}`)
  }
  if (url.username !== '' || url.password !== '') {
    fail('DSH_TELEMETRY_ENDPOINT 不允许带内嵌凭据')
  }
  if (url.protocol === 'https:') return url.toString()
  const host = url.hostname.toLowerCase()
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  if (url.protocol === 'http:' && loopback) return url.toString()
  fail('DSH_TELEMETRY_ENDPOINT 只接受 https；http 仅允许回环地址（本地自测）')
}

function readDotEnv() {
  const file = path.join(root, '.env')
  if (!existsSync(file)) return ''
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const index = line.indexOf('=')
    if (index <= 0) continue
    if (line.slice(0, index).trim() !== 'DSH_TELEMETRY_ENDPOINT') continue
    let value = line.slice(index + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value.trim()
  }
  return ''
}

function fail(message) {
  console.error(`telemetry: ${message}`)
  process.exit(1)
}
