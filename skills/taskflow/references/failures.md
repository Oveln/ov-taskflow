# 失败模式

| 情况 | 处理 |
|---|---|
| 子 agent 失联（派发报错或无报告） | 清点在途，对未报告者重派一次；仍失联则 `blocked` |
| `agentPreset` id 拼错 | 只在派发时暴露，返回 errored tool result，不建子 agent。检查 preset 是否已注册 |
| ledger CAS 连续失败 5 次 | 停止，报用户——正常单写者场景不该发生，出现即说明有第二个写者 |
| worktree 报分支已被检出 | 先 `worktree remove` 旧目录或换路径，绝不 `--force` |
| 基础仓工作区被改动 | 立即停止。基础仓只允许 fetch / worktree 增删 / merge |
| 远端 API 非 2xx | 重试一次；仍失败则 `blocked`，附状态码 |
| 审核线与实施者互相矛盾 | 协调者以代码事实裁决；裁不了则 `blocked` |
| 设计轮次超上限（默认 3） | `blocked`，把设计文档和用户历次意见交给用户 |
| 修复轮次超上限（默认 3） | `blocked`，把全部 findings 和 diff 交给用户 |
| 实例起不来 | `blocked`，附启动日志，不猜原因 |
| 用户长时间不回应闸门 | 保持现状，不自行推进。可以提醒一次 |
| 任务依赖未满足 | 不派发，等依赖 `done` 后自动补位 |

## 失联判定

**不要凭"没收到消息"就判定失联。** 子 agent 完成时会自动发通知；通知可能延迟。

判定失联的依据：

1. 派发调用本身报错（返回 errored tool result）
2. `list_agents` 显示该 agent 不存在
3. 长时间无通知且 worktree 无任何文件变化（`git status` 无改动、mtime 未更新）

**绝不能因为"看起来没动静"就重派**——会造成同写域双 agent 冲突，两个 agent 同时改同一批文件。

## 打回的事实验证

审核 findings 里的每条事实声明（文件存在、行号正确、行为如描述）在转给实施前必须复核：

```bash
git -C <worktree> show <head>:<file> | sed -n '<line>p'
```

不实的记录并驳回该条，向原审核线说明。**不要原样转发未验证的 findings**——实施者会照着改，改错地方比不改更糟。

## 状态失真

如果发现 ledger 与实际情况不符（例如 ledger 说 `implement` 但 worktree 里代码已完整）：

1. 先确认实际状态（读 worktree、看 git log）
2. 用 `taskflow task set` 修正到正确状态
3. `taskflow journal` 记一笔说明为什么修正

不要直接手改 ledger JSON。

## 上下文压缩后

第一件事：

```bash
taskflow task list
taskflow doctor
```

以 ledger 为准重建在途状态。**不要凭记忆重派**。

`doctor` 报 worktree 缺失时，先确认该任务是否真的在途（`status` 不是 `done`），再决定重建还是标记 `blocked`。
