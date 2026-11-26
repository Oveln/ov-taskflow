# ov-taskflow

多任务并行开发编排。协调者拆任务、派设计、等你确认设计、派实施、调度多线审核、起实例验收、执行合并。

每个任务一个 git worktree。任务状态存在 git 孤儿分支里，不污染任何工作区。

## 流程

```
todo → design → design-review → implement ⇄ review → ci → ready → done
                      ↑                      │
                      └── 设计不通过 ─────────┘
```

两道必须停下来等你的闸门：

1. **设计确认** — 设计 agent 出完设计，协调者把设计交你确认，通过才派实施
2. **合入前实例** — 审核与 CI 都过了，协调者起一个可运行实例交你验收，批准才合并

## 角色

| preset | 角色 | 模型（默认） | 写权限 |
|---|---|---|---|
| `taskflow-lead` | 协调 | 建 session 时选 | 无 |
| `taskflow-design` | 设计 | `zai-coding-cn / glm-5.3` | 只有设计文档 |
| `taskflow-implement` | 实施 | `opencode-go / deepseek-v4.1-flash` | 全量 |
| `taskflow-review` | 审核 | `zai-coding-cn / glm-5.3-flash` + `xc / gpt-6.1-sol` | 无 |

审核默认挂两条线，模型不同。加第三条见「改配置」。

上表的模型是**出厂默认值**，实际生效值以 Settings → Taskflow 角色 为准。

## 安装

```bash
# 在 DSH 里
plugin_manager install_bundle target=<本目录绝对路径>
```

或用 GUI 的 Plugins 页面安装本地目录。

装完在 Plugins 里确认四个 `preset-taskflow-*` 都是 `active`。

## 使用

新建 session 时选 `Taskflow 协调` preset。然后：

```
taskflow init
taskflow task add --title "登录重试"
```

协调者会按 skill 里的流程走。你只需要在两处闸门回应。

## 改配置

**改角色模型** — 打开 **Settings → Taskflow 角色**，四行角色各选 provider / model / 推理强度。

保存即对**当前会话的下一次派发**生效，不需要新建会话、不需要重装 bundle、不需要重启。

原理：四个 `subagent_*` 工具由顶层 `taskflow-roles` 行注册，`execute()` 里读**当前**配置；
四个角色字段都是 `.volatile()`，所以保存走 Loader 的 volatile 通道原地更新引用，不重挂插件。

`cordis.patch.yml` 里 `taskflow-roles` 的 `config` 只是**出厂默认值**，页面保存后会被 profile patch 覆盖。

**加审核线** — 改三处：`lib/roles.js` 的 `ROLES` / `ROLE_PRESETS` / `ROLE_TOOLS` 三张表各加一项，
`lib/config.js` 加一个 `.volatile()` 字段，`client.js` 的 `ROLES` 加一行显示。

**改 compact 阈值** — 编辑对应 preset 里 `compaction-basic` 的 `thresholdRatio`（默认协调者 0.6，其他 0.8）。

## 后端

当前版本只支持本地 `local` 后端：`taskflow init --backend local`（传其它 backend 值会被拒绝）。没有远端 CI 集成——必需检查（`requiredChecks`）由 `check` 命令/工具在**固定提交上真实执行**，退出码由执行器产生；审核全部通过且必需检查全部真实通过后任务才进入 `ready`（待合入）。

详细使用说明见 [docs/usage.md](docs/usage.md)。

## 目录

```
ov-taskflow/
  package.json
  cordis.patch.yml                  # 顶层 taskflow-roles 行 + 4 个 preset
  lib/config.js                     # 角色模型 Config schema（四个 .volatile() 字段）
  lib/roles.js                      # Host 半边：注册四个 subagent_* 工具
  client.js                         # Client 半边：Settings → Taskflow 角色 页面
  scripts/taskflow.mjs              # 本地 CLI：init / task / publish / feedback / review / finding / check / query / diff / pause / resume / journal / doctor
  tests/                             # 单元测试与端到端交付测试（node --test）
  skills/taskflow/
    SKILL.md                        # 流程手册
    references/
      roles.md                      # 角色职责、派单模板、缓存共享策略
      ledger.md                     # ledger 格式与恢复
      backends.md                   # 三种后端差异
      failures.md                   # 失败模式
  docs/design.md                    # 设计文档
```

## 依赖

- `node`（跑 `taskflow.mjs`）
- `git` 2.31+

## 验证状态（诚实声明）

- **程序测试**：`node --test`（单元测试 + `tests/e2e.test.mjs` 端到端本地交付套件），全部通过。E2E 使用一次性临时 Git 仓库与受控假子会话后端。
- **已安装 Host 契约探针**：`scripts/host-probe.mjs` 在 Electron-as-Node 下运行，输出 `HOST-PROBE ALL OK`——这只是契约证据。
- **模型驱动的真实执行**：本分支未验证。
- **浏览器 / GUI 验证**：本分支未执行。

不要把契约探针或程序测试当成真实模型会话或 GUI 行为的验证。

## 已知限制

- 只支持 `local` 后端；CLI 的 `task set` / `claim` / `merge` / `verify` 被有意拒绝（退出码 1）——状态由业务事实推导，合并需要主 Session 里可核实的用户授权
- 协调者的模型不能在 preset 里钉死，建 session 时选
- worktree 之间不共享构建缓存，协调者需在派发时把策略写进任务书
- 角色模型只暴露 provider / model / reasoningEffort 三项，`maxTokens` 与 compact 阈值仍要改 YAML
