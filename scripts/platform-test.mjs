import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

// Platform functions take explicit facts, so every OS branch runs on any host.

const ROOT = path.resolve(import.meta.dirname, '..')
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-platform-test-'))
const bundleFile = path.join(TEMP, 'platform.mjs')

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

function facts(osName, overrides = {}) {
  return {
    os: osName,
    arch: overrides.arch ?? 'x64',
    home: overrides.home ?? (osName === 'win32' ? 'C:\\Users\\a' : '/home/a'),
    env: overrides.env ?? {},
    tmpdir: overrides.tmpdir ?? '/tmp',
  }
}

const win = (env = {}) => facts('win32', { env })
const mac = (env = {}) => facts('darwin', { env })
const linux = (env = {}) => facts('linux', { env })

function readOsRelease() {
  try {
    return fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8')
  } catch {
    return ''
  }
}

async function main() {
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'platform.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    logLevel: 'silent',
  })
  const platform = await import(pathToFileURL(bundleFile).href)

  section('DISC-02 可执行文件名')
  equal('nodeFileNames(win32)', platform.nodeFileNames(win()), ['node.exe'])
  equal('nodeFileNames(darwin)', platform.nodeFileNames(mac()), ['node'])
  equal('nodeFileNames(linux)', platform.nodeFileNames(linux()), ['node'])
  ok('win32 不要求可执行位', platform.requiresExecutableBit(win()) === false)
  ok('posix 要求可执行位', platform.requiresExecutableBit(mac()) === true)

  section('DISC-03 .cmd/.bat 判定')
  ok('isCmdShim(node.cmd)', platform.isCmdShim('C:\\node\\node.cmd') === true)
  ok('isCmdShim(dsh.bat)', platform.isCmdShim('dsh.bat') === true)
  ok('isCmdShim(dsh.ps1)', platform.isCmdShim('C:\\dsh.ps1') === true)
  ok('isCmdShim(node.exe) 为 false', platform.isCmdShim('C:\\node\\node.exe') === false)

  section('DISC-04 路径展开')
  equal('expandPath(~)', platform.expandPath('~', mac()), '/home/a')
  equal('expandPath(~/x)', platform.expandPath('~/x', mac()), '/home/a/x')
  equal('expandPath(~\\x) win32', platform.expandPath('~\\x', win()), 'C:\\Users\\a\\x')
  equal(
    'expandPath(%LOCALAPPDATA%) win32',
    platform.expandPath('%LOCALAPPDATA%\\nodejs\\node.exe', win({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' })),
    'C:\\Users\\a\\AppData\\Local\\nodejs\\node.exe',
  )
  equal('expandPath 未知变量保留', platform.expandPath('%NOPE%\\x', win()), '%NOPE%\\x')

  section('DISC-05 登录 shell 探测')
  equal('win32 → undefined', platform.loginShellProbe(win({ SHELL: '/bin/zsh' })), undefined)
  equal('darwin 默认 zsh 参数', platform.loginShellProbe(mac({ SHELL: '/bin/zsh' }))?.command, '/bin/zsh')
  equal('darwin zsh 首参数', platform.loginShellProbe(mac({ SHELL: '/bin/zsh' }))?.args[0], '-ilc')
  equal('linux 无 SHELL → /bin/sh', platform.loginShellProbe(linux())?.command, '/bin/sh')
  equal('linux 无 SHELL 首参数 -c', platform.loginShellProbe(linux())?.args[0], '-c')
  equal('linux fish 首参数 -ilc', platform.loginShellProbe(linux({ SHELL: '/usr/bin/fish' }))?.args[0], '-ilc')
  equal(
    'linux fish 降级序列',
    platform.loginShellProbes(linux({ SHELL: '/usr/bin/fish' })).map((probe) => probe.args[0]),
    ['-ilc', '-lc', '-c'],
  )
  equal(
    'command-v-dsh 脚本',
    platform.loginShellProbe(mac({ SHELL: '/bin/zsh' }), 'command-v-dsh')?.args[1],
    'command -v dsh',
  )

  section('DISC-06 npm 缓存与全局根')
  const winLocal = 'C:\\Users\\a\\AppData\\Local'
  const winRoaming = 'C:\\Users\\a\\AppData\\Roaming'
  ok(
    'win32 缓存含 %LOCALAPPDATA%\\npm-cache',
    platform.npmCacheRoots(win({ LOCALAPPDATA: winLocal })).includes(path.win32.join(winLocal, 'npm-cache')),
  )
  ok(
    'win32 缓存含 %APPDATA%\\npm-cache',
    platform.npmCacheRoots(win({ APPDATA: winRoaming })).includes(path.win32.join(winRoaming, 'npm-cache')),
  )
  equal(
    'npm_config_cache 优先',
    platform.npmCacheRoots(linux({ npm_config_cache: '/custom/cache' }))[0],
    '/custom/cache',
  )
  ok('darwin 缓存含 ~/.npm', platform.npmCacheRoots(mac()).includes(path.posix.join('/home/a', '.npm')))
  const winPrefix = 'C:\\Users\\a\\AppData\\Roaming\\npm'
  ok(
    'win32 全局含 npm prefix 结果',
    platform.globalModuleRoots(win({ APPDATA: winRoaming }), winPrefix).includes(path.win32.join(winPrefix, 'node_modules')),
  )
  ok(
    'win32 全局含 %APPDATA%\\npm\\node_modules',
    platform.globalModuleRoots(win({ APPDATA: winRoaming })).includes(path.win32.join(winRoaming, 'npm', 'node_modules')),
  )
  ok('linux 全局含 /usr/local', platform.globalModuleRoots(linux()).includes('/usr/local/lib/node_modules'))
  ok('linux 全局含 /usr/lib', platform.globalModuleRoots(linux()).includes('/usr/lib/node_modules'))
  ok(
    'linux 全局含 npm prefix 结果',
    platform.globalModuleRoots(linux(), '/opt/node').includes('/opt/node/lib/node_modules'),
  )
  ok('darwin 全局含 homebrew', platform.globalModuleRoots(mac()).includes('/opt/homebrew/lib/node_modules'))

  section('LIFE-01 spawn 选项')
  ok('win32 不 detached', platform.spawnDetached(win()) === false)
  ok('posix detached', platform.spawnDetached(mac()) === true)
  equal('win32 PATH 分隔符', platform.pathDelimiter(win()), ';')
  equal('posix PATH 分隔符', platform.pathDelimiter(linux()), ':')

  section('LIFE-02 引擎环境')
  const winEnv = platform.buildEngineEnv({
    base: { Path: 'C:\\Windows;C:\\Windows\\System32', VSCODE_PID: '1', DSH_TELEMETRY_X: '1', NODE_OPTIONS: '--x', ELECTRON_RUN_AS_NODE: '1' },
    facts: win(),
    home: 'C:\\Users\\a\\.dsh-studio',
    binDir: 'C:\\bin',
  })
  const winPathKeys = Object.keys(winEnv).filter((key) => key.toLowerCase() === 'path')
  equal('win32 只有一个 PATH 键', winPathKeys, ['PATH'])
  equal('win32 PATH 值', winEnv.PATH, 'C:\\bin;C:\\Windows;C:\\Windows\\System32')
  equal('win32 DSH_HOME', winEnv.DSH_HOME, 'C:\\Users\\a\\.dsh-studio')
  equal('win32 剥掉 VSCODE_', winEnv.VSCODE_PID, undefined)
  equal('win32 剥掉 DSH_TELEMETRY_', winEnv.DSH_TELEMETRY_X, undefined)
  equal('win32 剥掉 NODE_OPTIONS', winEnv.NODE_OPTIONS, undefined)
  equal('win32 剥掉 ELECTRON_RUN_AS_NODE', winEnv.ELECTRON_RUN_AS_NODE, undefined)
  const posixEnv = platform.buildEngineEnv({
    base: { PATH: '/usr/bin:/bin' },
    facts: linux(),
    home: '/home/a/.dsh-studio',
    binDir: '/opt/bin',
  })
  equal('posix PATH 值用 : 拼接', posixEnv.PATH, '/opt/bin:/usr/bin:/bin')
  const inheritedOnly = platform.buildEngineEnv({ base: { PATH: '/usr/bin' }, facts: linux(), home: '/h' })
  equal('无 binDir 时保留原 PATH', inheritedOnly.PATH, '/usr/bin')

  section('LIFE-03 就绪行')
  equal('CRLF 就绪行', platform.parseReadyLine('dsh web: http://127.0.0.1:1234/?token=ab\r\n')?.port, 1234)
  equal(
    '带 ANSI 前缀与 CRLF',
    platform.parseReadyLine('\u001b[32mdsh web: http://127.0.0.1:4321/?token=zz\u001b[0m\r\n')?.port,
    4321,
  )
  equal('无 token → undefined', platform.parseReadyLine('dsh web: http://127.0.0.1:1234/\r\n'), undefined)
  equal('多行取最后一条', platform.parseReadyLine('boot\r\ndsh web: http://127.0.0.1:1111/?token=a\r\ndsh web: http://127.0.0.1:2222/?token=b\r\n')?.port, 2222)
  equal('端口越界 → undefined', platform.parseReadyLine('dsh web: http://127.0.0.1:70000/?token=a'), undefined)

  section('LIFE-04 杀树命令')
  equal('win32 taskkill', platform.killTreeCommand(123, win()), {
    command: 'taskkill',
    args: ['/PID', '123', '/T', '/F'],
  })
  equal('darwin → undefined', platform.killTreeCommand(123, mac()), undefined)
  equal('linux → undefined', platform.killTreeCommand(123, linux()), undefined)

  section('PATH-01 协议路径文法')
  equal('原生 /C:/a b/x.ts', platform.toNativePath('/C:/a b/x.ts', win()), 'C:\\a b\\x.ts')
  equal('原生 /c:/a/x.ts 盘符大写', platform.toNativePath('/c:/a/x.ts', win()), 'C:\\a\\x.ts')
  equal('原生 UNC', platform.toNativePath('//srv/share/a.ts', win()), '\\\\srv\\share\\a.ts')
  equal('原生 darwin 不变', platform.toNativePath('/Users/a/x.ts', mac()), '/Users/a/x.ts')
  equal('协议 C:\\a', platform.toProtocolPath('C:\\a\\x.ts', win()), '/C:/a/x.ts')
  equal('协议 c:/a', platform.toProtocolPath('c:/a/x.ts', win()), '/C:/a/x.ts')
  equal('协议 UNC', platform.toProtocolPath('\\\\srv\\share\\a.ts', win()), '//srv/share/a.ts')
  equal('协议 darwin 不变', platform.toProtocolPath('/Users/a/x.ts', mac()), '/Users/a/x.ts')
  equal('协议保留尾斜杠', platform.toProtocolPath('C:\\proj\\', win()), '/C:/proj/')
  equal('协议输入已是协议形态', platform.toProtocolPath('/C:/a/x.ts', win()), '/C:/a/x.ts')

  section('PATH-05 路径身份')
  equal('同一路径', platform.samePath('/a/b.ts', '/a/b.ts', mac()), true)
  equal('尾斜杠归一', platform.samePath('C:\\proj\\', 'C:\\proj', win()), true)
  equal('win32 不折大小写', platform.samePath('C:\\A', 'C:\\a', win()), false)
  if (fs.existsSync('/private/var')) {
    // Holds only on macOS; other hosts lack /private/var and skip this case.
    equal('darwin /private/var 与 /var', platform.samePath('/private/var', '/var', mac()), true)
  } else {
    console.log('SKIP darwin /private/var 与 /var（当前宿主没有 /private/var）')
  }
  const linkBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-platform-link-'))
  try {
    const target = path.join(linkBase, 'proj')
    fs.mkdirSync(target)
    const link = path.join(linkBase, 'link')
    fs.symlinkSync(target, link)
    equal('darwin realpath 等价', platform.samePath(link, target, mac()), true)
  } catch {
    console.log('SKIP darwin realpath 等价（当前宿主不允许建符号链接）')
  } finally {
    fs.rmSync(linkBase, { recursive: true, force: true })
  }

  section('PATH-06 文件夹尾斜杠')
  equal('协议文件夹尾斜杠', platform.toProtocolPath('C:\\proj\\', win()), '/C:/proj/')
  equal('原生文件夹尾斜杠', platform.toNativePath('/C:/proj/', win()), 'C:\\proj\\')

  section('FS-02 权限降级')
  const permFile = path.join(TEMP, 'perm.txt')
  fs.writeFileSync(permFile, 'x')
  equal('win32 跳过 chmod', platform.applyPrivateMode(permFile, 0o600, win()), false)
  equal('posix 执行 chmod', platform.applyPrivateMode(permFile, 0o600, linux()), true)
  equal('posixPermissionsSupported(win32)', platform.posixPermissionsSupported(win()), false)
  equal('posixPermissionsSupported(linux)', platform.posixPermissionsSupported(linux()), true)

  section('TLM-01 platformTag')
  equal('darwin-arm64', platform.platformTag(facts('darwin', { arch: 'arm64' })), 'darwin-arm64')
  equal('win32-x64', platform.platformTag(facts('win32', { arch: 'x64' })), 'win32-x64')
  equal('linux-arm64', platform.platformTag(facts('linux', { arch: 'arm64' })), 'linux-arm64')
  equal('win32-x86', platform.platformTag(facts('win32', { arch: 'ia32' })), 'win32-x86')
  equal('other-x64', platform.platformTag(facts('other', { arch: 'x64' })), 'other-x64')

  section('L-VS-02 WSL 识别（只读，仅诊断用）')
  equal('win32 永远 false', platform.isWsl(win({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })), false)
  equal('darwin 永远 false', platform.isWsl(mac({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })), false)
  equal('linux + WSL_DISTRO_NAME', platform.isWsl(linux({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })), true)
  equal('linux 无环境变量时读 osrelease', platform.isWsl(linux()), /microsoft/i.test(readOsRelease()))
  equal('linux + 空白 WSL_DISTRO_NAME 继续探测', platform.isWsl(linux({ WSL_DISTRO_NAME: '  ' })), /microsoft/i.test(readOsRelease()))

  section('L-VS-03 WSL 剪贴板互操作后端')
  const hostIsWsl = /microsoft/i.test(readOsRelease())
  equal('非 WSL 不给 PowerShell', platform.wslInteropPowershell(linux()), hostIsWsl ? platform.WSL_INTEROP_POWERSHELL : undefined)
  equal('win32 不给 WSL 后端', platform.wslInteropPowershell(win()), undefined)
  equal('WSL 给固定路径', platform.wslInteropPowershell(linux({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })), platform.WSL_INTEROP_POWERSHELL)
  ok('固定路径在 /mnt/c 下', platform.WSL_INTEROP_POWERSHELL.startsWith('/mnt/c/'))

  section('L-VS-04 外链兜底命令')
  equal('WSL 先 wslview 再 xdg-open', platform.externalOpenCommands(linux({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })), ['wslview', 'xdg-open'])
  equal('普通 linux 只 xdg-open', platform.externalOpenCommands(linux()), hostIsWsl ? ['wslview', 'xdg-open'] : ['xdg-open'])
  equal('win32 不兜底', platform.externalOpenCommands(win()), [])
  equal('darwin 不兜底', platform.externalOpenCommands(mac()), [])

  section('DIAG-01 安装命令')
  equal('darwin 只给 brew', platform.nodeInstallHint(mac()).commands.map((item) => item.command), ['brew install node'])
  equal(
    'win32 给 winget/choco',
    platform.nodeInstallHint(win()).commands.map((item) => item.command),
    ['winget install OpenJS.NodeJS.LTS', 'choco install nodejs-lts'],
  )
  equal(
    'linux 给 NodeSource 24',
    platform.nodeInstallHint(linux()).commands.map((item) => item.command),
    ['curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs'],
  )
  ok('linux 提示 nvm', String(platform.nodeInstallHint(linux()).hint ?? '').includes('nvm'))

  section('BUILD-08 引擎版本策略')
  equal('安装命令钉到验证过的 0.2.2-rc.5', platform.DSH_INSTALL_COMMAND, 'npm i -g @deepseek-ai/dsh@0.2.2-rc.5')
  equal('只支持 0.2 线', platform.DSH_SUPPORTED_RANGE, '>=0.2.0 <0.3.0')
  ok('0.2.2-rc.5 在支持范围', platform.inTestedRange('0.2.2-rc.5'))
  ok('0.2.9 在支持范围', platform.inTestedRange('0.2.9'))
  ok('0.1.9 不在支持范围', !platform.inTestedRange('0.1.9'))
  ok('0.3.0 不在支持范围', !platform.inTestedRange('0.3.0'))
  ok('1.0.0 不在支持范围', !platform.inTestedRange('1.0.0'))
  ok('无法解析的版本不在支持范围', !platform.inTestedRange('unknown'))
  equal('0.2.2 > 0.2.0', platform.compareVersions('0.2.2', '0.2.0') > 0, true)
  equal('0.3.0 > 0.2.9', platform.compareVersions('0.3.0', '0.2.9') > 0, true)
  equal('v24.11.1 > 24.9.0', platform.compareVersions('v24.11.1', '24.9.0') > 0, true)

  section('Node 版本门槛（22.18 = import.meta.main 的最低版本）')
  equal('最低 Node 22.18.0', platform.MIN_NODE_VERSION, '22.18.0')
  ok('22.18.0 通过', platform.meetsMinimumNode('22.18.0'))
  ok('22.23.5 通过', platform.meetsMinimumNode('22.23.5'))
  ok('v24.11.1 通过', platform.meetsMinimumNode('v24.11.1'))
  ok('25.0.0 通过', platform.meetsMinimumNode('25.0.0'))
  ok('22.17.0 不通过', !platform.meetsMinimumNode('22.17.0'))
  ok('22.12.0 不通过', !platform.meetsMinimumNode('22.12.0'))
  ok('21.7.3 不通过', !platform.meetsMinimumNode('21.7.3'))
  ok('20.20.2 不通过', !platform.meetsMinimumNode('20.20.2'))
  ok('无法解析不通过', !platform.meetsMinimumNode('unknown'))

  section('WIN-LONG-01 长路径判定')
  const deepWindows = 'C:\\' + Array.from({ length: 11 }, () => 'node-segment-0123456789').join('\\')
  equal('MAX_PATH 常量', platform.WINDOWS_MAX_PATH, 260)
  ok(`用例路径长度 ${deepWindows.length} >= 260`, deepWindows.length >= 260)
  equal('超过 260 的 Windows 路径要提示', platform.needsLongPathHint(deepWindows, win()), true)
  equal('259 字符不提示', platform.needsLongPathHint('C:\\' + 'a'.repeat(256), win()), false)
  equal('POSIX 长路径不提示', platform.needsLongPathHint('/' + 'a'.repeat(320), linux()), false)
  ok('hint 里带路径长度与开关名', platform.longPathHint(deepWindows).includes(String(deepWindows.length)) && platform.longPathHint(deepWindows).includes('LongPathsEnabled'))
  equal('非 win32 视为已开启', platform.windowsLongPathsEnabled(linux()), true)

  section('结构断言 PLAT-03 / REND-02')
  const offenders = []
  for (const file of walk(path.join(ROOT, 'src'))) {
    if (!file.endsWith('.ts')) continue
    if (file === path.join(ROOT, 'src', 'platform.ts')) continue
    const text = fs.readFileSync(file, 'utf8')
    if (/process\.(?:platform|arch)/.test(text)) offenders.push(path.relative(ROOT, file))
  }
  equal('src 内平台判断只在 platform.ts', offenders, [])

  const pageOffenders = []
  for (const file of walk(path.join(ROOT, 'page'))) {
    if (!file.endsWith('.ts')) continue
    if (file.endsWith(path.join('page', 'editing-keys.ts'))) continue
    const text = fs.readFileSync(file, 'utf8')
    if (/navigator\.platform/.test(text)) pageOffenders.push(path.relative(ROOT, file))
  }
  equal('navigator.platform 只在 editing-keys.ts', pageOffenders, [])

  const shellOffenders = []
  for (const file of [path.join(ROOT, 'media', 'shell.js'), path.join(ROOT, 'media', 'shell.css')]) {
    const text = fs.readFileSync(file, 'utf8')
    if (/navigator\.platform|metaKey|ctrlKey|process\.platform/.test(text)) {
      shellOffenders.push(path.relative(ROOT, file))
    }
  }
  equal('外壳无平台逻辑', shellOffenders, [])

  section('BUILD-07 engines 字段')
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  ok('engines.vscode 存在', typeof pkg.engines?.vscode === 'string')
  ok('engines.node 存在', typeof pkg.engines?.node === 'string')

  console.log(`\nplatform-test: ${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

function walk(dir) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

try {
  await main()
} finally {
  fs.rmSync(TEMP, { recursive: true, force: true })
}
