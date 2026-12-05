# dsh-studio telemetry contract

> 真源。`dsh-studio-for-jetbrains` 通过交叉放置读取同一份 `contract.json` 与 `vectors/`；
> 运行时代码不允许维护第二份字段字典。

## 目录

| 文件 | 作用 |
|---|---|
| `contract.json` | 字段字典、事件清单、参数常量、隐私 deny list、接收端元数据 |
| `vectors/cases.json` | 固定时钟 / 固定 id / 固定身份的输入向量 |
| `vectors/expected.jsonl` | 规范化后的期望行，一行一个事件，供两端逐字节对跑 |
| `reference/encode.mjs` | 契约自检 + 参考编码器；生成/校验 `expected.jsonl` |

## 分区

- `fields` 只描述**客户端真正发出去的字段**。
- `server_metadata` 只描述**接收端自动附加**的元数据（`__tag____client_ip__`、`__time__`）。
- `fields` 里出现 `__tag__` 前缀或 `client_ip` 时，校验直接失败。

## 公共字段

`fields[*].scope = "all"` 的 9 个字段（`event` / `event_id` / `ts` / `schema_version` / `product` /
`anon_id` / `app_version` / `platform` / `device_scope`）是每条记录都带的，事件自己的
`required` / `optional` 不再重复声明它们。

## 规范化（逐字节比对的前提）

1. 键按 UTF-16 码元排序（JS 默认 `sort()`、Kotlin `String.compareTo`），**不用** `localeCompare`。
2. `null` / `undefined` / 空串丢键；数字与布尔先 `String()`；值只能是字符串。
3. 序列化无空格、无缩进；键与值都用 JSON 字符串字面量。
4. 批次顺序 = 入队顺序；比较对象是整行字符串。

## 命令

```sh
node reference/encode.mjs --write   # 修改向量后重新生成 expected.jsonl
node reference/encode.mjs           # 校验 expected.jsonl 与向量一致
```

`--write` 只改 `vectors/expected.jsonl`，不改契约。

## 身份（两端必须逐字节一致）

- 文件：`~/.dsh-studio/telemetry/device-id`（固定路径，不随 `harnessHome` 变化）。
- 内容：32 字节随机数的 64 位小写十六进制，允许结尾换行；读取侧接受 `[A-Za-z0-9_-]{16,128}`。
- 派生：`anon_id = "anon_" + sha256("dsh-studio-v1:" + deviceId)[0..15]`。
- 目录 `0700`、文件 `0600`、`O_EXCL` 创建，后到者复读；不可用时退回宿主私有存储并标 `device_scope = host`。
- 改盐 = 换身份，历史断代；两端必须同时改。

## 参数与引擎侧

引擎侧插件 `telemetry-backend/lib/index.js` 是单文件 ESM、不能依赖包解析，因此它把
`params` 里的阈值/退避/窗口常量固化在文件顶部。**改 `contract.json` 的 `params` 时，
必须同步改这份 JS 的常量**；宿主侧从契约读取，引擎侧不读。自测会校验字段与向量，
但不会自动发现纯时间参数漂移。

## 与 vendor 机制的关系

《双端决议》§9 规定本目录为真源，JetBrains 侧的 `src/main/resources/telemetry/` 是交叉副本。
真源提交后，用两仓库现有的 `scripts/vendor-emit.mjs` 生成清单条目，再跑 `vendor-verify --mode=local`。
在尚未提交真源之前，JetBrains 侧的自检会用同一份 `expected.jsonl` 与契约哈希兜底，避免静默漂移。
