import { pathToFileURL } from 'node:url'
import * as path from 'node:path'


const ROOT = path.resolve(import.meta.dirname, '..')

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

async function main() {
  const { basenameOf, planHiddenWorkspaces } = await import(
    pathToFileURL(path.join(ROOT, 'page', 'workspace-lock.ts')).href
  )

  const rows = (...pairs) => pairs.map(([id, title]) => ({ key: `workspace:${id}`, title }))
  const plan = (list, anchor) => [...planHiddenWorkspaces(list, anchor)].sort()

  section('basenameOf：项目目录名')
  equal('Windows 反斜杠', basenameOf('C:\\Users\\a\\Desktop\\dsh-studio'), 'dsh-studio')
  equal('Windows 正斜杠', basenameOf('C:/Users/a/Desktop/dsh-studio'), 'dsh-studio')
  equal('POSIX 尾斜杠', basenameOf('/Users/a/proj/'), 'proj')
  equal('UNC', basenameOf('\\\\srv\\share\\proj'), 'proj')
  equal('盘符根没有目录名', basenameOf('C:\\'), '')
  equal('POSIX 根没有目录名', basenameOf('/'), '')

  section('第 1 级：服务 id 锚点（只留项目组）')
  equal(
    '藏掉其它工作区与未分组桶',
    plan(rows(['a', 'proj'], ['b', 'other'], ['', '']), { workspaceId: 'a', basename: 'proj', currentWorkspaceId: 'b' }),
    ['workspace:', 'workspace:b'],
  )
  equal(
    '项目组在后也只留它',
    plan(rows(['b', 'other'], ['a', 'proj']), { workspaceId: 'a', basename: 'proj', currentWorkspaceId: undefined }),
    ['workspace:b'],
  )

  section('第 2 级：标题兜底（服务不可用）')
  equal(
    '同名目录都留，其它全藏',
    plan(
      rows(['a', 'dsh-studio'], ['b', 'dsh-studio'], ['c', '演示 项目'], ['d', 'demo-project']),
      { workspaceId: undefined, basename: 'dsh-studio', currentWorkspaceId: 'c' },
    ),
    ['workspace:c', 'workspace:d'],
  )
  equal(
    '标题大小写与空白归一',
    plan(rows(['a', 'Demo  Project'], ['b', 'other']), {
      workspaceId: undefined,
      basename: 'demo project',
      currentWorkspaceId: undefined,
    }),
    ['workspace:b'],
  )
  equal(
    '末组是未分组桶（空标题）也藏',
    plan(rows(['a', 'proj'], ['', '']), { workspaceId: undefined, basename: 'proj', currentWorkspaceId: undefined }),
    ['workspace:'],
  )

  section('第 3 级：当前会话所在组兜底（工作区被重命名）')
  equal(
    '只留当前组',
    plan(rows(['a', 'renamed'], ['b', 'other']), {
      workspaceId: undefined,
      basename: 'proj',
      currentWorkspaceId: 'b',
    }),
    ['workspace:a'],
  )

  section('第 4 级：全认不出来时只藏默认工作区')
  equal(
    '按默认 id 与两种默认标题',
    plan(
      rows(['a', '某项目'], ['b', '默认工作区'], ['c', 'Default Workspace'], ['d', 'other']),
      { workspaceId: undefined, basename: 'proj', currentWorkspaceId: undefined, defaultWorkspaceIds: ['c'] },
    ),
    ['workspace:b', 'workspace:c'],
  )
  equal(
    '默认组已不在列表也只藏标题命中的',
    plan(rows(['a', '默认工作区'], ['b', 'other']), {
      workspaceId: undefined,
      basename: '',
      currentWorkspaceId: undefined,
      defaultWorkspaceIds: ['gone'],
    }),
    ['workspace:a'],
  )
  equal('没有工作区行', plan([], { workspaceId: undefined, basename: 'proj', currentWorkspaceId: undefined }), [])

  console.log(`\nworkspace-lock-test: ${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

await main()
