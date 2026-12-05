#!/usr/bin/env node
// The two repositories must ship byte-identical vendor tool scripts.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

const PATTERN = /^vendor-[a-z-]+\.mjs$/

function fail(code, message) {
  console.error(`vendor-parity: FAIL ${message}`)
  process.exit(code)
}

function parseArgs(argv) {
  const out = {}
  for (const arg of argv) {
    if (arg.startsWith('--a=')) out.a = arg.slice(4)
    else if (arg.startsWith('--b=')) out.b = arg.slice(4)
    else fail(13, `未知参数 ${arg}`)
  }
  if (out.a === undefined || out.b === undefined) fail(13, '需要 --a=<仓库目录> 与 --b=<仓库目录>')
  return out
}

function scripts(dir) {
  const target = path.join(path.resolve(dir), 'scripts')
  let names
  try {
    names = fs.readdirSync(target)
  } catch (error) {
    fail(13, `读不到 ${target}：${error.message}`)
  }
  const selected = names.filter((name) => PATTERN.test(name)).sort()
  if (selected.length === 0) fail(13, `${target} 下没有 vendor-*.mjs`)
  return selected.map((name) => ({
    name,
    digest: createHash('sha256').update(fs.readFileSync(path.join(target, name))).digest('hex'),
  }))
}

const args = parseArgs(process.argv.slice(2))
const left = scripts(args.a)
const right = scripts(args.b)

const leftNames = left.map((entry) => entry.name).join(',')
const rightNames = right.map((entry) => entry.name).join(',')
if (leftNames !== rightNames) {
  fail(11, `文件集合不同：a=[${leftNames}] b=[${rightNames}]`)
}
for (let index = 0; index < left.length; index += 1) {
  if (left[index].digest !== right[index].digest) {
    fail(11, `${left[index].name} 不一致：a=${left[index].digest.slice(0, 12)} b=${right[index].digest.slice(0, 12)}`)
  }
}
console.log(`vendor-parity: OK ${left.length} 个脚本逐字节一致`)
