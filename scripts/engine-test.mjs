import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'


const ROOT = path.resolve(import.meta.dirname, '..')
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-engine-test-'))
const bundleFile = path.join(TEMP, 'engine.mjs')

let failures = 0
let passes = 0

function ok(name, value, detail) {
  if (value) {
    passes += 1
    console.log(`PASS ${name}`)
    return
  }
  failures += 1
  console.log(`FAIL ${name}${detail === undefined ? '' : `\n     ${detail}`}`)
}

function equal(name, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(name, same, same ? undefined : `actual:   ${JSON.stringify(actual)}\n     expected: ${JSON.stringify(expected)}`)
}

function writeEngine(name, version) {
  const dir = path.join(TEMP, name)
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'lib', 'bin.js'), '// test fixture\n')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  return path.join(dir, 'lib', 'bin.js')
}

function writeOldNode(version) {
  const file = path.join(TEMP, `node-${version.replace(/\./g, '-')}`)
  fs.writeFileSync(file, `#!/bin/sh\necho ${version}\n`)
  fs.chmodSync(file, 0o755)
  return file
}

async function main() {
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'engine.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    logLevel: 'silent',
    plugins: [
      {
        name: 'vscode-stub',
        setup(build) {
          build.onResolve({ filter: /^vscode$/ }, () => ({
            path: path.join(ROOT, 'test', 'fixtures', 'vscode-stub.mjs'),
          }))
        },
      },
    ],
  })
  const engine = await import(pathToFileURL(bundleFile).href)
  const stub = globalThis.__DSH_VSCODE_STUB__

  const realNode = process.execPath
  const engine02 = writeEngine('engine-0.2', '0.2.2-rc.5')
  const engine03 = writeEngine('engine-0.3', '0.3.0')
  const engine01 = writeEngine('engine-0.1', '0.1.9')

  const check = (nodePath, engineEntry) => {
    stub.config.set('dsh.nodePath', nodePath)
    stub.config.set('dsh.engineEntry', engineEntry)
    engine.clearDiscoveryCache()
    return engine.checkPrerequisites()
  }

  const ready = check(realNode, engine02)
  equal('0.2.2-rc.5 + 新 Node → ready', ready.kind, 'ready')
  equal('选中的引擎版本', ready.engine?.version, '0.2.2-rc.5')
  equal('引擎来源是设置项', ready.engine?.source, 'settings')
  equal('Node 来源是设置项', ready.node?.source, 'settings')

  if (process.platform === 'win32') {
    console.log('SKIP Node 18 用例：Windows 上无法用脚本伪造一个可执行的 node.exe')
  } else {
    const tooOld = check(writeOldNode('v18.19.0'), engine02)
    equal('Node 18 → node-too-old', tooOld.kind, 'node-too-old')
    ok('提示最低 Node 22.18.0', String(tooOld.error ?? '').includes('22.18.0'), tooOld.error)

    const beforeImportMetaMain = check(writeOldNode('v22.12.0'), engine02)
    equal('Node 22.12（无 import.meta.main）→ node-too-old', beforeImportMetaMain.kind, 'node-too-old')
  }

  const unsupported3 = check(realNode, engine03)
  equal('0.3.0 → engine-unsupported', unsupported3.kind, 'engine-unsupported')
  ok('提示检测到的版本', String(unsupported3.error ?? '').includes('0.3.0'), unsupported3.error)
  ok('提示安装命令', String(unsupported3.error ?? '').includes('@0.2.2-rc.5'), unsupported3.error)

  const unsupported1 = check(realNode, engine01)
  equal('0.1.9 → engine-unsupported', unsupported1.kind, 'engine-unsupported')

  const badEngine = check(realNode, path.join(TEMP, 'missing', 'lib', 'bin.js'))
  equal('engineEntry 不存在 → engine-missing', badEngine.kind, 'engine-missing')
  ok('错误里带设置项路径', String(badEngine.error ?? '').includes('dsh.engineEntry'), badEngine.error)

  const badNode = check(path.join(TEMP, 'missing-node'), engine02)
  equal('nodePath 不存在 → node-missing', badNode.kind, 'node-missing')
  ok('错误里带设置项路径', String(badNode.error ?? '').includes('dsh.nodePath'), badNode.error)

  console.log(`\nengine-test: ${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

try {
  await main()
} finally {
  fs.rmSync(TEMP, { recursive: true, force: true })
}
