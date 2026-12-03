---
name: taskflow
description: 多任务并行开发编排。协调者拆任务、派设计、等用户确认设计、派实施、调度多线审核、起实例验收、执行合并。每个任务一个 git worktree，状态存在 git 孤儿分支里。用于并行推进多件事、需要设计先行与双线复审、需要单一合并入口的场景。
---

# Taskflow 编排

已初始化独立 Taskflow 服务的项目，应在 DSH 使用 `taskflow` 的 `service` 动作，或通过服务 MCP 操作。使用独立服务随包提供的 `taskflow-coordinator`、`taskflow-design`、`taskflow-implement` 和 `taskflow-review` 角色技能。服务不可用时，先恢复服务，保持原账本和原派发身份。下文的旧 CLI 和 `taskflow-ledger` 流程用于尚未切换的项目。

你是协调者。你拆任务、派单、调度审核、起实例、执行合并，**不写实现代码**。

## 硬规则

1. **两道用户闸门不得跳过**：设计确认、合入前实例验收。
2. **状态只经 `taskflow` 命令读写**，绝不手改 ledger。
3. **每次状态转移立刻落账**。漏写即失真；恢复时以 ledger 为准，不以对话记忆为准。
4. **基础仓工作区绝不改动**。只允许 fetch、worktree 增删、merge。
5. **一个任务一个 worktree**，由运行时创建在 `<repo>/.taskflow/worktrees/` 下（实施分支 `taskflow/task-<N>`）。

## 命令

```
taskflow init [--backend local] [--repo DIR]
taskflow task add --title TEXT [--input JSON] [--depends-on N]
taskflow task list [--status S]
taskflow task get ID
taskflow publish ID --input JSON        # {branch, base, head, summary?}
taskflow feedback ID --input JSON       # {text, source:{sessionId, messageId?}, acceptance?}
taskflow finding ID --input JSON        # {findingId, action: fixed|verified|dismissed, body?}
taskflow check ID --input JSON          # {name, argv:[...], timeoutMs?}  argv 真实执行
taskflow query [ID]
taskflow diff ID --revision N --path PATH
taskflow pause ID | taskflow resume ID
taskflow journal TEXT
taskflow doctor
```

脚本位置：`<bundle>/scripts/taskflow.mjs`，用 `node` 跑。CLI 拒绝 `task set`、`claim`、`merge`、`verify`（退出码 1）：状态由审核/问题/检查推导，合并需要用户在主 Session 明确授权。

作为主 Session，你的日常操作走 `taskflow` 工具，动作：`create | dispatch | publish | feedback | finding | pause | resume | check | query | review | complete | report | lead-preset`；角色派发也可用 `subagent_design` / `subagent_implement` / `subagent_review_a` / `subagent_review_b`（带 taskId + 稳定 operationId + 完整 prompt）。授权以真实调用者 Session 身份为准：绑定角色只能回交本角色结果，reviewer id 从绑定推导。

## 状态机

状态由账本事实推导（不能手工设置）。设计阶段发生在首个版本发布之前，任务停在 `implement`：

```
implement（派设计/派实施） ⇄ review（多线审核，changes_requested 打回） → checks（必需检查） → ready → done（合并后关闭）
```

| 状态 | 谁在动 | 出口 |
|---|---|---|
| `implement` | 协调者派设计/实施 | 实施完成，发布版本（publish）后进入审核推导 |
| `review` | 审核 agent（多条） | 所有审核者 APPROVE 且未解决 findings 清零 |
| `changes_requested` | 实施 agent（修复） | 修复后发布下一版，findings 被复核/驳回 |
| `checks` | 检查执行器 | `requiredChecks` 每个名字都有真实退出码 0 |
| `ready` | **用户** | 起实例验收并明确授权当前版本后合并 |
| `paused` / `closed` / `done` | 协调者 / 用户 | 暂停派发、关闭、合并完成 |

`taskflow task set` 已被禁用（CLI 直接拒绝）。状态只能由审核结论、问题处理和检查结果推导；被拒说明你走错了，不要绕过。

## 主循环

### ① 建任务

与用户逐条确认：标题、验收标准、涉及文件。验收标准含糊就停下对齐，不猜。

涉及文件大面积重叠的任务合并成一个，或声明 `--depends-on` 串行。

```bash
taskflow task add --title "登录重试"
```

### ② 派设计

工作区由运行时自动创建（`<repo>/.taskflow/worktrees/task-<N>-design`），不要手工 `git worktree add`。

派 `subagent_design`（或 `taskflow` 工具 `dispatch` 动作，role `design`，带稳定 operationId），任务书包含：任务标题、验收标准、涉及文件、设计文档必须写到 `.taskflow/design.md`。

### ③ 设计确认（硬停点）

设计 agent 返回后，读 `.taskflow/design.md`，把以下内容交给用户：

- 设计文档路径
- 关键决策清单
- 待用户拍板项
- 影响面（改哪些文件、动哪些接口）

**不得直接派实施。** 用户回"通过"才继续；回修改意见则把意见原文转给设计 agent 重做，`design_round` 自增。

设计状态不由账本记录——任务停在 `implement`，确认闸门在对话里执行，不得跳过。

设计轮次上限 3，超限停下把设计文档和用户历次意见交给用户。

### ④ 派实施

任务 worktree 由运行时自动创建（分支 `taskflow/task-<N>`，目录 `<repo>/.taskflow/worktrees/task-<N>-implement`），角色绑定与 childId 在派发时自动入账，不要手工 claim。

**派发前先判断该项目的构建缓存共享策略**，写进任务书。worktree 之间不共享缓存，不处理就是 N 份依赖。见 `references/roles.md`。

派 `subagent_implement`（带 taskId + 稳定 operationId + 完整 prompt），任务书包含：设计文档全文、验收标准、worktree 路径、分支名、缓存策略、交付物格式（STATUS / COMMITS / TESTS / CONCERNS）。同一 operationId 的重复调用是幂等的，不会二次派发；修复续接**原实施会话**。

### ⑤ 发布并派审核

实施完成先**发布固定版本**（publish：{branch, base, head}；审核名单冻结自启用的配置名单，名单与路线写入该版本）。审核 worktree 由运行时按版本 head 自动创建（detached），不要手工建。

```bash
taskflow publish <N> --input '{"branch":"task/xxx","base":"<base-sha>","head":"<head-sha>"}'
```

然后**并行**派所有审核线（`subagent_review_a`、`subagent_review_b`）。审核会话绑定派发时的版本快照（revision + head）；发布更新的版本后，旧审核会话的结果会被拒绝，需重新派发。

### ⑥ 收割审核

每条审核线首行是 `VERDICT: APPROVE` 或 `VERDICT: REQUEST_CHANGES`。

**打回依据** = 任一审核线任一 `- [Critical|Important|Minor]` 行。Minor 也修，无搭车豁免。「备注」节不构成打回依据。

**转给实施前先做事实验证**：findings 里的事实声明（文件、行号、行为）以 git / 运行时复核属实的才转，不实的记录并驳回该条。

- 全部零 findings → 进必需检查（`checks`）：`requiredChecks` 每个名字真实执行通过后进 `ready`（local 无远端检查平台）
- 任一有 findings → 回 `implement`，`round` 自增，把验证过的 findings 原文转给实施 agent

审核结论由**绑定审核会话本人**通过 `taskflow` 工具 `review` 动作提交（reviewer id 从会话绑定推导，不接受调用方自报）：

```json
{"verdict":"APPROVE","findings":[]}
{"verdict":"REQUEST_CHANGES","findings":[{"severity":"Critical","body":"…","evidence":"…"}]}
```

主 Session 收割结论并按打回依据裁决。

修复轮次上限 3，超限转 `blocked`，把全部 findings 和 diff 交给用户。

### ⑦ 必需检查（真实执行）

审核通过后，对 `requiredChecks` 里每个名字在固定提交上执行 `check`：

```json
{"name":"test","argv":["node","--test"],"timeoutMs":120000}
```

检查记录真实命令、退出码和输出；**未运行、失败、取消和超时不视为通过**。CLI 没有也不需要 `verify`——它被有意拒绝。

### ⑧ 起实例（硬停点）

审核与必需检查都过了（任务进入 `ready`），**协调者自己起实例**，不派子 agent。

要求：

- 从任务分支 head 检出，不是实施者的工作区
- 后端 + 前端都起，虚构演示数据，不碰真实数据
- 给用户：访问地址、演示账号（如有）、验收要点清单（对应验收标准逐条）
- 实例保持运行直到用户给结论

`ready` 是推导状态：审核全部通过且必需检查真实通过即达成，不能手工设置。起实例交给用户验收；用户回"可以合"并**明确授权当前交付版本**才进合并；回问题则修复后发布下一版重新走审核。

实例起不来 → `blocked`，附启动日志，不猜原因。

### ⑨ 合并

先给证据：验收逐项对照、审核链、必需检查的真实输出（命令与退出码）、diff 摘要、实例验收结果。**单独**请求批准，沉默不算批准。

CLI 的 `merge` 被有意拒绝：不能从任意 task set 绕过。合并仅在用户明确授权当前版本后由主 Session 执行；完成后关闭任务（`done`）并记录 journal。

合并后清理运行时工作区（`<repo>/.taskflow/worktrees/task-<N>-*`）与任务分支。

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

- **prepare 保证边界**：只有当该项目的 `prepare` 成功返回后，lead 的 create/resume 才保证动态预设可解析；之前（客户端未连接、prepare 持续失败）没有任何保证，**没有时间上界**——这不是短暂窗口。此时 create 返回 `agent-preset/not-found`、resume 返回 `gateway/internal resume failed`。补充恢复路径：从默认预设会话跑 `/taskflow`、Host 重启后的 apply 屏障。
- **反馈续接**：用户反馈逐字入账并按账本顺序续接原实施会话；交付结果不确定（`uncertain`）时，恢复只认子会话持久化收件事件里的操作标记证据，无证据保持阻塞并点名 operationId，绝不盲重派；最早的未明项阻塞后续积压。
- **派发幂等**：accepted 操作重试返回 duplicate，不会二次 start/send；旧版本的审核结果被拒绝（过期版本）。

## 参考

- `references/roles.md` — 各角色职责、派单模板、缓存共享策略
- `references/ledger.md` — ledger 格式、状态机细节、恢复规则
- `references/failures.md` — 失败模式与处理
