# 失败模式

| 情况 | 处理 |
|---|---|
| 子 agent 失联（派发报错或无报告） | 清点在途，对未报告者重派一次；仍失联则 `blocked` |
| prepare 成功之前的 lead create/resume | create 报 `agent-preset/not-found`、resume 报 `gateway/internal resume failed`。此状态**无时间上界**（客户端未连接或 prepare 持续失败都会一直如此），直到 prepare 成功或走补充恢复路径（默认预设会话跑 `/taskflow`、Host 重启后的 apply 屏障） |
| 派发结果 `uncertain`（目录无该 childId / 收件箱无操作标记回执） | 意图保留、**禁止盲重派**；按错误里点名的 operationId 核对真实证据后再显式处理。重试无证据时继续阻塞，不会二次 start/send |
| accepted 操作重试 | 幂等返回 duplicate：不新建子会话、不重发消息 |
| 旧版本审核结论（发布更新版本后才回交） | 被拒绝（过期版本），不落账；为该版本重新派发审核会话 |
| 反馈积压被某个未明确项挡住 | 最早的未明项决定停止点；已恢复的条目保持 accepted，后续条目不被绕过处理 |
| 检查"通过"无执行器证据 | `check` 只认真实执行的退出码；未运行、失败、取消、超时和 `pending` 尝试都不视为通过，不更新就绪状态 |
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
2. 状态不能手工设置——通过业务操作修正（发布、审核结论、finding 复核、真实执行检查）；被拒绝的操作（`task set`、伪造检查结果、伪造批准）不是修正手段
3. `taskflow journal` 记一笔说明为什么修正

不要直接手改 ledger JSON。

## 上下文压缩后

第一件事：

```bash
taskflow task list
taskflow doctor
```

以 ledger 为准重建在途状态。**不要凭记忆重派**。

`doctor` 输出 `{ok, repo, common, tasks, git}` 基础自检。它不检查 worktree 完整性；角色工作区缺失/损坏时按恢复规则重新核对绑定，不要凭空重建。
