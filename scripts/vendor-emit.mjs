#!/usr/bin/env node
// Reject a dirty source path so every hash maps to a committed tree.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

const IGNORED = new Set(['.DS_Store', 'Thumbs.db'])
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i

function fail(code, message) {
  console.error(`vendor-emit: FAIL ${message}`)
  process.exit(code)
}

function parseArgs(argv) {
  const out = { repo: '.', kind: 'page-plugin' }
  for (const arg of argv) {
    const at = arg.indexOf('=')
    if (!arg.startsWith('--') || at < 0) fail(13, `未知参数 ${arg}`)
    const key = arg.slice(2, at)
    const value = arg.slice(at + 1)
    if (key === 'repo') out.repo = value
    else if (key === 'id') out.id = value
    else if (key === 'path') out.path = value
    else if (key === 'dest') out.dest = value
    else if (key === 'kind') out.kind = value
    else fail(13, `未知参数 --${key}`)
  }
  if (out.id === undefined || !ID_PATTERN.test(out.id)) fail(13, '必须提供合法的 --id')
  if (out.path === undefined || out.path === '') fail(13, '必须提供 --path')
  if (out.dest === undefined || out.dest === '') fail(13, '必须提供 --dest')
  return out
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function collectFiles(dir, base = dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    fail(13, `无法读取 ${dir}：${error.message}`)
  }
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    const rel = path.relative(base, abs).split(path.sep).join('/')
    if (entry.isDirectory()) collectFiles(abs, base, out)
    else if (entry.isFile()) out.push(rel)
    else fail(13, `${rel} 不是普通文件（不支持符号链接或其他特殊文件）`)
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

function gitText(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
  } catch (error) {
    fail(12, `git ${args.join(' ')} 失败：${String(error.message).split('\n')[0]}`)
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const repo = path.resolve(args.repo)
  if (!fs.existsSync(repo)) fail(13, `--repo 不存在：${repo}`)

  const status = gitText(repo, ['status', '--porcelain', '--', args.path])
  if (status !== '') {
    fail(14, `${args.path} 有未提交改动，先提交再 emit：\n${status}`)
  }

  const commit = gitText(repo, ['rev-parse', 'HEAD'])
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(12, `HEAD 不是 40 位 commit：${commit}`)
  const commitSubject = gitText(repo, ['log', '-1', '--pretty=%s'])

  const sourceRoot = path.join(repo, args.path)
  const stat = fs.statSync(sourceRoot, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isDirectory()) fail(13, `--path 不是目录：${sourceRoot}`)

  const manifestPath = path.join(sourceRoot, 'package.json')
  const manifestStat = fs.statSync(manifestPath, { throwIfNoEntry: false })
  if (manifestStat === undefined) fail(13, `源目录下没有 package.json，无法取 packageVersion：${manifestPath}`)
  let packageVersion
  try {
    packageVersion = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version
  } catch (error) {
    fail(13, `package.json 解析失败：${error.message}`)
  }
  if (typeof packageVersion !== 'string' || packageVersion === '') fail(13, 'package.json 缺少 version')

  const files = collectFiles(sourceRoot).map((rel) => {
    const buffer = fs.readFileSync(path.join(sourceRoot, rel))
    return { path: rel, bytes: buffer.length, sha256: sha256(buffer) }
  })
  if (files.length === 0) fail(13, `源目录下没有文件：${sourceRoot}`)

  const entry = {
    id: args.id,
    kind: args.kind,
    dest: args.dest,
    source: {
      repo: path.basename(repo),
      commit,
      commitSubject,
      path: args.path.split(path.sep).join('/'),
      packageVersion,
    },
    files,
    treeHash: treeHashOf(files),
  }

  process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`)
}

main()
