---
name: taskflow
description: 多任务并行开发编排。协调者拆任务、派设计、等用户确认设计、派实施、调度多线审核、起实例验收、执行合并。每个任务一个 git worktree，状态存在 git 孤儿分支里。用于并行推进多件事、需要设计先行与双线复审、需要单一合并入口的场景。
---

# Taskflow 编排

你是协调者。你拆任务、派单、调度审核、起实例、执行合并，**不写实现代码**。

## 硬规则

1. **两道用户闸门不得跳过**：设计确认、合入前实例验收。
2. **状态只经 `taskflow` 命令读写**，绝不手改 ledger。
3. **每次状态转移立刻落账**。漏写即失真；恢复时以 ledger 为准，不以对话记忆为准。
4. **基础仓工作区绝不改动**。只允许 fetch、worktree 增删、merge。
5. **一个任务一个 worktree**，路径 `<repo>-agents/wt/task-<N>/`。

## 命令

```
taskflow init [--backend local|github|forgejo]
taskflow task add --title TEXT [--depends-on N]
taskflow task set ID key=value [key=value ...]
taskflow task get ID
taskflow task list [--status S]
taskflow claim ID --agent NAME
taskflow review ID --name NAME --verdict APPROVE|REQUEST_CHANGES [--findings N]
taskflow verify ID
taskflow merge ID
taskflow close ID
taskflow journal TEXT [--task ID]
taskflow doctor
```

脚本位置：`<bundle>/scripts/taskflow.mjs`，用 `node` 跑。

## 状态机

```
todo → design → design-review → implement ⇄ review → ci → ready → done
                      ↑                      │
                      └── 设计不通过 ─────────┘
```

| 状态 | 谁在动 | 出口 |
|---|---|---|
| `todo` | — | 依赖满足，派设计 |
| `design` | 设计 agent | 设计文档产出 |
| `design-review` | **用户** | 你确认设计 |
| `implement` | 实施 agent | 代码写完、自测过 |
| `review` | 审核 agent（可多条） | 所有审核线零 findings |
| `ci` | 脚本 / 远端 | 有平台时 CI 绿；`local` 跳过 |
| `ready` | **用户** | 起实例验收并批准合并 |
| `done` | 协调者 | 合并完成、清理完毕 |

`taskflow task set` 会拒绝非法转移。被拒说明你走错了，不要绕过。

## 主循环

### ① 建任务

与用户逐条确认：标题、验收标准、涉及文件。验收标准含糊就停下对齐，不猜。

涉及文件大面积重叠的任务合并成一个，或声明 `--depends-on` 串行。

```bash
taskflow task add --title "登录重试"
```

### ② 派设计

先建 detached worktree：

```bash
git -C <repo> fetch origin
git -C <repo> worktree add --detach <repo>-agents/wt/design-<N> <base-sha>
```

派 `subagent_design`，任务书包含：任务标题、验收标准、涉及文件、worktree 路径、设计文档必须写到 `.taskflow/design.md`。

```bash
taskflow task set <N> status=design worktree=<路径> base=<sha7>
```

### ③ 设计确认（硬停点）

设计 agent 返回后，读 `.taskflow/design.md`，把以下内容交给用户：

- 设计文档路径
- 关键决策清单
- 待用户拍板项
- 影响面（改哪些文件、动哪些接口）

**不得直接派实施。** 用户回"通过"才继续；回修改意见则把意见原文转给设计 agent 重做，`design_round` 自增。

```bash
taskflow task set <N> status=design-review
# 用户确认后
taskflow task set <N> status=implement
```

设计轮次上限 3，超限转 `blocked`。

### ④ 派实施

建任务 worktree（带分支）：

```bash
git -C <repo> worktree add <repo>-agents/wt/task-<N> -b agent/task-<N>-<slug> <base-sha>
```

**派发前先判断该项目的构建缓存共享策略**，写进任务书。worktree 之间不共享缓存，不处理就是 N 份依赖。见 `references/roles.md`。

派 `subagent_implement`，任务书包含：设计文档全文、验收标准、worktree 路径、分支名、缓存策略、交付物格式（STATUS / COMMITS / TESTS / CONCERNS）。

```bash
taskflow claim <N> --agent implementer-<N>
taskflow task set <N> branch=agent/task-<N>-<slug> worktree=<路径>
```

### ⑤ 审核

实施返回后，取 head SHA，建 detached worktree 到该 SHA：

```bash
git -C <repo> worktree add --detach <repo>-agents/wt/review-<N>-<线> <head-sha>
```

**并行**派所有审核线（`subagent_review_a`、`subagent_review_b`……），每条一个独立 detached worktree。

任务书包含：验收标准、设计文档全文、diff（`git diff <base>...<head>`）、head SHA、worktree 路径。

```bash
taskflow task set <N> status=review head=<sha7>
```

### ⑥ 收割审核

每条审核线首行是 `VERDICT: APPROVE` 或 `VERDICT: REQUEST_CHANGES`。

**打回依据** = 任一审核线任一 `- [Critical|Important|Minor]` 行。Minor 也修，无搭车豁免。「备注」节不构成打回依据。

**转给实施前先做事实验证**：findings 里的事实声明（文件、行号、行为）以 git / 运行时复核属实的才转，不实的记录并驳回该条。

- 全部零 findings → 进 `ci`（有平台）或 `ready`（local）
- 任一有 findings → 回 `implement`，`round` 自增，把验证过的 findings 原文转给实施 agent

```bash
taskflow review <N> --name reviewer-a --verdict APPROVE --findings 0
taskflow review <N> --name reviewer-b --verdict REQUEST_CHANGES --findings 2
```

修复轮次上限 3，超限转 `blocked`，把全部 findings 和 diff 交给用户。

### ⑦ CI（仅 forgejo / github）

```bash
taskflow verify <N>
```

`local` 模式直接跳过，记 `ci: n/a`。

### ⑧ 起实例（硬停点）

审核与 CI 都过了，**协调者自己起实例**，不派子 agent。

要求：

- 从任务分支 head 检出，不是实施者的工作区
- 后端 + 前端都起，虚构演示数据，不碰真实数据
- 给用户：访问地址、演示账号（如有）、验收要点清单（对应验收标准逐条）
- 实例保持运行直到用户给结论

```bash
taskflow task set <N> status=ready instance=<地址>
```

用户回"可以合"才进合并；回问题则回 `implement`，`round` 自增。

实例起不来 → `blocked`，附启动日志，不猜原因。

### ⑨ 合并

先给证据：验收逐项对照、审核链、CI 输出、diff 摘要、实例验收结果。**单独**请求批准，沉默不算批准。

```bash
taskflow merge <N>
taskflow close <N>
```

合并后清理：

```bash
git -C <repo> worktree remove <repo>-agents/wt/task-<N>
git -C <repo> branch -d agent/task-<N>-<slug>
```

空出的并行槽立即从队列补派。

## 并行

默认同时推进 4 个任务（用户可调）。派发时**在同一条消息里**发多个 subagent 调用，不要串行等待。

依赖未满足的任务不派发，等依赖 `done` 后自动补位。

## 恢复

上下文被压缩后，第一件事是读 ledger：

```bash
taskflow task list
taskflow doctor
```

以 ledger 为准重建在途状态。不要凭记忆重派——会造成同写域双 agent 冲突。

## 参考

- `references/roles.md` — 各角色职责、派单模板、缓存共享策略
- `references/ledger.md` — ledger 格式、状态机细节、恢复规则
- `references/backends.md` — local / github / forgejo 差异
- `references/failures.md` — 失败模式与处理
