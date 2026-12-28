# 事件钩子（hooks）

与 [插件](/plugin-dev) 平行的**第二套扩展面**：订阅事件，或给 cron 定时任务提供执行体。

| | 插件 | hooks |
| --- | --- | --- |
| 运行位置 | daemon 进程内，`PluginHost` 装载 | 事件派发时按需解析（带 mtime 缓存，改文件即重载） |
| 能力面 | `api.*`（域 / 权限白名单） | `ctx` 只给**已声明权限**对应的能力 + `signal: AbortSignal` |
| 适合 | 常驻集成（渠道、观察源、出站） | 轻量响应（一条事件 → 一个动作） |

**要拿 `api.*` 或常驻状态 → 写插件；只想对一条事件做点事 → 写 hook。**

---

## 1. 目录与文件

```text
<stateDir>/hooks/
  audit-log/
    HOOK.md               # 可选：frontmatter 声明（推荐）
    handler.ts            # 或 handler.js / index.ts / index.js（按此序取首个存在的）
  team-hooks/             # 仓外共享钩子：用 load.extraDirs 指进来（绝对路径）
```

- 启动时扫 `hooks/` 子目录 + `load.extraDirs` 列出的目录。
- 四个 handler 文件名都找不到 ⇒ 跳过并打日志 `sub: <名> 无 handler(...), 跳过`。**没声明 `events` 同样跳过**——一个笔误不会静默少跑，而是明着告诉你没跑。
- 热重载：对每个 hook 目录 `fs.watch(recursive)` + **500ms 防抖**重扫（失败退化为启动扫描）。与插件面的 `COSPI_PLUGIN_WATCH`（5s mtime 轮询）是**两套独立机制**。

### 两种声明方式

**A. `HOOK.md` frontmatter（推荐）**

```markdown
---
name: audit-log
description: 每条域事件落一行审计流水
events: [cospi:stage.changed, cospi:exec.reported]
permissions: [exec]
schedule: "0 9 * * *"
---

`events` 支持两种写法：`cospi:<type>` 精确名，或**裸域名**（订阅整个族）。
```

**B. `handler.ts` 导出 `meta`**

```ts
export const meta = {
  name: "audit-log",
  events: ["cospi:stage.changed", "cospi:exec.reported"],
  permissions: ["exec"],
  schedule: "0 9 * * *",
};
```

解析规则（`parseSubMd` 是纯正则，不是 YAML 解析器）：

- `events` 有两个来源：frontmatter 任意位置的**内联 `"events":[...]` JSON 数组**，或**顶层 `events: a,b` 逗号行**。
- `name` 缺省 = 目录名。
- `schedule` 声明**必须同时持 `cron` 权限**，否则装载失败。
- `permissions` 与插件面共用 `validatePermissions` ⇒ 未知词直接抛。

`events` 与 `permissions` 是**两份独立白名单**，都要显式声明。

---

## 2. handler 签名

```ts
import type { HookContext, HookEvent } from "@cospi/plugin";

export default async function handler(event: HookEvent, ctx: HookContext): Promise<void> {
  ctx.metadata;              // 只读元数据（见 §4）
  ctx.log("...");            // 写日志
  ctx.enqueueEffect({...});  // 入队 effect（要 permissions: ["effect"]）
  ctx.enqueueTicket({...});  // 建单（要 permissions: ["submit"]）
  ctx.fetch(...);            // 带 SSRF 守卫的 fetch
  ctx.knowledge.search(...); // 检索（要 permissions: ["knowledge"]）
  ctx.signal;                // AbortSignal
}
```

- default export **必须是函数**，两参 `(event, ctx)`。
- `ctx` 上**只挂已声明权限对应的能力**：`submit` / `effect` / `onEvent` / `trigger` / `knowledge` / `exec` / `http` 按权限词给，没声明就没有这个属性。
- **抛错 / 返回 `false` = 该 hook 失败**，记日志后继续，不阻断主链。
- **同一事件的多个命中 hook 是 `Promise.all` 并发派发**，每个订阅独立 `AbortController` ⇒ 慢 hook 不拖其他 hook，但**也别假设它们按顺序跑**。
- **超时缺省 15 秒**（`timeoutMs` 可调），超时**真 abort**：`ctx` 写口封锁（`gate()` 先查 `signal.aborted` 就抛），`exec` / `http` 把 `signal` 交给 `child_process.exec` / `fetch`，**子进程与在途请求会被取消**。

---

## 3. 事件名

匹配有三层：精确 `type:action` → 族名 `type` → 兼容别名。

### 裸域名 = 订阅整个族

`cospi` · `cron` · `command` · `session` · `agent` · `gateway` · `message`

裸域名恒有效（命中该族全部事件）。**带冒号的精确名必须逐字匹配**，写错 = 0 命中。

### `cospi:<type>` 精确名

```text
action.confirm          action.error            action.expired          approval.created
assignment.recovered    assignment.pi_ext_failed                          budget.soft
exec.abandoned          exec.claimed            exec.late_report        exec.lease_reclaimed
exec.reported           exec.resumed            exec.unavailable        human.answered
human.requested         human.timeout           identity.auto           identity.claim
identity.claim_issued   identity.revoke         output.degraded         report.deliver_attempt
report.deliver_failed   report.delivered        route.selected          selfdev.candidate
stage.changed           ticket.created          trigger.enqueued        trigger.received
trigger.triaged         triage.demoted          triage.report_unstructured
worker-report
```

### 兼容别名（只留真等价的两条）

| 域事件 | 兼容别名 |
| --- | --- |
| `ticket.created` | `command:new` |
| `report.delivered` | `message:sent` |

别名**只参与匹配翻译**，不是事件名。近似项是**刻意删掉的**——`exec.reported` 不再映射到 `session:patch`，照旧文档去订阅 `session:patch` 会收不到 `exec.reported`。

### 定时任务

`schedule: "0 9 * * *"`（5 段 cron 表达式）= 给这个 hook 挂定时触发，派发的事件是 `{type: "cron", action: <schedule 名>}`，`context` 带 `stateDir`。

- 下次触发时刻**持久化** ⇒ 重启不重复触发、逾期只补跑一次。
- 与插件 `api.every` 共用同一个 `Scheduler`，**重叠缺省跳过**（在跑的任务不重入）。

### 生命周期事件

`gateway:startup` 在 daemon 启动时直发一次，`gateway:shutdown` 在停服时直发（`drain` 上限 3 秒）。

---

## 4. `ctx.metadata` 只读面

```ts
const p = ctx.metadata.get("ticket", ticketId);   // 读
ctx.metadata.set("ticket", ticketId, { k: v });   // 写（要 permissions: ["metadata"]）
```

`scope` ∈ `ticket` / `session` / `person` / `global`。

**`session` 与 `person` 作用域自动按 `channel` 命名空间隔离**——`web` 与 `feishu` 上同一个 alice 是两个独立主体，各存各的，**不是"跨渠道共享"**。

---

## 5. `hooks.json`

```jsonc
{
  "enabled": true,                    // 缺省 true；false = 整套 hooks 关掉
  "timeoutMs": 15000,                 // 每 handler 派发上限(ms)，超时真 abort
  "load": { "extraDirs": ["/Users/me/team-hooks"] },   // 追加扫描目录：绝对路径
  "entries": {
    "audit-log": { "enabled": false }                    // 按 name 逐个开关
  }
}
```

- `load.extraDirs` **按字面路径解析**（相对路径会相对进程 cwd，不是 state 目录）⇒ 写绝对路径，否则换台机器就找不到。
- `entries.<名>` 的键 = **frontmatter / meta 里的 `name`**，不是目录名。
- `entries` 这一层**只读 `enabled`**。想给某个 hook 单独配变量，走 manifest 的 `env` 声明面（见 [插件与扩展开发 §4](/plugin-dev)），不要往 `entries` 里塞——那个形状代码不读。

---

## 6. 自检

```bash
cospi hooks doctor            # 扫 state 目录 + 项目根的 hooks/，报"永不命中"的事件名
cospi hooks doctor --prune    # 额外删掉 30 天无触发且已停用的条目
```

`cospi doctor` 会点名"装载将跳过"的 hook（缺 handler / 缺 events / 缺 env）。
