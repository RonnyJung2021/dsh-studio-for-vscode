import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

// The page sends only protocol paths: /C:/... for drives and //srv/... for UNC shares.

const ROOT = path.resolve(import.meta.dirname, '..')
// Bundles live inside the repository because Windows temp-directory ACLs can block esbuild.
const TEMP = path.join(ROOT, '.tmp', 'page-test')
fs.mkdirSync(TEMP, { recursive: true })
const bundleFile = path.join(TEMP, 'file-open.mjs')
const referenceBundleFile = path.join(TEMP, 'reference.mjs')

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

function fakeInput(options) {
  const state = options.quote
    ? { detect: '\uFFFC ', draft: '> quoted line\n', rev: 1, occurrences: [], phase: 'plain' }
    : { detect: '', draft: '', rev: 0, occurrences: [], phase: 'plain' }
  const input = {
    state: {
      getSnapshot: () => ({
        draft: state.draft,
        draftRev: state.rev,
        phase: state.phase,
        occurrences: state.occurrences,
      }),
    },
    insertReference(chip, span) {
      if (span.draftRev !== state.rev) return false
      if (span.start < 0 || span.end < span.start || span.end > state.detect.length) return false
      if (span.start !== state.detect.length || span.end !== state.detect.length) return false
      state.occurrences = [...state.occurrences, {
        offset: state.draft.length,
        length: chip.clipboardText.length,
        ref: chip.ref,
      }]
      state.detect += '\uFFFC '
      state.draft += `${chip.clipboardText} `
      state.rev += 1
      return true
    },
  }
  if (options.actions) {
    input.actions = {
      captureInsertion: () => ({ start: state.detect.length, end: state.detect.length, draftRev: state.rev }),
    }
  }
  return { input, state }
}

async function insertTwoReferences(installReference, options) {
  const { input, state } = fakeInput(options)
  const sessions = {
    list: { getSnapshot: () => ({ ids: ['s1'], byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }) },
    create: async () => 's1',
    using: async (_sessionId, _options, operation) => operation({ binding: { ctx: {} } }),
  }
  const conversation = { input: { for: () => input } }
  const ctx = {
    get(name) {
      if (name === 'sessions') return sessions
      if (name === 'conversation') return conversation
      return undefined
    },
  }
  const handlers = new Map()
  const bridge = { handle: (name, handler) => { handlers.set(name, handler) } }
  installReference(ctx, bridge)
  const receipt = await handlers.get('reference.insert')({
    sessionId: 's1',
    targets: [
      { kind: 'file', path: '/C:/proj/a.ts' },
      { kind: 'file', path: '/C:/proj/b.ts' },
    ],
  })
  return { receipt, refs: state.occurrences.map((occurrence) => occurrence.ref) }
}

async function main() {
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'page', 'file-open.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  })
  const { fileOpenParams, toProtocolPath } = await import(pathToFileURL(bundleFile).href)

  section('toProtocolPath：原生形态 → 协议形态')
  equal('盘符大写 + 前缀', toProtocolPath('c:\\proj\\a.ts'), '/C:/proj/a.ts')
  equal('正斜杠盘符', toProtocolPath('C:/proj/a.ts'), '/C:/proj/a.ts')
  equal('协议路径幂等', toProtocolPath('/C:/proj/a.ts'), '/C:/proj/a.ts')
  equal('posix 不变', toProtocolPath('/Users/a/x.ts'), '/Users/a/x.ts')
  equal('UNC', toProtocolPath('\\\\srv\\share\\a.ts'), '//srv/share/a.ts')
  equal('UNC 协议形态幂等', toProtocolPath('//srv/share/a.ts'), '//srv/share/a.ts')
  equal('尾斜杠保留（文件夹）', toProtocolPath('C:\\proj\\'), '/C:/proj/')
  equal('盘符根', toProtocolPath('C:\\'), '/C:/')

  section('fileOpenParams：地址 path + 会话 cwd → editor.openFile 参数')
  equal(
    'Windows cwd + 相对路径',
    fileOpenParams('dsh-studio-for-vscode/README.md', undefined, 'C:\\Users\\a\\Desktop\\proj'),
    { path: '/C:/Users/a/Desktop/proj/dsh-studio-for-vscode/README.md' },
  )
  equal(
    'cwd 尾分隔符不重复',
    fileOpenParams('a.ts', undefined, 'C:\\proj\\'),
    { path: '/C:/proj/a.ts' },
  )
  equal(
    'POSIX cwd + 相对路径',
    fileOpenParams('src/a.ts', undefined, '/Users/a/proj'),
    { path: '/Users/a/proj/src/a.ts' },
  )
  equal(
    'UNC cwd',
    fileOpenParams('src/a.ts', undefined, '\\\\srv\\share\\proj'),
    { path: '//srv/share/proj/src/a.ts' },
  )
  equal(
    '地址里已是绝对路径（不拼 cwd）',
    fileOpenParams('C:/other/a.ts', undefined, 'C:\\proj'),
    { path: '/C:/other/a.ts' },
  )
  equal(
    '行号列号透传',
    fileOpenParams('a.ts', { params: { line: 3, column: 2 } }, '/Users/a/p'),
    { path: '/Users/a/p/a.ts', line: 3, column: 2 },
  )
  equal('目录地址退回页面', fileOpenParams('docs/', undefined, 'C:\\proj'), null)
  equal('相对路径且无 cwd 退回页面', fileOpenParams('a.ts', undefined, undefined), null)
  equal('非法行列被丢弃', fileOpenParams('a.ts', { params: { line: 0, column: 1.5 } }, '/p'), { path: '/p/a.ts' })

  // insertReference uses detect coordinates; InputState.draft uses clipboard coordinates.
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'page', 'reference.ts')],
    outfile: referenceBundleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'silent',
  })
  const { installReference } = await import(pathToFileURL(referenceBundleFile).href)

  section('reference.insert：连续加入多个引用（detect / clipboard 坐标分叉）')
  const withActions = await insertTwoReferences(installReference, { actions: true })
  equal('有光标动作面：两个引用都加入', withActions.receipt, { added: 2, skipped: 0 })
  equal('有光标动作面：草稿里两个 chip', withActions.refs, ['/C:/proj/a.ts', '/C:/proj/b.ts'])

  const withoutActions = await insertTwoReferences(installReference, { actions: false })
  equal('旧版无动作面：按 occurrences 折回坐标', withoutActions.receipt, { added: 2, skipped: 0 })
  equal('旧版无动作面：草稿里两个 chip', withoutActions.refs, ['/C:/proj/a.ts', '/C:/proj/b.ts'])

  const withQuote = await insertTwoReferences(installReference, { actions: true, quote: true })
  equal('草稿已有引用块：光标动作面仍能连续加入', withQuote.receipt, { added: 2, skipped: 0 })

  console.log(`\npage-test: ${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

try {
  await main()
} finally {
  fs.rmSync(TEMP, { recursive: true, force: true })
}
