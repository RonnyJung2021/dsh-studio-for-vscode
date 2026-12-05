#!/usr/bin/env node
// Acceptance tests for the vendor toolchain, shared by both repositories.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VERIFY = path.join(HERE, 'vendor-verify.mjs')
const EMIT = path.join(HERE, 'vendor-emit.mjs')
const ID = 'fixture-page'
const DEST = 'plugins/fixture-page'

const PAGE = {
  'package.json': '{\n  "name": "fixture-page",\n  "version": "0.0.1",\n  "type": "module"\n}\n',
  'lib/index.js': 'export function apply() {}\n',
  'lib/client.js': '(function () {\n  "use strict";\n}());\n',
}

const cases = []
const created = []

function test(name, fn) {
  cases.push({ name, fn })
}

function spawn(script, args, cwd) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${result.stderr}`)
  return result.stdout
}

function temp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vendor-test-${tag}-`))
  created.push(dir)
  return dir
}

function writeFile(root, rel, body) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, body)
}

function makeSource(tag) {
  const dir = temp(tag)
  for (const [rel, body] of Object.entries(PAGE)) writeFile(dir, `src/${rel}`, body)
  git(dir, ['init', '-q'])
  git(dir, ['add', '-A'])
  git(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', `fixture ${tag}`])
  return dir
}

function makeConsumer(tag) {
  const sourceDir = makeSource(`${tag}-src`)
  const dir = temp(tag)
  const emitted = spawn(EMIT, [`--repo=${sourceDir}`, `--id=${ID}`, '--path=src', `--dest=${DEST}`], sourceDir)
  if (emitted.code !== 0) throw new Error(`emit 失败：${emitted.stderr}`)
  const entry = JSON.parse(emitted.stdout)
  for (const [rel, body] of Object.entries(PAGE)) writeFile(dir, `${DEST}/${rel}`, body)
  fs.writeFileSync(path.join(dir, 'vendor.json'), `${JSON.stringify({ schema: 1, artifacts: [entry] }, null, 2)}\n`)
  return { dir, entry, sourceDir }
}

function local(dir, extra = []) {
  return spawn(VERIFY, ['--mode=local', `--root=${dir}`, ...extra], dir)
}

function strict(dir, sourceRoot) {
  return spawn(VERIFY, ['--mode=strict', `--root=${dir}`, `--source-root=${sourceRoot}`], dir)
}

function expectCode(label, result, expected) {
  if (result.code !== expected) {
    throw new Error(`${label}：期望退出码 ${expected}，实际 ${result.code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
}

test('V1 正常：local 与 strict 都通过', () => {
  const { dir, sourceDir } = makeConsumer('v1')
  expectCode('local', local(dir), 0)
  expectCode('strict', strict(dir, sourceDir), 0)
})

test('V2 改一个字节：local 失败并指出文件', () => {
  const { dir } = makeConsumer('v2')
  const target = path.join(dir, DEST, 'lib/client.js')
  fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')}// x\n`)
  const result = local(dir)
  expectCode('local', result, 11)
  if (!result.stderr.includes('lib/client.js')) throw new Error(`失败信息没指出文件：${result.stderr}`)
})

test('V3 删一个文件：local 失败并报 missing', () => {
  const { dir } = makeConsumer('v3')
  fs.unlinkSync(path.join(dir, DEST, 'lib/index.js'))
  const result = local(dir)
  expectCode('local', result, 11)
  if (!result.stderr.includes('缺文件')) throw new Error(`失败信息不是缺文件：${result.stderr}`)
})

test('V4 多塞一个未登记文件：local 失败', () => {
  const { dir } = makeConsumer('v4')
  writeFile(dir, `${DEST}/lib/extra.js`, 'x\n')
  const result = local(dir)
  expectCode('local', result, 11)
  if (!result.stderr.includes('多出')) throw new Error(`失败信息不是多出文件：${result.stderr}`)
})

test('V5 清单缺失：退出 10', () => {
  const { dir } = makeConsumer('v5')
  fs.unlinkSync(path.join(dir, 'vendor.json'))
  expectCode('local', local(dir), 10)
})

test('V6 空清单：退出 0', () => {
  const dir = temp('v6')
  fs.writeFileSync(path.join(dir, 'vendor.json'), '{"schema":1,"artifacts":[]}\n')
  expectCode('local', local(dir), 0)
})

test('V7 改清单里的 commit：local 通过、strict 失败', () => {
  const { dir, sourceDir } = makeConsumer('v7')
  const manifestPath = path.join(dir, 'vendor.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.artifacts[0].source.commit = 'a'.repeat(40)
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  expectCode('local', local(dir), 0)
  expectCode('strict', strict(dir, sourceDir), 12)
})

test('V8 strict 真源不存在：退出 12，不得退出 0', () => {
  const { dir } = makeConsumer('v8')
  expectCode('strict', strict(dir, path.join(os.tmpdir(), 'vendor-test-nonexistent-source')), 12)
})

test('V9 local 不需要真源：传一个不存在的 source-root 仍然通过', () => {
  const { dir } = makeConsumer('v9')
  expectCode('local', local(dir, [`--source-root=${path.join(os.tmpdir(), 'vendor-test-nowhere')}`]), 0)
})

test('V10 同内容不同仓库：treeHash 相同', () => {
  const first = makeSource('v10a')
  const second = makeSource('v10b')
  const emitA = spawn(EMIT, [`--repo=${first}`, `--id=${ID}`, '--path=src', `--dest=${DEST}`], first)
  const emitB = spawn(EMIT, [`--repo=${second}`, `--id=${ID}`, '--path=src', `--dest=${DEST}`], second)
  if (emitA.code !== 0 || emitB.code !== 0) throw new Error('emit 失败')
  const a = JSON.parse(emitA.stdout)
  const b = JSON.parse(emitB.stdout)
  if (a.treeHash !== b.treeHash) throw new Error(`treeHash 不同：${a.treeHash} vs ${b.treeHash}`)
  if (a.source.commit === b.source.commit) throw new Error('两个仓库的 commit 不该相同，用例无效')
})

test('V11 非法 schema：退出 10', () => {
  const { dir } = makeConsumer('v11')
  fs.writeFileSync(path.join(dir, 'vendor.json'), '{"schema":2,"artifacts":[]}\n')
  expectCode('local', local(dir), 10)
})

test('V12 dest 越界：退出 10', () => {
  const { dir } = makeConsumer('v12')
  const manifestPath = path.join(dir, 'vendor.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.artifacts[0].dest = '../escape'
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  expectCode('local', local(dir), 10)
})

test('V13 id 重复：退出 10', () => {
  const { dir } = makeConsumer('v13')
  const manifestPath = path.join(dir, 'vendor.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.artifacts.push(JSON.parse(JSON.stringify(manifest.artifacts[0])))
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  expectCode('local', local(dir), 10)
})

test('V14 emit 遇到未提交改动：退出 14', () => {
  const sourceDir = makeSource('v14')
  writeFile(sourceDir, 'src/lib/client.js', '// dirty\n')
  const result = spawn(EMIT, [`--repo=${sourceDir}`, `--id=${ID}`, '--path=src', `--dest=${DEST}`], sourceDir)
  expectCode('emit', result, 14)
})

let failed = 0
for (const { name, fn } of cases) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}\n     ${String(error.message).split('\n').join('\n     ')}`)
  }
}

for (const dir of created) {
  fs.rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\n${failed} 个用例失败（共 ${cases.length} 个）`)
  process.exit(1)
}
console.log(`\n全部 ${cases.length} 个用例通过`)
