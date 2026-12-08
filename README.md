<p align="center">
  <img src="https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/media/icon.png" alt="dsh-studio-for-vscode" width="96">
</p>

<h1 align="center">dsh-studio-for-vscode</h1>

<p align="center"><em>将 DeepSeek Harness（DSH）集成至 VS Code：编辑器中的文件与选区可直接转为会话引用，会话中的文件链接亦可定位回源码。</em></p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.1.6-blue" alt="version">
  <img src="https://img.shields.io/badge/VS%20Code-%E2%89%A5%201.90-007ACC" alt="VS Code">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey" alt="platform">
  <img src="https://img.shields.io/badge/tests-191%20passing-brightgreen" alt="tests">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="license">
</p>

<p align="center">中文 | <a href="README.en.md">English</a></p>
<p align="center">
  <img src="https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/hero-panel.webp" alt="在 VS Code 中打开的 DSH 面板">
</p>

## 功能

### 项目锁定

![工作区固定到当前 IDE 项目](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/project-lock.jpg)

面板仅保留当前 IDE 项目的工作区，其余工作区及其会话整体隐藏；「添加工作区」与工作区切换器置灰，避免误切换至其他项目。

### 多个入口打开面板

![编辑器标签栏的 DSH 按钮与状态栏的 DSH-Studio](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/panel-entry-points.jpg)

面板可从编辑器标签栏的 DSH 按钮、状态栏右下角的 **DSH-Studio** 以及命令面板（`dsh-studio-for-vscode: 打开面板`）打开或聚焦；打开受信任项目时面板会自动出现。

### 资源管理器右键加入会话

![在资源管理器右键加入当前会话或新建会话](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/explorer-add-to-chat.jpg)

在资源管理器右键，可 **Add to Chat** 加入当前会话，也可 **Add to New Chat** 直接新建会话并带入引用；文件与文件夹均支持，文件夹按整目录引用。

### 会话链接直达编辑器

![DSH 回答中的文件链接点击后在编辑器中打开](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/chat-link-to-editor.jpg)

DSH 回答中的文件路径、引用条目与工具调用行均可点击，点击后在 VS Code 中打开对应文件并定位至行列。宿主拒绝该请求时，回退至页面内置预览，并在控制台输出原因。

### 选区引用携带行号范围

![选中段落后右键加入，引用为 README.md:15-15](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/selection-add-to-chat.jpg)

选中代码段或段落后再右键加入，引用会携带行号范围（如 `README.md:15-15`），仅将选中的内容带入上下文，比引用整个文件更聚焦。

### 编辑器右键加入会话

![在编辑器正文或标签页右键选择 dsh-studio: Add to Chat](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/editor-add-to-chat.jpg)

在编辑器正文或标签页右键，选择 **dsh-studio: Add to Chat**，当前文件即作为引用条目加入会话输入框，无需复制路径或在窗口之间切换。

### 面板布局随需调整

![面板放置在编辑器右侧或下方](https://raw.githubusercontent.com/RonnyJung2021/dsh-studio-for-vscode/main/assets/features/panel-layout.jpg)

面板是标准编辑器 Webview，可置于编辑器右侧、下方或独立编辑器组，行为与 VS Code 的分屏和拖动一致；调整布局不会中断引擎或会话。

### 共享引擎

多个 VS Code 窗口可与 JetBrains 实例共用同一引擎。引擎被其他窗口重启后，面板每 3 秒执行一次自检并重新接管，无需手动重连。

### 图片粘贴

macOS 下由扩展接管 Cmd+V，经 osascript 与 sips 读取剪贴板图片；Windows 使用 PowerShell；WSLg 环境回退至 Windows 侧剪贴板；Linux 依赖 wl-paste 或 xclip。任一后端缺失时静默降级，不影响文本粘贴。

### 环境自检

Node 或 DSH 未就绪时，面板展示检测到的版本、对应的安装命令以及「重新检查」入口，便于按步骤补齐依赖。

## 适用场景

- **日常编码**：在 VS Code 中完成代码修改，同时让 DSH 读取上下文、生成或调整代码。
- **长会话定位**：回答引用大量文件时，点击链接即可回到源码对应行。
- **多窗口并行**：同时打开多个项目窗口，共享同一引擎与会话状态。
- **跨 IDE 协作**：VS Code 与 JetBrains 并行使用，引用与会话保持一致。
- **界面问题沟通**：直接粘贴截图，无需先保存为文件。

## 快速开始

### 环境要求

| 项 | 要求 |
|---|---|
| VS Code / VSCodium | ≥ 1.90 |
| Node | ≥ 22.18 |
| DSH 引擎 | 0.2 线，验证版本 `0.2.2-rc.5`；0.3 及以上不受支持 |
| 工作区 | 需为受信任工作区，未受信任时不激活 |

当前支持 macOS 13+（arm64 / x64）、Windows 10 1809+ 与 Windows 11（x64）、Linux x64（Wayland 或 X11）；Linux arm64 与远程窗口（WSL、Remote-SSH、Dev Containers）不受支持。

### 安装

```bash
code --install-extension dsh-studio-for-vscode-0.1.0.vsix
```

亦可在扩展视图右上角菜单中选择 **Install from VSIX…**，指定同一文件。

### 首次使用

1. 使用 VS Code 打开受信任的项目目录。
2. 面板将自动打开并启动引擎；若依赖缺失，按「DSH 配置」卡片中的提示补齐。
3. 在输入框中以 `@` 引用文件，或在资源管理器右键选择 **Add to Chat**。

### 卸载

在扩展视图中卸载即可。若需同时清除本地数据，请先停止引擎，再删除 `~/.dsh-studio`；该目录与 JetBrains 版共用，删除前请确认另一端未在使用。

## 配置

| 项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `dsh.nodePath` | string | 空 | node 可执行文件路径；Windows 建议填写 `node.exe` 绝对路径，留空则依次查找 PATH 与登录 shell |
| `dsh.engineEntry` | string | 空 | `lib/bin.js` 路径，留空则自动扫描 |
| `dsh.harnessHome` | string | 空 | 引擎数据目录，默认为 `~/.dsh-studio`，与 JetBrains 版共用 |
| `dsh.logLevel` | enum | `info` | 日志级别：`error` / `warn` / `info` / `debug` |
| `dsh.confirmExternalUrl` | boolean | `true` | 打开外部链接前是否二次确认 |
| `dsh.telemetry.enabled` | boolean | `true` | 匿名使用统计开关，关闭后立即停止采集并清空本地队列 |

## 命令

| 命令 | 说明 |
|---|---|
| `dsh-studio-for-vscode: 打开面板` | 打开或聚焦 DSH 面板 |
| `dsh-studio: Add to Chat` | 将当前文件、文件夹或选区加入已有会话 |
| `dsh-studio: Add to New Chat` | 新建会话并带入当前上下文 |
| `dsh-studio-for-vscode: 重启引擎` | 重启引擎并重新接管 |
| `dsh-studio-for-vscode: 停止引擎` | 停止引擎并释放共享 |
| `dsh-studio-for-vscode: 在浏览器打开（代理地址）` | 使用系统浏览器打开代理地址，便于排查白屏 |
| `dsh-studio-for-vscode: 显示日志` | 打开输出通道 |
| `dsh-studio-for-vscode: 环境诊断` | 输出平台、node 与引擎路径及其来源、数据目录、端口与进程号 |

## 数据与隐私

本扩展默认开启匿名使用统计，只上报数值与枚举，用于改进产品：

- **采集**：与插件运行相关的技术参数，包括随机生成后哈希的设备标识、版本与平台、事件枚举、Token 与耗时、哈希后的会话标识、`文件名:行:列` 形式的错误位置。
- **不采集**：任何与用户或项目相关的信息，包括代码、对话内容、文件路径、URL 全文、窗口标题、明文会话标识、账号与凭据。
- **关闭**：将 `dsh.telemetry.enabled` 设为 `false`，或关闭 VS Code 全局遥测；任一层关闭即停止采集并清空本地队列。

字段清单由 `telemetry/contract.json` 定义。最后更新：2026-12-05。

## FAQ

**面板未自动打开，或打开后显示空白。**
面板仅在受信任的工作区中激活。若已信任仍为空白，可通过命令面板执行「在浏览器打开（代理地址）」：浏览器同样空白说明引擎异常，浏览器正常则问题位于面板侧。

**面板持续显示「正在启动」或「重新连接中」。**
先查看工具条最左侧的状态徽标，再尝试「重启引擎」。若仍无响应，执行「环境诊断」，检查 node 与引擎路径、端口及进程号是否符合预期。

**提示 Node 版本过低，或未检测到 DSH。**
本扩展要求 Node ≥ 22.18、DSH 0.2 线。请将 `dsh.nodePath` 指向真实的 `node` 或 `node.exe`；指向 `.cmd`、`.bat` 或 `.ps1` 会直接报错。

**Windows 下启动失败，且仅报告 `spawn node.exe ENOENT`。**
通常由项目路径超过 260 字符且未启用长路径支持导致。按失败卡片中的提示启用 `LongPathsEnabled`，或将项目移至更短的路径。

**另一窗口提示「引擎记录不见了，请重启引擎」。**
Windows 下引擎归属于最初启动它的窗口，该窗口关闭时引擎随进程树退出。在另一侧执行「重启引擎」即可接管。

**点击文件链接后未在 VS Code 中打开。**
当宿主拒绝请求时（例如路径不在当前工作区、参数不合法），会回退为页面预览。可在开发者工具控制台中查看 `editor.openFile` 相关日志以确认原因。

**图片粘贴无响应。**
Linux 需安装 `wl-paste`（Wayland）或 `xclip`（X11）；WSL 环境需启用 Windows 互操作。其余情况下请确认剪贴板内容确为图片格式。

**如何关闭匿名统计。**
将 `dsh.telemetry.enabled` 设为 `false`，或关闭 VS Code 全局遥测开关；任一关闭即停止采集。

## 许可证

本项目采用 [Apache License 2.0](LICENSE) 许可协议。

本项目为非官方社区项目，与 DeepSeek 无隶属关系，不代表 DeepSeek 官方立场。
