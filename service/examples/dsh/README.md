# DeepSeek Harness 接入 Taskflow

使用提供 `taskflow` 独立服务入口的 DSH 宿主，在一次性测试仓库启动服务。

```text
ov-taskflow init --backend local --repo <repo>
ov-taskflow serve --repo <repo>
```

在 DSH 协调者会话的 `taskflow` 工具选择 `service`，以仓库工作区作为当前目录。查询任务时传入以下内容。

```json
{"kind":"query","query":{"kind":"tasks","cursor":null,"limit":20}}
```

使用当前任务状态返回的版本准备角色。调用 `kind: "dispatch"` 并传入完整命令信封，命令为 `assignment.transition`，将 `action` 设为 `prepare`，`assignmentId` 和 `sessionRef` 设为 `null`。宿主预留子会话并从服务获取已验证的工作区。角色从该工作区确认派发，读取任务上下文并提交结果。使用发布包中的对应角色技能获取命令和字段说明。

实施反馈使用 `kind: "resume_feedback"` 和标准 `feedback` 信封。重放同一反馈时保留完整信封。宿主从原实施会话的收件记录核对是否已送达。无法核对原会话时，保存反馈并呈现续接阻塞，由协调者处理原派发。

Windows headless 夹具已验证设计回交和原实施会话收取一次续接。宿主重启后的角色凭据恢复与切换检出目录的续接仍待验收。
