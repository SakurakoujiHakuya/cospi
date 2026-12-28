# 插件与扩展开发

cospi 的能力**全部**是插件：内核里没有一件专属代码。你写的插件和内置的 `webapp` / `console`、以及 [marketplace](https://github.com/cospi-agent/marketplace) 里的插件走完全相同的面。

本文讲怎么写。分发形制（引用 4 形、解析优先级、市场契约）在 [插件市场与分发面](/plugin-market)，本文不重抄。

---

## 1. 一个插件 = 一个文件 + 一个 default export

```ts
// <stateDir>/plugins/daily-brief.ts
import type { PluginApi } from "@cospi/plugin";

export default function setup(api: PluginApi, config: { target: string; at_hour?: number }): void {
  const hour = config.at_hour ?? 9;

  api.every(3600, async () => {
    if (new Date().getHours() !== hour) return;              // 每小时醒一次，到点才干活
    const day = new Date().toDateString();
    api.report.notify({
      text: "昨日台账摘要",
      target: config.target,
      once: `brief:${day}`,                                   // 幂等键：同一天重跑只落一行
    });
  });
}
```

注册进 `<stateDir>/plugins.json`：

```jsonc
[
  {
    "module": "daily-brief.ts",
    "name": "daily-brief",
    "enabled": true,
    "permissions": ["cron", "report"],                          // 没声明 = 调用即抛
    "config": { "target": "web:default", "at_hour": 9 }
  }
]
```

重启 daemon（`cospi service restart`）→ 日志出现 `ext daily-brief: loaded` 即装载成功。**装载失败只影响该插件**，其余照跑，daemon 不崩。

三条写插件的铁律：

- **幂等**：会重复执行的东西（cron 重启、webhook 重放）用 `once` 键或 `trigger` 的 `key` 去重。
- **归属**：派单时给 `user` / `channel`，台账自动按 `user × channel` 分账——**别自己记账**。
- **秘密**：token / secret 放 `config`（state 目录内）或 env，别硬编码进插件文件。

---

## 2. manifest 字段

`plugins.json` 的条目就是插件清单（manifest）。市场条目的同名字段随安装透传到装载闸，**同一口径**。

| 字段 | 语义 |
| --- | --- |
| `module` | 落点引用，4 形见 [插件市场与分发面](/plugin-market) |
| `name` | 注册名。`api.http` 的路由前缀与 `api.deps` 的键都按它寻址 |
| `enabled` | `false` = 不装载 |
| `permissions` | 能力白名单，见 §3 |
| `role` | 角色模板，见 §3 |
| `requires` / `provides` | 依赖拓扑。`requires` 列依赖插件名，被依赖方 `export function provides()` 的导出经 `api.deps.<插件名>` 注入 |
| `requires_host` | 宿主能力需求，**词表封闭仅三项**：`long-connection` / `local-process` / `stdio` |
| `min_core_version` | core 最小版本（数字三段比较，预发布后缀不参与） |
| `manifest_version` | **清单格式版本**（当前 `1`）——与 `version`（插件自身版本）严格分工，不许混 |
| `version` | 插件自身版本（semver 或内容 hash），安装器只做等值比较 |
| `env` | 环境变量需求声明，见 §4 |
| `only_on` | `"primary" \| "satellite"`，多机角色门，见 [多机协同](/multi-node) |
| `config` | 传给 `setup` 的第二个参数 |

:::warning `transport` 是派生字段
`transport`（`webhook` / `long-connection`）由 `requires_host` 推导，只作展示与过滤。**不要手写**——写了就是第二份真源。
:::

---

## 3. 权限：白名单，未声明即抛

### 两套并行的闸，**互不解锁**

| 闸 | 判定 | 报错形 |
| --- | --- | --- |
| **老词** `granted` | `permissions` 里声明的**原始词**，逐个 `has(<老词>)` 比对 | `permission "x" not declared` |
| **域** `domains` | `role` 模板 + `permissions` 里的域词合成，`needDomain(<域>)` 比对 | `越权:角色 "tool" 无 model 域(缺 api.model;fail-closed)` |

:::important 声明域词**不解锁**同名老成员
- `permissions: ["ticket"]` 只给 `api.ticket.*`，**不给** `api.submit`——后者要老词 `submit`。
- `permissions: ["event","report"]` 或 `role: "channel"` **不给** `api.channel`——后者要老词 `channel`。
- `role` 只进 `domains`，**从不进 `granted`**。

照"域"去声明、然后调老成员，必抛。查 §5 表的第二列，那是**装载闸**，不是"这个 API 属于哪个域"。
:::

### 七域

`event` · `trigger` · `ticket` · `executor` · `report` · `env` · `model`

`env` 由 `effectiveDomains` **恒给**（manifest 的 `env` 节就是它的声明面，见 §4）。

### 角色模板（`role`，声明 = 给域，不自动推断）

| 角色 | 给的域 |
| --- | --- |
| `channel` | `event` + `report` |
| `source` | `event` + `ticket` + `report` |
| `executor` | `executor` + `ticket` |
| `provider` | `model` |
| `tool` | `event` + `trigger` + `ticket` + `executor` + `report`（**无 `model`**） |

### 老词表（封闭 12 词，零迁移）

`channel` · `cron` · `effect` · `events` · `exec` · `http` · `knowledge` · `log_sink` · `pi_extension` · `submit` · `sync` · `trigger`

- **未写 `permissions` 的清单沿用缺省组** `submit / cron / channel / trigger`。
- `log_sink`、`pi_extension`、`sync` **不进缺省组**，必须显式声明。
- 未知能力名直接抛（装载失败，不静默降权）。老词与域词都收，混装也行——但混装不互相解锁（见上框）。

---

## 4. 装载闸：跳过 ≠ 失败

`PluginHost.loadOne` 按序过五道检查，任一不过 = **显式跳过 + 告警**：

| 序 | 判据 | 日志形 |
| --- | --- | --- |
| ⓪ | `only_on` 与当前节点 `role` 不匹配 | `ext <名>: skipped(only_on=<值>,本节点 role=<值>;…)` |
| ① | `requires_host ⊄ provides_host` | `skipped(缺宿主能力 <a/b>(… ⊄ provides_host=…))` |
| ② | core 低于 `min_core_version` | `skipped(需 core>=<min>,当前 <cur>)` |
| ③ | `manifest_version` 无法解析（未知 / 更高版本不读） | `skipped(清单格式版本 <v> …)` |
| ④ | env 声明不合规（缺 `desc` 等）或 `required` 变量缺失 / 过期 | `skipped(缺 required env:<KEY>(<desc>)——cospi env set <KEY> <值> …)` |

四条口径：

- **跳过 ≠ 失败**：daemon 不崩，其余插件照跑；`requires` 的提供方被跳过时，缺依赖方看到的是"无服务"，不是报错。
- **绝不静默降级放行**：能力不满足就明着跳。
- **`provides_host` 是运行时检测出来的，不是手写配置**：Node 宿主给 `long-connection` + `local-process`，**且只有 `process.stdin`/`stdout` 都在时才加 `stdio`**；非 Node（Workers / edge）= 空数组。`PluginHost` 构造器的 `providesHost` 可由装配侧覆写，但不静默降级。
- **`only_on` 不入 `skipped` 账**：①–④ 会进 `skippedPlugins()`（`cospi plugin inspect` / `cospi doctor` 点名），`only_on` 只打日志。`reload` 路径复跑 ④。

装前预检：`cospi plugin inspect <名>` 逐条列出声明 + env 需求 + 检测结果（`host gate ✓/✗`）；`cospi doctor` 同口径点名"装载将跳过"的插件。

### `env` 声明形

```jsonc
{
  "name": "sls-shipper",
  "env": [
    { "name": "SLS_ENDPOINT", "scope": "private", "required": true,  "desc": "SLS 接入点" },
    { "name": "SLS_AK",       "scope": "private", "required": true,  "secret": true, "desc": "SLS 密钥" },
    { "name": "HTTP_PROXY",   "scope": "shared",  "required": false, "desc": "通用代理" }
  ]
}
```

- **`desc` 必填**（声明即文档）：`plugin inspect` / `doctor` / 面板直接展示"这变量是干嘛的"。
- **`scope: private`（缺省）**：键按 `<插件名>:<KEY>` 收口。`NAME` 与 `<本插件名>:NAME` 是**同一把键**（先查自己 scope 再查全局）。
- **`scope: shared`**：全局共享键（代理 / 公共 endpoint），**显式声明才可读**。
- **`secret: true`**：值**永不回显明文**（残影也不给），但可设置 / 更新 / 轮换。
- **`required: true`**：装载时缺失（**含过期**，读取视同缺失）⇒ 跳过 + 告警，报错写明缺哪个键并给出 `cospi env set` 指引。

`api.env.get/require/invalidate` **不是无闸**：只给 manifest `env` 节声明过、且落在自己命名空间里的键；未声明的键名一律抛（fail-closed）。

---

## 5. `api` 能力面

**第二列是装载闸**——照它写 `permissions`，不要照"域"猜。

| 方法 | 闸门 | 作用与坑 |
| --- | --- | --- |
| `submit({text, user?, channel?, alias?, origin?, public?, hop_count?, origin_node?})` | 老词 `submit` | 派单，返回 `ticketId`。`hop_count` 超 `COSPI_MAX_HOPS`（缺省 3）拒建单 |
| `findTicket(origin)` / `getTicket(id)` / `closeTicket(id, note)` | 老词 `submit` | 外部来源归并、回写定位、联动关单。**只有未落地的 `open`/`queued` 可关**，否则发 `ticket.close_forbidden` |
| `ticket.submit/find/get/close/hold/receipt` | `ticket` **域** | 域形票面读写。`hold` = `engine.askHuman`、`receipt` = `engine.replyHuman` |
| `trigger({kind, text, source?, key?, sameSince?})` | 老词 `trigger` | 入两级过滤队列；`key` 去重 |
| `trigger.rule({source?, kind?, match?, action})` | `trigger` **域** | 注册分流规则，`action` ∈ `accept \| ignore \| human` |
| `every(seconds, job)` | 老词 `cron` | 定时任务。jobName = `<插件名>#every-<seconds>-<序号>`；`plugin_cron` 表持久化 `next_ts`（无记录 = 开机即触发一次）；**重叠缺省跳过**（在飞不重入）；job 抛错记 `failed`，不吞成成功 |
| `channel({name, manifest_version, send, stream?, …})` | 老词 `channel` | 注册 IM 渠道，返回 ingest 函数。**`manifest_version < 2` 或带 `sendCard` ⇒ 装载期显式跳过** |
| `http({method, path, handler})` | 老词 `http` | 挂 `/v1/plugin/<注册名>/<path>`。**handler 靠形参个数分流**：≤1 个 = Web 形 `(req: Request) => Response`；≥2 = Node 形 `(req, res, url) => boolean`（`handleFetch` 只跑 Web 形） |
| `page({name, title, path, html})` | 老词 `http` | 注册插件自带 HTML 页面，进 `listPages()` 供面板「插件页」渲染。⛔ 与 `api.http` 路由是两件事，但**共用同一个 `http` 闸** |
| `exec(provider)` | 老词 `exec` | 注册 `ExecProvider`（转 `ExecRegistry`）。只由 `cospi fn run` / `cospi runner` 在 Ticket 内消费，**Router 对话工具面没有算力工具** |
| `executor.register / processor / scanRule` | `executor` **域** | 处理器登记与 agent 发现。扫描由 CLI 执行，**core / daemon 永不扫描**（要 `requires_host`） |
| `effect({kind, payload, once?})` / `onEffect(kind, handler)` | 老词 `effect` | 幂等出站队列。kind 自动加 `<插件名>:` 前缀；**保留字 `launch_worker` / `deliver_report` 直接抛**；全局字 `create_approval` / `create_mr` / `mr_created` **不加前缀、任意插件可接** |
| `report.notify({text, target?, link?, once?})` / `report.format({id, description, schema})` | `report` **域** | 通知入 effects 队列 / 自管输出 format。format id 收口为 `<插件名>:<id>`，重复注册与坏 schema 装载期拒 |
| `onEvent(fn)` | 老词 `events` | 订阅共享 EventBus（与 hooks 同一条总线）。**返回幂等退订函数**，`PluginHost.stop()` 兜底 |
| `event.on` / `event.publish` | `event` **域** | 域形订阅 / 发布 |
| `knowledge.upsert/remove/cursor/setCursor/resolvePerson` | 老词 `knowledge` | 外部知识写入同一索引（source + acl 两维；acl 三态：未声明 = public / public / 显式列表。未映射的 external 身份计入 `dropped`） |
| `sync.exportDelta(cursor?)` / `sync.importRecords(records)` | 老词 `sync` | 跨节点同步原语，见 [多机协同](/multi-node) |
| `logSink(sink)` | 老词 `log_sink` | daemon 日志流出库 sink（`append(batch)` / `flush`），命名空间 `<插件名>:<name>`；多 sink 共存，失败统一指数退避，出程一律先过 `vault.redact` |
| `piExtension(def)` | 老词 `pi_extension` | 声明插件自带的 pi 扩展，落位名 `<插件段>__<扩展名>`，见 §9 |
| `api.env.get/require/invalidate` | **声明闸** | 只给 manifest `env` 节声明过的键；未声明 = 抛 |
| `api.model.provide({alias, class?, endpoint?})` | `model` **域** | 模型供给声明（登记 + 发 `model.provided` 事件） |
| `api.node` | 无闸 | 只读节点身份 `{id, role}` |
| `api.deps` | 无闸 | `requires` 依赖插件的 `provides()` 导出 |
| `onStop(fn)` / `log(msg)` / `stateDir` | 无闸 | 停机钩子（**按注册逆序 await**）、`[ext:<名>]` 前缀日志、state 目录路径 |
| `redact(text)` | 无闸 | 出口脱敏，返回 `{text, hits}`。**只改写文本，读不回原值** |

### `api.channel` 的流式面

`stream?(target, snapshots, opts?)` **只吃整份快照**——同一 `(target, sessionKey)` 的后续快照 = 同一张 live 文档的整份替换（upsert，无增量合并）。

默认关。走 `stream` 要四个条件同时成立：`stream` 方法在位 ∧ `caps.stream === true` ∧ `caps.formats` 含文档 format ∧ 平台 `capabilities` 含目标 scope。缺任一 ⇒ 整份 `send`。

跨 reload 中止：给**渠道名**会按前缀 `<渠道>:` 清掉该渠道全部在途流；给**会话级 key** `<渠道>:<target>` 只清自己那条会话 ⇒ **跨会话不互斥**（一个渠道同时挂多个会话是常态，串行化只会让 B 会话白等 A）。

### `actionRef`：可交互按钮的回调键

`Approval` 块的 `actions` 只带 `actionId` / 文案 / `payload`——**`actionId` 是块内展示 id，不作回调键**（可预测、可伪造）。可交互动作要经 `createActionRef` 铸**不透明 `actionRef`**（形如 `aref_<24 位十六进制>`）：

- 缺省 `max_uses = 1`（点一次即失效）、`ttl = 86400000ms`（24 小时，过期不可再点；显式传 `null` 才不过期）。
- 反查闸**不按人校验**——只认"不可猜形态 + 一次性 / `max_uses` + TTL"。`used_by` 只作审计留痕，不作准入。
- **已知取舍：谁拿到 ref 谁就能点。** 把按钮投到群里 = 群成员都能点。要限定受众，只能在投递面把 ref 只发给目标人。

---

## 6. 五个典型模式

1. **渠道**：`api.channel` 注册 `send` + 无状态身份翻译（`resolveSender` / `resolveTarget`），可选 `api.http` 挂 webhook。映射归中心 identity 表，插件只做翻译。
2. **观察源**：外部事件 → `api.trigger` 进过滤队列（规则 → 廉价模型 → Router，不直接烧大模型）；`key` 做"同一进展点只报一次"。
3. **出站集成**：`api.onEvent` 监听 `stage.changed` → `api.effect` 幂等入队 → `api.onEffect` 发 HTTP；失败自动退避重试、不重复生效。
4. **资源同步**：`api.every` 定时拉源 → `api.knowledge.upsert` 落索引；游标 `cursor` / `setCursor` 做增量。
5. **算力**：`api.exec` 注册 `{name, capabilities, health, run, deploy?, invoke?, remove?}`。`capabilities` 缺省 `["ephemeral"]`；`deployed` 档才需要 `deploy` / `invoke` / `remove`。

内置参照看 `plugins/console.ts`（一个渠道插件的完整面，几十行）；其余在 marketplace 里 `cospi plugin install <名>` 后看源码。

---

## 7. 测试你的插件

进程内装载，不起网络：

```js
import { Engine, EventBus, Scheduler } from "@cospi/core";
import { PluginHost, PluginHttpRegistry } from "@cospi/plugin";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "myplugin-"));
const engine = new Engine(state);
writeFileSync(join(state, "plugins.json"), JSON.stringify([
  { module: join(process.cwd(), "plugins/my-plugin.ts"), name: "my-plugin",
    enabled: true, permissions: ["cron", "report"], config: { target: "web:default" } },
]));

const bus = new EventBus();
const scheduler = new Scheduler();
const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry(), bus, scheduler });
await host.start();
await new Promise((r) => setTimeout(r, 300));   // cron 首拍 / 异步装载等它落定
// 断言 engine 侧效果（票 / 台账 / 域事件 / wiki 行）…
host.stop();
```

:::warning 插件仓里没有 `@cospi/plugin/test` 这个 import 面
主仓**没有** `packages/plugin/test/` 目录，`@cospi/plugin` 的 `exports` 只有 `.` 与 `./plugin-paths`。插件要拿 `@cospi/plugin` 的型别，靠 `peerDependencies` + **根入口**。
:::

---

## 8. 热重载与调试

**开发期热重载**：`COSPI_PLUGIN_WATCH=1` 才启用（生产默认零变化）；手动面 `cospi plugin reload <名>`。

- **机制**：`setInterval` **每 5000ms 轮询 mtime**（不是 fs.watch），只盯有磁盘文件句柄的模块；timer `unref()`，不吊住进程退出。mtime 变化 ⇒ `reload(name)`，并**级联重载 `requires` 它的依赖者**。
- 语义：拆旧副作用（cron / http 路由 / channel / exec / 事件 / 效果 / stop 钩子）→ 新模块 `setup` 成功才替换；任一步失败**回滚旧实例**并告警。
- 同名 reload **串行化**（并发调用零交错拆装）；旧实例 `onStop`（含 server close）**`await` 完成之后**才装载新实例。
- 限制：模块级状态随重载丢失；`node_modules` 里解析出的包没有 file 句柄 ⇒ 改了仍需重启。

### 症状 → 原因

| 现象 | 查哪 |
| --- | --- |
| `permission "x" not declared` | `permissions` 白名单没声明老词 `x`（域词不解锁老成员，见 §3） |
| `越权:角色 "x" 无 y 域(缺 api.y;fail-closed)` | `role` / `permissions` 没给 `y` 域 |
| `missing dependency "z"` | `requires` 的插件没启用 / 装载失败 |
| 日志没出现 `ext X: loaded` | `enabled:false`，或 `module` 路径不对 |
| cron 不触发 | `permissions` 里有没有 `cron`；查 `plugin_cron` 表的 `next_ts` |
| webhook 404 | 路径是 `/v1/plugin/<name>/<path>`，`name` 是**注册名** |
| `skipped(缺宿主能力 …)` | `requires_host` 要的宿主能力当前宿主给不出（非 Node 形态常见） |
| `skipped(需 core>=…)` / `skipped(清单格式版本 …)` | ②③ 闸拦下——跳过 ≠ 失败，其余插件照跑 |
| `skipped(缺 required env:…)` | ④ 闸：变量缺失 / 过期，或声明缺 `desc`。`cospi env set <键> <值>` 后重启或 reload |
| `skipped(only_on=…)` | 当前节点 `role` 与 `only_on` 不匹配（多机防脑裂，见 [多机协同](/multi-node)） |

---

## 9. pi 执行期扩展（不是插件，别混）

上面的插件跑在 **daemon 进程内**，经 `PluginHost` 装载，拿得到 `api.*`。还有一类东西跑在 **pi 子进程内**：pi 自己的 extension，由 pi 的加载器编译执行，**不经过 PluginHost，也拿不到 `api.*`**。想在 worker 干活的那一层动手（例如把工具回包里的凭据先擦一遍再回推），只有这一条路。

清单在 `<stateDir>/pi-extensions.json`（数组，**缺文件 = 一个都不装**）：

```jsonc
[
  { "name": "secret-scrub", "file": "pi-extensions/secret-scrub.ts", "enabled": true, "aliases": ["worker"] }
]
```

- `file` 相对 state 目录解析（与 `skills/` 同一落点，随 state 一起备份迁移）；绝对路径原样用。
- `aliases` 缺省 = 所有 worker alias 都装；给了就只在这些 alias 上装。
- 名字不合法或源文件读不出来的条目**跳过而不是报错**——清单是人的声明不是事实，一个笔误不该废掉一整票。
- 每票起步时把放行的扩展复制进 `<agentDir>/extensions/`，pi 自己扫这个目录。**`settings.json` 里没有 `extensions` 白名单**——那个键只吃 `!` / `-`（排除）与 `+`（强制 inclusion）前缀，裸相对路径喂进去只会得到 `Failed to load extension: Cannot find module`。

**插件也能自带 pi 扩展**（不必手改两份配置）：`permissions` 里声明 `pi_extension` 后调

```ts
api.piExtension({ name, file, aliases?, readOnlySafe?, required?, config? });
```

- 落位名强制 `<插件段>__<扩展名>` 命名空间，防跨插件覆盖。
- **逐票授权**：每个扩展登记为资源 `pi_ext:<落位名>`，派单时按工单 person 过 `use` 闸；未授权的**物理不物化**进 `.agentdir/extensions/`。
- **计划段收窄**：`dryrun ∈ {plan, awaiting}` 时只装显式 `readOnlySafe: true` 的扩展。
- **配置注入**：非敏感 `config` 落 `<agentDir>/cospi-ext-config.json`（0600），扩展经 `COSPI_PI_EXT_CONFIG` 读取；**明文密钥直接拒写**。
- **fail-closed**：`required: true` 的扩展缺文件 / 语法坏 / 预检不过 ⇒ 发 `assignment.pi_ext_failed` 并**中止该票**，绝不静默裸跑。
