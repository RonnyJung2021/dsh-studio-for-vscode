import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

// The fake bin directory is relative so Windows drive letters are not read as PATH separators.

const ROOT = path.resolve(import.meta.dirname, '..')
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clipboard-test-'))
const bundleFile = path.join(TEMP, 'pasteboard.mjs')
const BIN = path.join(ROOT, '.tmp', 'clip-test-bin')

let failures = 0
let passes = 0

function section(name) {
  console.log(`\n# ${name}`)
}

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

function facts(osName, env = {}) {
  return { os: osName, arch: 'x64', home: osName === 'win32' ? 'C:\\Users\\a' : '/home/a', env, tmpdir: '/tmp' }
}

async function main() {
  fs.mkdirSync(BIN, { recursive: true })
  const relBin = path.relative(process.cwd(), BIN).split(path.sep).join('/')

  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'pasteboard.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  })
  const pasteboard = await import(pathToFileURL(bundleFile).href)

  try {
    section('CLIP-02 后端选择')
    equal('darwin → osascript', pasteboard.clipboardImageBackend(facts('darwin')), 'osascript')
    equal('win32 → powershell', pasteboard.clipboardImageBackend(facts('win32')), 'powershell')
    equal('其他平台 → undefined', pasteboard.clipboardImageBackend(facts('other')), undefined)

    section('CLIP-02 linux 工具探测（原生后端）')
    equal('空 PATH → undefined', pasteboard.nativeClipboardBackend(facts('linux')), undefined)
    fs.writeFileSync(path.join(BIN, 'xclip'), '')
    equal('只有 xclip → xclip', pasteboard.nativeClipboardBackend(facts('linux', { PATH: relBin })), 'xclip')
    fs.writeFileSync(path.join(BIN, 'wl-paste'), '')
    equal('wl-paste 优先', pasteboard.nativeClipboardBackend(facts('linux', { PATH: relBin })), 'wl-paste')

    section('L-VS-03 WSL 后端优先级')
    const wslEnv = { PATH: relBin, WSL_DISTRO_NAME: 'Ubuntu-24.04' }
    equal('WSL 优先 PowerShell（WSLg 只有 image/bmp）', pasteboard.clipboardImageBackend(facts('linux', wslEnv)), 'wsl-powershell')
    equal('win32 不受 WSL 变量影响', pasteboard.clipboardImageBackend(facts('win32', wslEnv)), 'powershell')
    equal('darwin 不受 WSL 变量影响', pasteboard.clipboardImageBackend(facts('darwin', wslEnv)), 'osascript')

    section('CLIP-05 能力标记与后端一致')
    const wslBackend = pasteboard.clipboardImageBackend(facts('linux', wslEnv))
    const psExists = fs.existsSync('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
    equal('WSL 能力标记跟随互操作可用性', pasteboard.clipboardImageSupported(facts('linux', wslEnv)), wslBackend === 'wsl-powershell' && psExists)
  } finally {
    fs.rmSync(BIN, { recursive: true, force: true })
    fs.rmSync(TEMP, { recursive: true, force: true })
  }

  console.log(`\nclipboard-test: ${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

await main()
