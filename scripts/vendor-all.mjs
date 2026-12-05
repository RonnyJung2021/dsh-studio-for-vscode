#!/usr/bin/env node
// Run every vendor check in sequence for local use and CI.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function run(label, script, args) {
  console.log(`\n== ${label} ==`)
  const result = spawnSync(process.execPath, [path.join(HERE, script), ...args], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (result.error !== undefined) {
    console.error(`vendor-all: 无法运行 ${script}：${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`vendor-all: ${label} 失败`)
    process.exit(1)
  }
}

run('用例', 'vendor-test.mjs', [])
run('local', 'vendor-verify.mjs', ['--mode=local'])

const sourceRoot = process.env.VENDOR_SOURCE_ROOT
if (sourceRoot !== undefined && sourceRoot !== '') {
  if (!fs.existsSync(sourceRoot)) {
    console.error(`vendor-all: VENDOR_SOURCE_ROOT 不存在：${sourceRoot}`)
    process.exit(13)
  }
  run('strict', 'vendor-verify.mjs', ['--mode=strict', `--source-root=${sourceRoot}`])
} else {
  console.log('\n== strict ==\n跳过：未设置 VENDOR_SOURCE_ROOT（CI 必须设置）')
}

const sibling = process.env.VENDOR_SIBLING
if (sibling !== undefined && sibling !== '') {
  if (!fs.existsSync(sibling)) {
    console.error(`vendor-all: VENDOR_SIBLING 不存在：${sibling}`)
    process.exit(13)
  }
  run('parity', 'vendor-parity.mjs', ['--a=.', `--b=${sibling}`])
} else {
  console.log('\n== parity ==\n跳过：未设置 VENDOR_SIBLING（CI 必须设置）')
}

console.log('\nvendor-all: 全部通过')
