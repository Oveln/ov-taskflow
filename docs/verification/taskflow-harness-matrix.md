# Taskflow 宿主验证

矩阵版本 1，更新于 2026 年 12 月 3 日。

| 宿主 | 已验证 | 待验证 |
| --- | --- | --- |
| 独立服务 | Windows Node 24 上通过打包后的 CLI、HTTP MCP、stdio MCP 和只读看板。协调者从运行中的服务取得已核对的工作区路径和任务范围凭据。 | 受支持的操作系统及运行时全矩阵。 |
| DeepSeek Harness | Windows CLI 0.2.2-rc.5 的 headless 宿主通过临时配置层启动真实设计和实施子会话。设计子会话确认派发并提交设计。原实施子会话确认了反馈前后的两个派发，宿主日志只记录一次匹配的收件事件。丢失回执的重放在真实 daemon 和夹具收件端通过。 | 实施代码修复、审核、验收与完整宿主闭环。宿主重启后的凭据恢复、需要更换检出的角色续接，以及旧看板接入独立服务。 |
| Codex CLI | Windows 上真实会话通过 HTTP MCP 确认派发、提交设计及代码交付；失败检查触发设计重新批准，原实施会话在同一工作区修复并通过检查。两位独立真实审核者及验收会话完成回交，随后在合成仓库完成批准、实际合并、关闭、服务重启与合并重放。 | 宿主重启后的角色续接、压缩恢复、跨平台组合和真实业务仓库验收。验收材料当前为 operator-attested。 |

| 能力 | DeepSeek Harness | Codex CLI |
| --- | --- | --- |
| 启动 | 真实设计与实施子会话已确认派发 | 真实设计、实施、两位审核及验收会话均已启动并确认绑定 |
| 续接与收件 | 原实施会话确认后续派发，宿主收件记录匹配一次 | 原设计会话重新提交并获批准；原实施会话在同一工作区完成反馈修复、提交新 revision 并通过检查 |
| 检查与身份 | 宿主检查原子会话与中继收件，服务核对绑定角色与工作区 | 验收脚本比对 CLI 会话事件、MCP 调用结果及账本角色绑定 |
| 模型选择 | 由宿主选择，模型切换组合待验证 | 由 CLI 或宿主选择，模型切换组合待验证 |
| 同一会话不可续接 | 在能力不足场景保留任务阻塞。原会话丢失或宿主重启的真实回归待补 | 实际会话丢失与重启待验证，服务夹具已验证能力不足时保持阻塞 |

先构建服务，再在已登录 Codex CLI 的环境中运行 `node scripts/verify-codex-harness.mjs`。脚本创建一次性本地 Git 夹具，使用仅对该任务生效的角色凭据。它使用 CLI 参数控制 MCP 工具范围，并保留报告中列出的夹具供复核。可以传入一个本地 JSON 文件路径来保存报告。

2026-12-03 在 Windows 上用构建后的服务脚本再次验证了 Codex 同会话的确认、上下文查询和设计提交。DSH headless 的真实验证通过一次性配置层挂载当前工作树的角色工具，由预留身份的子会话运行合成设计和反馈任务。模型请求只使用合成任务。

同日，Codex 实施夹具记录了原始和续接两次角色确认与上下文读取。两次返回的会话 ID 相同，派发绑定使用同一工作区，续接会话回显了合成反馈标记。[实施反馈回执](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/taskflow-real-codex-implementation-continuation-20261203-083115.json)

早期 Windows 写入尝试停在首次交付前，目标文件没有生成，保留为失败证据。[写入尝试记录](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/c7-harness-workspace-write-20261203-084342-delivery.txt)。后续独立 CLI 进程显式设置 `-C`、`--add-dir`、临时项目 trust 和 Windows sandbox 配置后，实际写入及原会话修复均已通过。配置只通过本次 CLI 参数传入。

2026-12-03 的真实 Codex 合成夹具完成两条闭环。基础夹具通过首次交付、失败检查、同会话修复、两位独立审核、合并、关闭和服务重启：[基础终态回执](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-20261203-155916/codex-optional-closed.json)。必需设计与验收夹具验证反馈使设计批准失效，原设计会话重新提交并获批准后，原实施会话才能续接修复；随后两位独立审核者批准，真实验收会话提交 operator-attested 材料，夹具协调者批准并实际合并、关闭、重启及重放：[修复回执](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-20261203-155916/codex-required-repaired.json)、[审核与验收回执](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-20261203-155916/codex-required-reviews.json)、[终态回执](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-20261203-155916/codex-required-closed-r2.json)。审核和验收已写入账本后发生的合并查找故障通过恢复原记录续跑，未重新派发审核。重启验证针对 Taskflow 服务，不代表 Codex 宿主进程重启后的角色恢复；这些结果也不构成对 B3 产品源码的独立复审。

较深路径的实施夹具先后暴露了 Git 的显式 `GIT_DIR` 长度限制和 Windows PowerShell 读取长路径 ACL 的限制。深路径工作区现在先登记 Git worktree，再进入已验证工作区检出冻结提交。ACL 比较使用 Windows 扩展长度路径。Windows Node 24 和 Node 26 的深路径工作区及 ACL 定向测试通过。使用构建后的服务在新的深路径夹具重跑真实 DSH 反馈，原子会话确认了两次派发且只收到一条匹配的续接消息。

GitHub 和 Forgejo 的真实合成测试验证了平台 Issue、分支、PR、CI、合并和关闭。两次测试的角色会话均使用夹具。有关精确运行号、操作回执及剩余验证，请参阅 [实施与验收记录](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-2026-12-02.md)。
