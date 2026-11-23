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

审核默认挂两条线，模型不同。加第三条 = 复制一段 YAML。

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

**改角色模型** — 编辑 `cordis.patch.yml` 里对应 `role-*` 的 `agentOptions`，重装 bundle。

```yaml
- id: role-implement
  config:
    agentOptions:
      provider: opencode-go
      model: deepseek-v4.1-flash
      reasoningEffort: max
```

**加审核线** — 复制 `role-review-b` 整段，改 `id`、`toolName`、`agentOptions`。

**改 compact 阈值** — 编辑对应 preset 里 `compaction-basic` 的 `thresholdRatio`（默认协调者 0.6，其他 0.8）。

## 后端

`taskflow init --backend local|github|forgejo`

| 后端 | 状态 | CI |
|---|---|---|
| `local` | 完整可用 | 无（测试属于项目自身责任） |
| `forgejo` | 未实现 | 读远端 pipeline |
| `github` | 未实现 | 读远端 checks |

`local` 模式下 `review` 直接转 `ready`，没有 `ci` 阶段。

## 目录

```
ov-taskflow/
  package.json
  cordis.patch.yml                  # 4 个 preset
  scripts/taskflow.mjs              # 状态机 + ledger + 后端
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

## 已知限制

- `forgejo` / `github` 后端的 `verify` 和 `merge` 未实现，调用返回退出码 1
- 协调者的模型不能在 preset 里钉死，建 session 时选
- worktree 之间不共享构建缓存，协调者需在派发时把策略写进任务书
