---
layout: home

hero:
  name: cospi
  text: Git 与本地文件为真源的数字员工底座
  tagline: 一台常驻 daemon 收事件、派工单、调度执行体、记台账；权限、预算与审计是系统规则，不是口头约定。
  image:
    src: /logo.svg
    alt: cospi 极简线条猫猫 π 标识
  actions:
    - theme: brand
      text: 快速上手
      link: /quickstart
    - theme: alt
      text: 总体架构
      link: /architecture
    - theme: alt
      text: 插件市场
      link: https://github.com/cospi-agent/marketplace

features:
  - title: 五词主链
    details: Event → Trigger → Ticket → Executor → Report(+ledger)。新能力必须先归位到 EventSource / Executor / Tool / Storage 四条缝之一。
  - title: 两棵树，都不进 Git 的只有 runtime
    details: 工程根是版本化的声明面；`runtime/` 是过程产物（会话、日志、缓存、worktree），删了不影响账目。
  - title: 权限是白名单，未声明即抛
    details: 插件能力词表封闭。`permissions` 没写的 `api.*` 调用直接抛错，不静默降权。
  - title: 模型流量单点出口
    details: 所有模型调用经 ModelGW，按 user × channel × purpose × class × transport 五维入台账；不经网关的调用 = 计量盲区。
  - title: 凭据不落盘
    details: 配置里写 `"env:VAR"`，缺失即加载失败；出口统一脱敏，密钥不随备份、日志与归档外流。
  - title: 分级算力
    details: L0 本机 worktree、L1 硬件隔离 VM、平台中立的 L2 Runner 与固化函数，外加外部 / 人类执行体。
---

## 三十秒建立心智模型

一条任务在 cospi 里只会走一条路：

```mermaid
flowchart LR
  E[Event 发生的事] --> T[Trigger 过滤队列]
  T --> R[Router 判断要不要干]
  R --> K[Ticket 工单]
  K --> X[Executor 执行体]
  X --> G[ModelGW 唯一模型出口]
  G --> L[(ledger 台账)]
  X --> P[Report 交付物]
```

四个词记住就够了：

| 词 | 是什么 | 反面 |
| --- | --- | --- |
| **Ticket** | 唯一执行单元。Router 派发的一切工作都以工单存在 | 没有工单的模型调用只允许是决策与摘要类 |
| **Executor** | 谁干活：本机 pi、VM、远端 Runner、外部程序、人 | 换执行体不换概念 |
| **`permissions`** | 插件能力白名单 | 没声明就用 = 抛错，不是"降级放行" |
| **`env:VAR`** | 密钥引用写法 | 变量缺失 = 加载即拒，不静默当成"没配" |

## 我该读哪一篇

| 你是谁 / 想干什么 | 从这里开始 |
| --- | --- |
| 第一次装，想跑通一条任务 | [快速上手](/quickstart) |
| 想知道整体怎么拼、为什么这样设计 | [总体架构](/architecture) · [设计宪法](/DESIGN) |
| 要改配置、加模型、接 MCP / 飞书 / GitHub | [配置手册](/config) · [接入测试指南](/integration) |
| 只想查命令怎么写 | [CLI 参考](/cli) |
| 要写插件或 pi 执行期扩展 | [插件与扩展开发](/plugin-dev) · [插件市场与分发面](/plugin-market) |
| 要写文件夹承载的自动化钩子 | [Hooks 指南](/hooks) |
| 多台机器 / 主从协同 | [多机同步与主从协同](/multi-node) |
| 要换机、升级、回滚 | [数据迁移与更新](/upgrade) |
| 在 Windows 上部署 | [Windows 部署与 PATH](/windows) |
| 想知道哪些能力有代码、哪些还缺 | [能力与差距](/capabilities) · [能力事实矩阵（自动生成）](/capabilities.generated) |

## 环境要求

Node.js ≥ 23.6、npm、Git。发布包跑编译后的 JavaScript，不需要克隆源码，也不需要全局装 CLI。

:::tip 命令口径
对外文档一律写 `npx @cospi/cli <命令>`。npm 包名是 `@cospi/cli`，`cospi` 只是它提供的可执行文件名——`npx cospi` 不存在。在源码仓里开发时才用 `node packages/cli/src/main.ts <命令>`。
:::
