# 后端

三种模式，由 `taskflow init --backend` 决定，存在 ledger 的 `backend` 字段里。

| 动作 | local | forgejo / github |
|---|---|---|
| 任务登记 | ledger 行 | 建 issue + label，ledger 记 issue 号 |
| 状态流转 | ledger 行 | 改 label，成功后写 ledger |
| 交付物 | 分支 | 分支 + PR（body 含 `Closes #N`） |
| CI | 无 | 读 pipeline / checks |
| 合并 | `git merge --no-ff` | 平台合并 API |
| 认证 | 无 | token 从环境变量读 |

## 共同原则

**ledger 先落，远端后同步。**

远端调用失败时 ledger 记 `sync: pending`，不前进状态。恢复时以 ledger 为准，重放未同步的远端操作。

理由：协调者上下文会被压缩，恢复时读 20 个 issue 走 API 又慢又贵；读一个 blob 是一次 `git cat-file`。ledger 是快路径，远端是给人看的。

## local

无外部依赖。合并是 `git merge --no-ff`。

**没有 CI 阶段。** 测试属于项目自身责任：实施者在自己的 worktree 里跑、审核者复核结论。流程不提供测试闸门。

这是刻意选择——自造一个半吊子 CI 不如不做。如果以后想在本地也跑一次测试命令，加一个 `ci.local_command` 配置项即可。

## forgejo

常量：

- 四张 status label：`status/待办` `status/进行中` `status/待合并` `status/完成`
- 状态映射：`todo`→待办、`design`/`implement`/`review`→进行中、`ready`→待合并、`done`→完成
- PR body 必含 `Closes #N`

API 调用经 `taskflow` 脚本，不直接 curl。token 从环境变量读，不落盘、不进对话。

已知坑：

- 打 label 返回 200 但响应数组无目标名 = label 名不存在，API 静默忽略。必须核对响应数组含目标 `"name"`
- merge 返回 403 = 默认分支有保护规则，此版 API 无法预查
- merge 冲突返回 405 且错误消息有误导性，只作辅助信号；打回依据只认 `mergeable == false`
- issue 与 PR 共用同一计数器，编号只取响应 `.number`
- `GET /issues` 必须带 `type=issues`，否则 PR 会混入

## github

与 forgejo 形状接近（Forgejo 是 GitHub API 的克隆），差异在 base URL、认证头、label 端点路径。

CI 读 GitHub Actions 的 check runs 状态。

## 未实现

`taskflow verify` 和 `taskflow merge` 在 forgejo / github 模式下目前返回「尚未实现」并退出码 1。需要平台凭据和 API 调用实现。

local 模式完整可用。

## 切换后端

ledger 的 `backend` 字段决定行为。切换需要：

1. 所有在途任务先到 `done` 或 `blocked`
2. 手工改 ledger 的 `backend` 字段（唯一允许手改的场景之一）
3. `taskflow journal "切换后端到 <新值>"`

不支持在途任务跨后端迁移。
