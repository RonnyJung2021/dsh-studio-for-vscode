#!/usr/bin/env node
// Verify vendored artifacts against vendor.json; any undecidable case fails.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const IGNORED = new Set(['.DS_Store', 'Thumbs.db'])
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i

const EXIT = { ok: 0, manifest: 10, mismatch: 11, source: 12, usage: 13 }

function fail(code, message) {
  console.error(`vendor: FAIL ${message}`)
  process.exit(code)
}

function parseArgs(argv) {
  const out = { mode: undefined, root: undefined, sourceRoot: undefined }
  for (const arg of argv) {
    if (arg === '--mode=local' || arg === '--mode=strict') {
      out.mode = arg.slice('--mode='.length)
      continue
    }
    if (arg.startsWith('--root=')) {
      out.root = arg.slice('--root='.length)
      continue
    }
    if (arg.startsWith('--source-root=')) {
      out.sourceRoot = arg.slice('--source-root='.length)
      continue
    }
    fail(EXIT.usage, `未知参数 ${arg}`)
  }
  if (out.mode === undefined) fail(EXIT.usage, '必须显式指定 --mode=local 或 --mode=strict')
  if (out.mode === 'strict' && (out.sourceRoot === undefined || out.sourceRoot === '')) {
    fail(EXIT.usage, '--mode=strict 需要 --source-root=<真源仓库根目录>')
  }
  return out
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function safeRelative(raw, label) {
  if (typeof raw !== 'string' || raw === '') fail(EXIT.manifest, `${label} 必须是非空字符串`)
  if (raw.includes('\\')) fail(EXIT.manifest, `${label} 不允许反斜杠：${raw}`)
  if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) fail(EXIT.manifest, `${label} 不允许绝对路径：${raw}`)
  const normalized = path.posix.normalize(raw)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    fail(EXIT.manifest, `${label} 不允许越出仓库：${raw}`)
  }
  return normalized
}

function collectFiles(dir, base = dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    fail(EXIT.mismatch, `无法读取目录 ${dir}：${error.message}`)
  }
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    const rel = path.relative(base, abs).split(path.sep).join('/')
    if (entry.isDirectory()) {
      collectFiles(abs, base, out)
    } else if (entry.isFile()) {
      out.push(rel)
    } else {
      fail(EXIT.mismatch, `${rel} 不是普通文件（不支持符号链接或其他特殊文件）`)
    }
  }
  return out.sort()
}

function treeHashOf(files) {
  const sorted = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')),
  )
  const text = sorted.map((file) => `${file.sha256}  ${file.path}\n`).join('')
  return sha256(Buffer.from(text, 'utf8'))
}

function readManifest(root) {
  const file = path.join(root, 'vendor.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    fail(EXIT.manifest, `读不到 ${file}：${error.message}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    fail(EXIT.manifest, `vendor.json 不是合法 JSON：${error.message}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail(EXIT.manifest, 'vendor.json 顶层必须是对象')
  }
  if (parsed.schema !== 1) fail(EXIT.manifest, `不支持的 schema：${String(parsed.schema)}（只接受 1）`)
  if (!Array.isArray(parsed.artifacts)) fail(EXIT.manifest, 'artifacts 必须是数组')
  return parsed.artifacts
}

function validateArtifact(artifact, index) {
  const label = `artifacts[${index}]`
  if (artifact === null || typeof artifact !== 'object' || Array.isArray(artifact)) {
    fail(EXIT.manifest, `${label} 必须是对象`)
  }
  if (typeof artifact.id !== 'string' || !ID_PATTERN.test(artifact.id)) {
    fail(EXIT.manifest, `${label}.id 非法：${String(artifact.id)}`)
  }
  if (typeof artifact.kind !== 'string' || artifact.kind === '') {
    fail(EXIT.manifest, `${label}.kind 必须是非空字符串`)
  }
  const dest = safeRelative(artifact.dest, `${label}.dest`)
  const source = artifact.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    fail(EXIT.manifest, `${label}.source 必须是对象`)
  }
  for (const key of ['repo', 'path', 'commitSubject', 'packageVersion']) {
    if (typeof source[key] !== 'string' || source[key] === '') {
      fail(EXIT.manifest, `${label}.source.${key} 必须是非空字符串`)
    }
  }
  if (typeof source.commit !== 'string' || !COMMIT_PATTERN.test(source.commit)) {
    fail(EXIT.manifest, `${label}.source.commit 必须是 40 位小写 hex：${String(source.commit)}`)
  }
  const sourcePath = safeRelative(source.path, `${label}.source.path`)
  if (!Array.isArray(artifact.files) || artifact.files.length === 0) {
    fail(EXIT.manifest, `${label}.files 必须是非空数组`)
  }
  const seen = new Set()
  const files = artifact.files.map((file, fileIndex) => {
    const fileLabel = `${label}.files[${fileIndex}]`
    if (file === null || typeof file !== 'object' || Array.isArray(file)) {
      fail(EXIT.manifest, `${fileLabel} 必须是对象`)
    }
    const rel = safeRelative(file.path, `${fileLabel}.path`)
    if (seen.has(rel)) fail(EXIT.manifest, `${label}.files 里 ${rel} 重复出现`)
    seen.add(rel)
    if (typeof file.sha256 !== 'string' || !SHA256_PATTERN.test(file.sha256)) {
      fail(EXIT.manifest, `${fileLabel}.sha256 必须是 64 位小写 hex`)
    }
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0) {
      fail(EXIT.manifest, `${fileLabel}.bytes 必须是非负整数`)
    }
    return { path: rel, sha256: file.sha256, bytes: file.bytes }
  })
  if (typeof artifact.treeHash !== 'string' || !SHA256_PATTERN.test(artifact.treeHash)) {
    fail(EXIT.manifest, `${label}.treeHash 必须是 64 位小写 hex`)
  }
  return { id: artifact.id, dest, source: { ...source, path: sourcePath }, files, treeHash: artifact.treeHash }
}

function verifyLocal(artifact, root) {
  const destAbs = path.join(root, artifact.dest)
  let stat
  try {
    stat = fs.statSync(destAbs)
  } catch (error) {
    fail(EXIT.mismatch, `[${artifact.id}] 目录不存在：${artifact.dest}（${error.code ?? error.message}）`)
  }
  if (!stat.isDirectory()) fail(EXIT.mismatch, `[${artifact.id}] 不是目录：${artifact.dest}`)

  const actual = collectFiles(destAbs)
  const declared = artifact.files.map((file) => file.path)
  const declaredSet = new Set(declared)
  const actualSet = new Set(actual)

  const missing = declared.filter((rel) => !actualSet.has(rel))
  if (missing.length > 0) fail(EXIT.mismatch, `[${artifact.id}] 缺文件：${missing.join(', ')}`)
  const unexpected = actual.filter((rel) => !declaredSet.has(rel))
  if (unexpected.length > 0) fail(EXIT.mismatch, `[${artifact.id}] 多出未登记文件：${unexpected.join(', ')}`)

  for (const file of artifact.files) {
    const abs = path.join(destAbs, file.path)
    const buffer = fs.readFileSync(abs)
    if (buffer.length !== file.bytes) {
      fail(EXIT.mismatch, `[${artifact.id}] ${file.path} 字节数不符：清单 ${file.bytes}，实际 ${buffer.length}`)
    }
    const digest = sha256(buffer)
    if (digest !== file.sha256) {
      fail(EXIT.mismatch, `[${artifact.id}] ${file.path} 哈希不符：清单 ${file.sha256}，实际 ${digest}`)
    }
  }

  const recomputed = treeHashOf(artifact.files)
  if (recomputed !== artifact.treeHash) {
    fail(EXIT.mismatch, `[${artifact.id}] treeHash 不符：清单 ${artifact.treeHash}，重算 ${recomputed}`)
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
}

function gitText(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
}

function verifyStrict(artifact, root, sourceRoot) {
  const src = path.resolve(sourceRoot)
  let top
  try {
    top = gitText(src, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    fail(EXIT.source, `[${artifact.id}] 真源目录不是 git 仓库：${src}（${error.message.split('\n')[0]}）`)
  }
  if (fs.realpathSync(top) !== fs.realpathSync(src)) {
    fail(EXIT.usage, `--source-root 必须是仓库根目录：${src} 的实际根是 ${top}`)
  }
  try {
    git(src, ['cat-file', '-e', `${artifact.source.commit}^{commit}`])
  } catch (error) {
    fail(EXIT.source, `[${artifact.id}] 真源仓库里没有 commit ${artifact.source.commit}（可能被 rebase 掉或未推送）`)
  }

  for (const file of artifact.files) {
    const specPath = `${artifact.source.path}/${file.path}`
    let blob
    try {
      blob = git(src, ['show', `${artifact.source.commit}:${specPath}`])
    } catch (error) {
      fail(EXIT.source, `[${artifact.id}] 该 commit 下取不到 ${specPath}`)
    }
    if (blob.length !== file.bytes) {
      fail(EXIT.source, `[${artifact.id}] ${specPath} 在该 commit 下字节数不符：清单 ${file.bytes}，实际 ${blob.length}`)
    }
    const digest = sha256(blob)
    if (digest !== file.sha256) {
      fail(EXIT.source, `[${artifact.id}] ${specPath} 在该 commit 下内容不符：清单 ${file.sha256}，实际 ${digest}`)
    }
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const root = path.resolve(args.root ?? path.join(HERE, '..'))
  const artifacts = readManifest(root)

  const ids = new Set()
  const dests = new Set()
  const validated = artifacts.map((artifact, index) => {
    const value = validateArtifact(artifact, index)
    if (ids.has(value.id)) fail(EXIT.manifest, `id 重复：${value.id}`)
    ids.add(value.id)
    if (dests.has(value.dest)) fail(EXIT.manifest, `dest 重复：${value.dest}`)
    dests.add(value.dest)
    return value
  })

  for (const artifact of validated) verifyLocal(artifact, root)
  if (args.mode === 'strict') {
    for (const artifact of validated) verifyStrict(artifact, root, args.sourceRoot)
  }

  const fileCount = validated.reduce((sum, artifact) => sum + artifact.files.length, 0)
  console.log(`vendor: OK ${validated.length} 个产物 / ${fileCount} 个文件（${args.mode}）`)
  process.exit(EXIT.ok)
}

main()
