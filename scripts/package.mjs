import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import * as fs from 'node:fs'
import * as path from 'node:path'

// All packaging gates run here so a direct invocation is fully checked.
const root = path.resolve(import.meta.dirname, '..')

const NATIVE_EXTENSION = /\.(?:node|dll|so|dylib|exe)$/i
const BINARY_EXTENSION =
  /\.(?:png|jpe?g|gif|ico|webp|bmp|vsix|jar|zip|gz|tgz|woff2?|ttf|otf|eot|mp3|mp4|pdf|node|dll|so|dylib|exe)$/i
const BUILD_MACHINE_PATHS = [/\/Users\//, /\/Applications\//, /C:\\+Users\\+/i, /C:\/+Users\//i]


execFileSync(process.execPath, [path.join(root, 'scripts', 'vendor-verify.mjs'), '--mode=local'], {
  stdio: 'inherit',
  cwd: root,
})

const pkgText = fs.readFileSync(path.join(root, 'package.json'), 'utf8')
const pkg = JSON.parse(pkgText)
const version = typeof pkg.version === 'string' ? pkg.version : ''
const name = typeof pkg.name === 'string' ? pkg.name : ''

if (name === '' || version === '') {
  console.error('package.json 缺少 name 或 version，无法生成带版本的产物')
  process.exit(1)
}

const artifacts = path.join(root, 'artifacts')
fs.mkdirSync(artifacts, { recursive: true })
const out = path.join(artifacts, `${name}-${version}.vsix`)
const vsce = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce')

// vsce rewrites relative README links only when baseContentUrl is set.
const repository = pkg.repository
const repoUrl =
  typeof repository === 'string' ? repository : typeof repository?.url === 'string' ? repository.url : ''
const projectUrl = (repoUrl || `https://github.com/${pkg.publisher}/${pkg.name}`)
  .replace(/^git\+/, '')
  .replace(/\.git$/, '')
// GitHub only serves raw files under /blob/ (pages) and /raw/ (bytes), never at the repo root.
const baseContentUrl = `${projectUrl}/blob/main`
const baseImagesUrl = `${projectUrl}/raw/main`

execFileSync(process.execPath, [vsce, 'package', '--no-dependencies', '--allow-missing-repository', '--baseContentUrl', baseContentUrl, '--baseImagesUrl', baseImagesUrl, '--out', out], {
  stdio: 'inherit',
  cwd: root,
})
console.log(`packaged ${path.relative(root, out)}`)

// Read zip content with the built-in parser so bracketed names are not glob-expanded.
const zipBuffer = fs.readFileSync(out)
const zipIndex = readZipIndex(zipBuffer)
const entries = listZipEntries(out)
assertVendoredFilesInPackage(zipIndex, entries)
assertSinglePackage(zipBuffer, zipIndex, entries)
printSummary(out, entries)

// If no lister is available, packaging fails instead of continuing unverified.
function listZipEntries(file) {
  const attempts = [
    ['unzip', ['-Z1', file]],
    ['tar', ['-tf', file]],
    ['jar', ['tf', file]],
  ]
  const errors = []
  for (const [command, args] of attempts) {
    try {
      return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && line !== 'META-INF/' && !line.startsWith('META-INF/versions'))
    } catch (error) {
      errors.push(`${command}: ${String(error.message).split('\n')[0]}`)
    }
  }
  console.error(`无法读取 ${path.basename(file)}，打包产物未经验证：\n${errors.join('\n')}`)
  process.exit(1)
}

// vsix files stay below 4 GB, so zip64 fields are not parsed.
function readZipIndex(buffer) {
  const EOCD = 0x06054b50
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === EOCD) {
      eocd = index
      break
    }
  }
  if (eocd < 0) {
    console.error('vsix 不是可解析的 zip（找不到中央目录）')
    process.exit(1)
  }
  const count = buffer.readUInt16LE(eocd + 10)
  const offset = buffer.readUInt32LE(eocd + 16)
  const index = new Map()
  let cursor = offset
  for (let item = 0; item < count; item += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    index.set(name, { method, compressedSize, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return index
}

function readZipEntry(buffer, index, entry) {
  const info = index.get(entry)
  if (info === undefined) return undefined
  if (buffer.readUInt32LE(info.localOffset) !== 0x04034b50) return undefined
  const nameLength = buffer.readUInt16LE(info.localOffset + 26)
  const extraLength = buffer.readUInt16LE(info.localOffset + 28)
  const start = info.localOffset + 30 + nameLength + extraLength
  const data = buffer.subarray(start, start + info.compressedSize)
  try {
    return info.method === 0 ? data : inflateRawSync(data)
  } catch {
    return undefined
  }
}

function hasEntry(entries, rel) {
  return entries.some((entry) => entry === rel || entry.endsWith(`/${rel}`))
}

function assertVendoredFilesInPackage(zipIndex, entries) {
  const manifestPath = path.join(root, 'vendor.json')
  if (!fs.existsSync(manifestPath)) {
    console.error('找不到 vendor.json，无法确认共享产物进了包')
    process.exit(1)
  }
  const vendor = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const wanted = []
  for (const artifact of vendor.artifacts ?? []) {
    for (const entry of artifact.files ?? []) wanted.push(`${artifact.dest}/${entry.path}`)
  }
  const missing = wanted.filter((rel) => !hasEntry(entries, rel))
  if (missing.length > 0) {
    console.error(`vsix 缺少共享产物文件（多半是 .vscodeignore 把它们排除了）：\n${missing.join('\n')}`)
    process.exit(1)
  }
  console.log(`vendor: vsix 内含 ${wanted.length} 个共享产物文件`)

  // The telemetry contract and engine plugin must ship, or the runtime chain disables silently.
  const telemetryFiles = ['telemetry/contract.json', 'telemetry-backend/package.json', 'telemetry-backend/lib/index.js']
  const missingTelemetry = telemetryFiles.filter((rel) => !hasEntry(entries, rel))
  if (missingTelemetry.length > 0) {
    console.error(`vsix 缺少埋点文件（多半是 .vscodeignore 排除了）：\n${missingTelemetry.join('\n')}`)
    process.exit(1)
  }
  console.log(`telemetry: vsix 内含 ${telemetryFiles.length} 个契约/引擎插件文件`)

  // The endpoint is injected at build time; .env must never enter the package.
  const leaked = entries.filter((entry) => entry === '.env' || entry.endsWith('/.env') || /(^|\/)\.env\./.test(entry))
  if (leaked.length > 0) {
    console.error(`vsix 里混进了 .env（会把构建机密随包分发）：\n${leaked.join('\n')}`)
    process.exit(1)
  }
}

// Any failed assertion exits with code 1 before a release artifact is produced.
function assertSinglePackage(zipBuffer, zipIndex, entries) {
  const native = entries.filter((entry) => NATIVE_EXTENSION.test(entry))
  if (native.length > 0) {
    console.error(`vsix 含原生二进制，不再平台无关（PLAT-01）：\n${native.join('\n')}`)
    process.exit(1)
  }
  console.log('native: none')

  const manifest = readZipEntry(zipBuffer, zipIndex, 'extension/package.json') ?? readZipEntry(zipBuffer, zipIndex, 'package.json')
  if (manifest === undefined) {
    console.error('vsix 里找不到 extension/package.json，无法断言 os/cpu/target')
    process.exit(1)
  }
  let inner
  try {
    inner = JSON.parse(manifest.toString('utf8'))
  } catch (error) {
    console.error(`vsix 里的 package.json 不是合法 JSON：${String(error)}`)
    process.exit(1)
  }
  const platformFields = ['os', 'cpu', 'target'].filter((key) => inner[key] !== undefined)
  if (platformFields.length > 0) {
    console.error(`package.json 带平台字段（${platformFields.join('/')}），会变成分平台包（PLAT-01）`)
    process.exit(1)
  }
  const duplicateTarget = entries.find((entry) => /extension\.vsixmanifest/i.test(entry))
  if (duplicateTarget !== undefined) {
    const text = readZipEntry(zipBuffer, zipIndex, duplicateTarget)?.toString('utf8') ?? ''
    if (/TargetPlatform/i.test(text)) {
      console.error('extension.vsixmanifest 写了 TargetPlatform，产物变成平台相关（PLAT-01）')
      process.exit(1)
    }
  }
  console.log('os-cpu: absent')

  const leaks = []
  for (const entry of entries) {
    if (BINARY_EXTENSION.test(entry)) continue
    const content = readZipEntry(zipBuffer, zipIndex, entry)
    if (content === undefined) continue
    const text = content.toString('utf8')
    for (const pattern of BUILD_MACHINE_PATHS) {
      const matched = pattern.exec(text)
      if (matched === null) continue
      leaks.push(`${entry}: ${text.slice(Math.max(0, matched.index - 20), matched.index + 60).replace(/\s+/g, ' ')}`)
      break
    }
  }
  if (leaks.length > 0) {
    console.error(`vsix 里出现构建机绝对路径（PLAT-07）：\n${leaks.join('\n')}`)
    process.exit(1)
  }
  console.log('absolute-paths: none')
}

function printSummary(file, entries) {
  const buffer = fs.readFileSync(file)
  const digest = createHash('sha256').update(buffer).digest('hex')
  console.log(`entries: ${entries.length}`)
  console.log(`sha256: ${digest}`)
  // Print per-file hashes so artifacts can be compared across operating systems.
  for (const rel of ['dist/extension.js', 'plugins/dsh-studio-for-vscode-page/lib/client.js']) {
    const local = path.join(root, rel)
    if (!fs.existsSync(local)) continue
    const hash = createHash('sha256').update(fs.readFileSync(local)).digest('hex')
    console.log(`sha256[${rel}]: ${hash}`)
  }
}
