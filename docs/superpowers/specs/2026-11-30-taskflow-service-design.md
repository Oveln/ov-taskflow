# Taskflow 独立服务：TypeScript、Web、MCP 与角色 Skills

日期：2026-11-30（Asia/Shanghai）。状态：用户已于 2026-11-30 批准，进入实施规划；没有产品实现、安装或迁移声明。

本设计接续并调整 [2026-11-29 跨 Harness 提案](2026-11-29-taskflow-portable-skill-architecture.md)：主要发布物改为独立 TypeScript 程序，Web 与 MCP 是正式入口；角色 Skills 随程序发布。DSH 是可选接入，不再承载唯一业务服务或唯一网页。

## 1. 已确认的决定与本稿建议

用户已确认：

- 一个 TypeScript 跨平台程序统一不同任务管理后端，提供快速查看任务的本地网页。
- 向 agent 提供 MCP 工具，配合协调、设计、实施、审核等角色 Skills，执行一套工作流。
- 从运行目录定位 Git 仓库，读取该仓库 `ov-taskflow` 分支内的配置。local 模式还在此分支保存本地任务文件。
- local 的任务内容和原生状态以该分支为主来源；GitHub / Forgejo 的任务内容、原生 Issue / PR 状态以远端为主来源。程序管理额外的角色协作、交付证据和门禁。
- 延续一个主会话交接需求、反馈与用户决定，减少长上下文中逐项记账；继续原实施会话、独立审核与固定提交证据。

以下是作者提出的工程默认值，批准本文才代表采用：单仓库前台服务、单写者；同源只读 Web；一个 MCP server 的多项工具；首版由 Harness 启动和续接 agent；内置工作流不开放通用 DSL；完整目标包含 local / GitHub / Forgejo，按里程碑逐个交付，未实现的适配器明确拒绝。

## 2. 目标、范围与方案取舍

成功标准：不安装 DSH 也可启动服务、浏览任务、通过 MCP 走完需求到交付；主会话恢复后读取有界状态和待办动作，不需重建全部历史。所有入口使用同一业务规则。

| 方案 | 优势 | 成本与结论 |
| --- | --- | --- |
| 各 Harness 插件各自管理任务 | 宿主集成直接 | 重复业务逻辑、数据和恢复路径；不采用 |
| 分支是所有任务的唯一主来源，向远端复制 | 本地模型统一 | 远端人工修改易形成双主冲突；用户已选择其他方案 |
| 独立服务 + 原生后端主来源 + 共用工作流记录 | 统一接口，同时保留平台原生协作 | 需要适配器和明确同步规则；用户已确认此方向 |

首版不自建模型网关、agent 推理循环、云托管、跨机器分布式调度、通用工作流编辑器。网页先查看，不新增第二个人工审批入口。模型选择、上下文压缩和宿主工具权限仍属于 Harness；Skill 不是可信身份或强制权限边界。

## 3. 总体架构

```mermaid
flowchart TB
  Human[用户] --> Lead[主会话 + 协调 Skill]
  Lead --> MCP[MCP 工具入口]
  Roles[设计 / 实施 / 审核 Skills] --> MCP
  Browser[本地 Web] --> Query[只读查询 API]
  MCP --> App[统一应用服务]
  Query --> App
  CLI[管理 CLI] --> App
  App --> Engine[固定工作流与状态推导]
  App --> Backend[TaskBackend 接口]
  Engine --> Git[(ov-taskflow 分支：配置与工作流记录)]
  Backend --> Local[local 适配器]
  Local --> LocalData[(同一分支：本地 tasks 与 PR)]
  Backend --> GitHub[GitHub 适配器]
  Backend --> Forgejo[Forgejo 适配器]
  GitHub --> Native[(远端 Issues / PR / Checks)]
  Forgejo --> Native
  Engine --> Checks[固定提交检查执行器]
  Lead --> Dispatch[Harness 原生启动 / 续接]
  Dispatch --> Roles
```

依赖方向：Web / MCP / CLI → application → domain / engine → 自己定义的端口；基础设施和适配器实现端口。核心不得 import DSH、Cordis、Typert 或特定 Harness 会话对象。

TaskBackend 解决“任务在哪里”；Harness 接入解决“agent 在哪里运行”，两类适配器分开。后端名为 GitHub 不意味着 agent 在 GitHub Actions 中执行。

## 4. 运行方式与生命周期

目标命令（不是当前 CLI 已实现的声明）：

```text
ov-taskflow init --backend local
ov-taskflow serve [--repo <directory>] [--port <port>]
ov-taskflow mcp --repo <directory>
ov-taskflow status [--repo <directory>]
ov-taskflow doctor [--repo <directory>]
ov-taskflow migrate --dry-run [--repo <directory>]
```

- 源码 TypeScript，发布包包含编译后的 Node.js 程序、Web 静态资源和 Skills，不要求 TS 执行器、DSH 或 Electron。Node / Git 版本在实施计划中按选定官方 SDK 与 CI 固定并写入安装要求。
- `serve` 前台运行，一次绑定一个仓库。解析运行目录或 `--repo` 的 Git top-level 和 common-dir；同一仓库的不同 worktree 连接同一实例。
- 先校验数据分支、配置版本、写者归属、运行锁与所需凭据，再开端口。缺分支返回 `needs_init`；未知格式只读或拒绝，不静默初始化覆盖。
- 默认 loopback，空闲端口或显式端口，输出实际网页地址与 MCP 配置。本机服务发现记录包含 projectId、common-dir 标识、实例 nonce、PID / 启动时间和端口；连接时握手核对实例，不仅检查端口或 PID。
- 重复 `serve` 返回已有实例地址，不启动第二个工作循环。管理命令优先连接已有实例；离线变更命令必须获取同一运行锁。
- stdio MCP 入口是连接已有服务的桥接进程，不在每个 agent 进程中重建调度器。未启动服务则返回 `service_unavailable` 和启动指引；退出桥接或网页不停止服务。
- 首版不自动注册系统服务、后台守护进程或计划任务。服务关闭即停止调度；重启恢复记录、核对未明操作，不把角色失联标成功。
- Windows / macOS / Linux 使用 Node 路径与进程 API；Git / 检查用 executable + argv，不拼 shell。Windows 脚本启动和进程树取消单测与集成验证，不套用 POSIX 信号假设。

## 5. Git 数据分支与配置

权威引用固定 `refs/heads/ov-taskflow`。全新项目创建与业务代码独立的根提交；迁移旧项目保留原账本祖先链，不新建孤儿分支丢历史。

建议布局（分支内文件，不是业务工作区目录）：

```text
config.json
project.json
tasks/<task-id>.json                   # 仅 local：正文、原生状态、任务版本
pull-requests/<task-id>.json           # 仅 local：本地 PR 元信息
workflow/<task-key>/state.json         # 所有模式：工作流聚合与版本
workflow/<task-key>/events/<event-id>.json
workflow/<task-key>/revisions/<revision-id>.json
operations/<operation-id>.json         # 所有模式：副作用意图、请求摘要、回执
```

`project.json` 保存稳定 projectId、仓库级 revision 和写者归属；文件分片可由实现者调整，但必须保持原子事务与单一权威。大产物和完整执行日志放 common-dir 的产物库，分支记录摘要、哈希、大小与存储引用，网页显示本机是否可取；复制分支不等于大产物已复制。

最小配置示例：

```json
{
  "schemaVersion": 1,
  "minimumWriterProtocol": 1,
  "backend": { "type": "local" },
  "repository": { "targetBranch": "main" },
  "workflow": {
    "designRequired": true,
    "reviewers": [
      { "id": "behavior", "focus": "需求、行为与边界" },
      { "id": "quality", "focus": "代码、测试与回归" }
    ],
    "checks": [
      { "id": "test", "source": "local", "argv": ["node", "--test"] }
    ],
    "acceptanceRequired": true,
    "maxActiveTasks": 4,
    "maxRepairRounds": 3,
    "minimumDecisionEvidence": "operator-attested"
  }
}
```

远端 backend 使用严格区分类型的 schema：GitHub 含 type / owner / repository / credentialRef；Forgejo 再含 baseUrl。凭据值、MCP token、绝对 worktree 路径、PID、宿主 preset、模型密钥不入分支。credentialRef 只定位本机凭据；provider / model 映射是可选宿主配置。

读写不得 `git switch ov-taskflow`。用 Git 对象、临时 index、commit-tree 和带 old OID 的 update-ref 发布单一提交；本地任务、工作流事件与操作意图同提交原子可见。本仓库写者共用锁；CAS 冲突重新读并校验语义，不盲覆盖。若该分支在普通 worktree 检出，拒绝变更，避免工作区与引用脱节。old OID 与 ref 事务的官方依据见附录，不能把多引用事务误说成任意并发读者均看到全量快照。

配置变更校验并记录 config revision。设计决定、交付、审核与检查计划冻结相关策略摘要；影响在途任务的要求变化使对应门禁重新待满足。backend 切换只经显式迁移，在途任务或未知操作未处理则拒绝。外部直接编辑数据分支应停服；运行中发现非本服务提交即 `external_metadata_change`，暂停写入并重新验证，不自动执行新配置命令。

## 6. 数据权威与远端同步

| 内容 | local 权威 | GitHub / Forgejo 权威 |
| --- | --- | --- |
| 任务标题、描述、原生 open / closed | 分支中的 tasks | 远端 Issue |
| PR 标题、分支、当前 HEAD、draft / closed / merged | 本地 PR 文件 + 实际 Git 事实 | 远端 PR 与 Git 事实 |
| 协作阶段、角色绑定、设计决定、内部 findings | 分支 workflow | 分支 workflow |
| 固定提交内部审核 / 本地检查 | workflow / 产物库 | workflow / 产物库 |
| 远端 CI / 原生 Review | 不适用 | 远端；只保存版本绑定观察证据 |
| Web / MCP 摘要 | 派生投影 | 远端观察 + workflow 派生投影 |

远端模式不保存可独立修改的第二份完整 task。common-dir 可缓存快照，注明 fetchedAt、来源、远端版本 / ETag（有则用）与错误；删缓存可重建。作为历史证据冻结的任务输入和内容哈希可入 workflow，但不是当前 Issue 的替代权威。

首版启动同步、运行中有界轮询，无需公网 webhook；分页、限流、退避和错误可见。网页显示最后成功同步时间；离线可看旧快照、保存明确 pending 的用户反馈，但不能创建远端对象、提交审批、批准 ready 或执行合并。

依赖远端状态的变更前刷新目标对象。远端更新用字段级 patch，不拿旧快照整对象覆盖；可用条件请求就用，不支持则重读核对受影响字段，冲突返回 `remote_conflict`，不承诺接口不具备的并发保证。

标题微调只更新展示；描述 / 验收 / 检查要求、PR head / base 变化形成新输入版本，作废受影响证据。远端评论先作为待归属 feedback，不因任意一句话自动改验收；协调者经统一 feedback 操作决定采纳并记录原文与来源。

原生状态与工作流合规分别输出：

- Issue 被关闭：承认 closed，停止新派发，显示 `closed_externally`；不自动重开或宣称完成交付。
- PR 被提前合并：承认 merged，显示“已合并，门禁未满足”与缺失项；禁止伪造审核 / 检查补成合规成功。
- PR 未合并而关闭：停止其审核与发布，协调者显式选重新打开或新的交付关联，不重复创建 PR。
- 外部推送新 head：旧版回交失效，新版或待采纳变更显式记录，旧结果仅作历史。
- 原生 Review 不默认替代内部独立审核；配置明确映射身份、版本、结论且适配器可核实才能采信。

### 6.1 发现、纳入与启动是不同动作

同步默认只读取配置目标仓库的任务列表（分页），Web 区分 unmanaged / managed；发现远端 Issue / PR 不创建 Assignment，不改标签，不自动开始设计或实施。后台持续跟进已纳入对象；未纳入列表按分页查询 / 缓存刷新，不默认读取全部评论与 diff。

协调者在用户要求处理某个既有任务时调用 taskflow_task_adopt，传原生 Issue 引用、可选既有 PR 引用、验收与策略。服务校验仓库 / 对象 / 权限及唯一映射，原子登记内部 taskId、来源快照和 managed=true，生成初始动作；这一步本身是纳入授权，不额外强制弹出一轮用户确认。重复 adopt 返回同一任务。不得为它再创建 Issue。既有 PR 需核实目标仓库、base、head 与 Issue 关系，再冻结初始 revision，不能仅凭 Closes 文本相信关联。

新建远端任务由 create 意图确认成功后自动登记 managed；本地新建同一事务登记。关闭 / 已合并对象可纳入只读追踪，默认不重开或派发；重新激活需显式 control 与策略检查。首版跨 fork PR 可浏览，但未经对应发布 / 工作区能力验证不纳入自动执行，返回 capability_missing。

## 7. TaskBackend 契约

内部 taskId 稳定，backendRef 包含后端类型、实例 / 项目身份、原生对象类型与 id；展示编号另存。不能混淆 GitHub Issue #12、PR #12 和 local #12；原生号只取实际回执。

| 能力 | 合同 |
| --- | --- |
| capabilities | 已支持任务、PR、Review / Checks 查询、条件更新、expected-head 合并等能力 |
| task query / mutation | 分页、读取、创建、修改正文、关闭；变更带 operationId 与前置版本 |
| PR query / publication | 关联 / 创建、读取实际 base / head 与合并结果；同任务优先复用已有 PR |
| evidence query | 按精确 SHA、名称与受信来源读取远端检查 / Review |
| merge | 绑定批准的 head / target；返回 pending、confirmed 或 uncertain，队列接收不算合并 |
| reconcile | 按 operation marker、原生 id 或可核实字段查证副作用 |

GitHub 与 Forgejo 分别实现测试，不认为 API 可直接互换。Forgejo 按实例 OpenAPI / 版本检测能力；缺能力 `capability_missing`，不绕门禁。GitHub expected-head 合并有官方 sha 字段依据，其他后端要独立证明。

远端交付只允许非 force 推送任务拥有的工作分支，以捕获 head OID 为源，且目标仓库 / 命名空间已获任务策略授权。推送与建 PR 各自持久记账；核对远端 head 后关联 PR。不推默认分支或覆盖他人分支。缺凭据 / 发布授权返回 needs_publish，不让 agent 自行换远端或不受控发布。

## 8. 模型与状态

核心记录：Task、DesignSnapshot、DecisionRequest、Assignment、DeliveryRevision、Review、Finding、CheckPlan / Attempt、AcceptancePlan / Run、Artifact、Feedback、Operation。来源证据、观测状态、执行状态、业务阶段分开。

```text
任务输入 → 设计（需要时） → 等待设计决定 → 实施 → 提交固定版本
                                                ↓
                 原实施者修复 ← 请求修改 ← 独立审核
                       └──────── 新版本与复核 ────────┘
                                                ↓
                                      必需检查 → ready
                                                ↓
                                   用户实例验收与当前版本批准
                                                ↓
                                      合并核实 → delivered
```

工作流阶段按事实计算：awaiting_design、awaiting_design_decision、implement、review、changes_requested、checks、ready、awaiting_acceptance_material、awaiting_acceptance、merge_pending、delivered。暂停、终止、冲突、能力不足、失联为独立阻塞原因，不靠手改 status 代替事实；与 native open / closed 分开显示。

设计未确认不创建实施动作。设计 / 实例验收 / 合并决定绑定 requestId、内容摘要、当前 revision / head、目标分支与策略。子会话结束、自然语言“完成”、原生 closed / merged 不产生批准。

实施 submit 从绑定工作区核实真实分支、干净 HEAD 与 base，校验需求 / feedback / 设计版本，创建 revision、冻结审核名单 / 检查计划，保护 base/head 的真实 Git refs。不要求 agent 抄 SHA；仅说明“工作完成”不形成交付。

findings 跨版本保留原审核线，接纳修复形成 repairIntent。submit(fixes) 时新版与声明项的 fixed 状态同事务落账；原线在新版逐项 verified / dismissed，APPROVE 不隐式消除未复核项。逻辑原审核线可由新实际审核会话承担，实施者不得代替。旧版回交不能成为当前证据。

ready 只代表当前审核和必需检查满足，不代表用户验收或已经合并。合并前再校验远端新鲜状态、版本批准与保护规则。local 首版只做已绑定目标 worktree 的 no-ff 合并，要求目标分支干净且执行期间独占，不切换用户当前分支。目标已在用户工作区检出时，只有版本绑定的合并批准明确包含该目标绑定，服务才可在原位置执行 merge；否则 needs_target_worktree。不擅自 stash、清理或删除用户内容。

远端可绑定 expected head 才支持自动合并，否则 needs_manual_merge 并观测结果。只有平台确认精确交付合并，或 local 目标实际包含交付 head，才记录合并事实。远端 squash / rebase 按平台关联 head / merge 结果核实，不要求旧 head 是目标祖先。合并成功但 Issue 关闭失败单列 needs_issue_close，不重复合并。

### 8.1 目标分支与工作区合同

项目初始化固定 repository.targetBranch：远端可读取平台默认分支作为建议并写入经操作者确认的配置；local 可用 init 时的有效当前分支或 --target 指定分支，detached / 未初始化仓库不能猜。后续 serve 从哪个 worktree 启动不改变目标。任务可在项目允许的目标分支内显式覆盖；首次纳入时冻结目标及实际 baseOid，远端先刷新目标 ref。目标 / base 的后续漂移被观测为输入变化，交付重新核验；不让旧批准静默适用于另一个目标。

工作区由服务的 WorkspaceManager 准备，Harness 只把返回 cwd 传给角色。服务在允许阶段的 assignment prepare 中先持久化 worktree-create 意图，再创建或核对：设计从 base 的 detached 工作区开始；实施使用任务拥有的持久分支和工作区；每轮审核与验收验证使用固定 head 的干净 detached 工作区。所有工作区属于同一 common-dir，默认置于项目的 .taskflow/worktrees 并加入本机 Git exclude；本机路径与进程状态不写可移植配置。文件键用内部安全 ID，不直接拼入远端输入路径。

Task / Assignment 保存逻辑 workspaceId 与代码 refs，本机注册表映射实际路径；恢复时验证 Git common-dir、分支 / head、占用和未提交内容。既有工作区只能由协调者显式 attach 并经同等核验，不因 caller 传 cwd 就采信；原实施区缺失时阻塞，不新建空区冒充原区。创建响应丢失时按 workspaceId / Git worktree 列表对账；只清理确认属于服务的工作区，不 git clean 用户目录。

合并目标与角色工作区分开：优先准备服务管理的目标 worktree；若目标分支已在用户工作区检出，则记录候选绑定并要求本次 merge 决定明确许可在那里合并，或由操作者安全释放分支后再准备。目标变脏或移动后拒绝旧决定。远端 sha 条件只保证 head，不承诺未提供的 target-tip CAS；若项目额外要求锁定目标提交而平台不能原子保证，则禁止自动合并。

### 8.2 验收材料与运行实例

AcceptancePlan 在任务纳入时冻结，ready 后不能为方便自动降级。应用任务默认需要绑定交付版本的可运行演示；CLI / 库 / 文档任务在计划中明确等价的可复现实例、命令输出或产物材料，不能用“不好起实例”临时跳过。计划描述类型、交付证据、演示命令 / 环境约束与验收清单；计划变更重新请求用户决定。

服务准备 head 固定的验收工作区和材料动作。协调者通过 Harness 的实际进程工具构建 / 启动演示并保活，不能拿实施工作区里未知改动的旧实例交付。随后调用 taskflow_acceptance_submit，提交 planId / revision、工作区绑定、产物或构建摘要、实际地址或可复现命令、host jobRef、当前状态与来源证据。服务核对工作区 head / 产物摘要 / 计划完整性；无法核实进程归属的部分标 operator-attested，不伪称 host-verified。实施完成说明本身不够。

材料不足停在 awaiting_acceptance_material；有效材料后才创建包含材料摘要、验收清单和当前 head 的用户请求。原计划要求演示时，只有批准文字但无演示记录不能满足门禁。新提交、材料变化、实例停止或状态过期使相应请求失效，需重新准备 / 核验。

启动、版本核实、保活和停止责任属于协调者 / Harness；服务记录 AcceptanceRun，不把本机页面服务等同项目演示进程，也不替宿主终止未知进程。用户给结论前保持演示可访问，失败 / 失联显示阻塞；结论后协调者按实际 jobRef 清理并回交状态。首版不因 agent 退出而假定演示仍健康，发出决定请求与执行合并前均重验材料有效性。

## 9. 自动推进与 Harness 边界

服务收到结构化事实后，自动重算阶段、生成缺失 action、准备任务书、运行已授权本地检查及同步任务。主会话不再逐项 publish / set status / 自编审核清单。

首版由 Harness 原生启动 / 续接 agent：服务提供完整 assignment packet，协调 Skill 引导主会话调用已有工具，将真实回执绑定 assignment。MCP 不会凭空提供宿主子代理 API；通知不等于宿主一定会执行。

assignment 至少区分 prepared、dispatch-uncertain、accepted、running、submitted / failed / cancelled。accepted 仅为调用或收件已核实，submitted 才是业务校验后的回交。无证据的回执只能 operator-attested，不伪称 host-verified。

原实施者绑定含 harness / installation / session 命名空间的 sessionRef。反馈生成确定性续接包，指向原会话；不支持 resume 则 continuation_unavailable。换宿主 / 实施者需显式 handoff，核对旧运行停止并保存新旧绑定；未实现则阻塞。逻辑审核线固定，实际审核会话可随 revision 更换。

无桥接时可以自动记账和显示待派发动作，但主会话退出后不能自动启动下一位 agent，status 明示 waitingFor=harness_dispatch。后续 DSH 桥接 / 独立 executor 消费同一 action 协议，不另建状态机；start / resume / inspect / 回执实测后才启用后台派发。

## 10. MCP、查询与管理接口

一个 MCP server 暴露多项工具，不为每角色或后端启动一套服务。参数使用有类型 schema，正文是普通字段，不要求二次转义 JSON。命令 schema 由应用服务统一维护，所有入口同路由。

| 工具 | 角色 | 核心语义 |
| --- | --- | --- |
| taskflow_status | 已授权角色 | 有界摘要、freshness、needsDecision、blockers、nextActions |
| taskflow_task_create | 协调 | 幂等新建并纳入，冻结目标 / 策略 / 验收计划 |
| taskflow_task_adopt | 协调 | 显式纳入既有原生任务与可选 PR，不重新创建远端对象 |
| taskflow_task_update | 协调 | 修改内容 / 验收，expectedVersion；不接收任意 status |
| taskflow_feedback | 协调 | 原文、来源、目标角色与原会话续接动作 |
| taskflow_assignment | 协调 / 绑定角色 | prepare、ack、start、fail、cancel；逐动作校验权限与回执 |
| taskflow_context | 绑定角色 | 完整任务书和精确版本 |
| taskflow_design_submit | 设计 | 冻结设计，生成决定请求 |
| taskflow_delivery_submit | 实施 | 核实工作区、修复声明、固定版本发布 |
| taskflow_review_submit | 审核 | 版本绑定 verdict、findings、resolutions |
| taskflow_acceptance_submit | 协调 / 绑定执行端 | 提交版本绑定的验收材料、实例与来源，不代替用户决定 |
| taskflow_decision_record | 协调 | 用户对具体请求的决定及证据等级 |
| taskflow_check | 协调 / 检查执行器 | 执行冻结 check plan 或查 attempt，不接受自报通过 |
| taskflow_advance | 协调 | 幂等对账与已授权确定性动作，返回等待原因 |
| taskflow_control | 协调 | 暂停 / 恢复 / 请求关闭，记录原因；关闭不等于 delivered |

按角色 scope 限制工具，即使客户端不能动态隐藏也在 execute 校验。历史 / diff / 日志分页，返回 cursor / omittedCount；完整任务书仅按 assignment 获取。统一 envelope 含 schemaVersion、requestId、projectId、taskId、taskVersion、configRevision、nativeState、workflowPhase、freshness、waitingFor、blockers、needsDecision、nextActions。

错误码包括 stale_version、remote_conflict、operation_uncertain、capability_missing、service_unavailable、needs_init、authorization_required。所有变更带稳定 requestId 与输入摘要，同 id 不同内容拒绝。status / context 不认领动作、不创建检查、不修改远端。

主传输采用 loopback Streamable HTTP；stdio bridge 兼容 command / args 客户端。使用官方 TypeScript SDK，实施时固定协议版本与客户端兼容矩阵。2026-07-28 规范已调整旧 GET 流与协议会话语义，不搬用旧教程假设；网页刷新通道与 MCP 传输独立，不靠通知保证业务正确。协议依据见附录。

## 11. 身份、权限与用户决定

操作者初始化本机控制通道，凭据只存本机受限配置。协调者准备 assignment；服务签发限定 project / task / role / revision / assignment 的 capability，子角色仅拿该范围凭据，经独立 MCP 连接或 assignment capability 回交。服务核对绑定，不信 caller 自填 role / reviewerId / sessionId。原 token 不进 Git、任务正文、普通日志或通用网页数据。

独立会话需 Harness 提供可核实来源；共享全权 MCP 凭据的多角色只能达到流程约定，不能宣称身份隔离。来源等级 host-verified、assignment-scoped、operator-attested；同 OS 用户共享可写文件系统不是对抗性隔离。策略要求更强而客户端无法提供则 capability_missing。

用户设计 / 验收 / 合并决定默认由主会话记录原文与消息引用，标 operator-attested；原生桥接核实来源才能 host-verified。服务核对请求内容 / 版本 / 决定类型，不只收 approved=true；不因浏览网页或“完成”自动批准。首版网页没有 approve 入口。

loopback HTTP 校验 Host、Origin、认证与资源 scope；网页转义外部内容，不执行 Issue / Skill / 日志的 HTML。浏览会话只有查询权限，不下发协调者或远端写 token。远端密钥经 credentialRef 读取，重定向不泄露给其他 host。MCP token 与平台 token 分离。

## 12. 持久副作用、并发与恢复

统一顺序：校验快照 → 短锁存意图 → 解锁执行 → 核实回执 → 短锁写结果 → 重算动作。网络、模型与检查不持 Git 写锁。

Operation 保存稳定 id、输入摘要、任务 / 设计 / feedback / revision / head / config 版本、目标、执行实例、尝试和回执。至少 planned / in_flight / confirmed / failed / uncertain；租约过期、超时、MCP 重连不证明副作用没发生。

- 建远端 Issue / PR：先存意图，再写稳定 marker 并调用 API；实际 id 取回执。响应丢失按 marker 查证，未找到不等于未创建，保持 uncertain，不换 key 重建。
- 派发：prepare 不是已派发；中断后查目录 / 收件证据，无证据停止，不自动换会话。
- 推送 / 合并：先读精确远端 ref / PR 结果；队列 accepted 是 pending，实际 merged 才确认。
- 同版本同名检查至多一个活动 attempt，重跑立即撤旧绿灯；准备失败、失败、取消、超时、进程失联均不 pass。
- 本地检查在固定 head 的干净临时 worktree 执行冻结 argv，记录进程实例、退出码和输出。重启先证明原进程树已终止再显式重试，PID 重用不作证据。
- 新反馈、暂停、关闭、新 revision 后，启动与写回都再验快照；旧完成仅作历史。

每 common-dir 单写者 / 单调度循环。首版无跨 clone 分布式租约：分支记录不透明 ownerInstanceId，本机身份不从 Git 克隆；其他 clone 默认只读，原实例停止后显式移交。异机停止只能操作者声明，不宣称自动证明或支持双活。移交必须先冻结旧写者，取得其停机后最后权威 tip 与交接清单，接收方通过显式 fetch / bundle / 同等传输承接并核对该完整提交链、全部 Operations（含未明项）、refs 与必要产物，再以 old OID 校验提交 owner 变更，才可启用写入。仅有远端较旧 tip 或一句“旧实例已停”不够；不能取得最终账本则保持只读，进入显式恢复对账，不把旧快照无记录当未执行。元数据分支仅显式同步，不后台 force push，不自动合并分叉的工作流历史。

残锁经握手、PID + 启动时间和本机归属核实后清理，不因超时夺锁。损坏文件不静默清空。保证目标是幂等、可查证恢复、未知结果停住，不承诺任意远端 exactly-once。

## 13. 本地 Web 首版

页面结构是作者建议；视觉样式由实现者决定，保持轻量：

```text
Taskflow · 项目名      local / GitHub / Forgejo      服务 / 同步状态
[搜索] [阶段] [阻塞原因]                           最后同步时间

任务                 原生状态        工作流阶段      等待谁
#12 登录重试         open            review          审核 quality
#13 错误页           open            ready           用户验收
#14 配置迁移         closed          未合规交付       远端提前关闭

任务详情：概览 | 设计与决定 | 版本 / diff | 审核问题 | 检查 | 时间线
始终可见：当前 head、阻塞项、下一步、来源 / 证据等级、远端链接
```

列表分页，刷新保留筛选和选中项；增量查询或自有事件流断线可重连。区分当前 / 历史版、原生状态 / 合规、完成报告 / 验收、缓存 / 新鲜数据。产物不可取显示原因；日志 / diff 有界。查看不写 Git、不触发 agent / 远端变更。

## 14. Skills、宿主与单主会话

随包提供 taskflow-coordinator、taskflow-design、taskflow-implement、taskflow-review 独立 Skill 目录，标准元数据与相对 references。各含短入口、该角色工具、回交格式、恢复与失败处理；参考从同一 schema 生成。

- 协调：理解需求，记录 create / feedback / decision，消费程序任务书，经宿主派发 / 续接，展示门禁和交付；不再抄状态 / SHA / 操作号。
- 设计：读取 assignment、提交冻结设计，修改回原设计会话。
- 实施：只在绑定工作区实施，提交真实交付与修复声明；需求变化交协调者，不自行改验收。
- 审核：只审指定版，提交有证据 findings、原线复核；不拿自报测试替代检查。

渐进加载，不把全后端手册 / 历史注入每个上下文。Skill 格式 / MCP 兼容不等于子代理、恢复和身份可用；按能力提供配置并实测。DSH 后续薄层仅保留原生身份 / 会话桥接与入口链接，存储、网页和状态均委托服务。

## 15. 模块与技术边界

单仓库、单主要发布包，先分模块，不拆微服务：

```text
src/domain/                 src/application/
src/engine/                 src/ports/
src/backends/local/         src/backends/github/
src/backends/forgejo/        src/infrastructure/git/
src/infrastructure/checks/  src/server/
src/mcp/                    src/cli/
web/                        skills/
adapters/dsh/
```

复用现有固定提交、findings、check attempt、锁 / CAS、未知回执规则；重建可移植类型和应用边界，不能把 [runtime.js](../../../lib/runtime.js) 改后缀视作完成。框架、打包器、测试库、文件分片与轮询间隔留实施者基于官方支持版本选择；必须满足无 DSH 安装、跨平台 argv、协议兼容和包资源独立。

## 16. 旧插件与账本迁移

本轮仅设计，不迁移、不切换安装、不改 profile 或启动服务。实际迁移必须 dry-run、备份与校验：

1. 显式停止旧写者，核对旧角色与未知派发；保留未知项，不当成可重试。
2. 建备份 refs / 清单，保存 taskflow-ledger 全部提交、revision refs、产物 / 哈希、操作号、原文、审核线、宿主快照。
3. 新分支迁移提交以前 tip 为 parent，拆分新结构，保留任务号 / PR / revision / SHA；DSH bindings 保留命名空间和证据，不伪称其他宿主可续接。
4. 同一受控 ref 事务发布 ov-taskflow 与旧入口保护提交。旧 taskflow-ledger 仅留旧代码会拒绝的 ledger version 3（现代码只认 1 / 2）；完整旧数据在备份 ref / parent 链可达。不维护双写账本。
5. 回执存新旧 OID / 清单；中断可查阶段，不重复转换。新配置 minimumWriterProtocol 阻止不支持写者。
6. 校验 id / SHA / revisions / operations / artifacts / refs / 历史可达性后启用新写者。旧入口只读提示或薄兼容；回滚先核对新模式远端副作用，不能 reset ref 就宣称平台操作已撤销。

现有 [client.js](../../../client.js)、[usage.md](../../usage.md)、[client.test.mjs](../../../tests/client.test.mjs) 未提交工作不在本轮改动范围，后续实施先保留。失效的三后端 / local 无检查文档随实现纠正，不作为当前事实。

## 17. 里程碑与验收

本文批准后写实施计划；下列为交付顺序，不是完成声明：

1. TS 核心、schema、local 存储与显式迁移；无 DSH 的固定版本 / 审核 / 检查回归。
2. 服务、Web、MCP / stdio bridge 和四角色 Skills；多客户端唯一写者，local 从建任务到核实合并的真实闭环。
3. GitHub：原生任务 / PR 主来源、发布、CI 观察、冲突、绑定版本合并、未知结果恢复。
4. Forgejo：独立契约实现与指定实例 OpenAPI 集成，不用 GitHub 测试冒充。
5. 薄 DSH 与另一选定 Harness 实测：恢复、原实施者、scope、证据与能力不足。

逐步发布 capabilities；local 可用不等于远端可用，MCP 契约通过不等于所有 Harness 验证。

关键验证：

- Windows / macOS / Linux；空格 / 中文、大小写、SHA-1 / SHA-256、多 worktree，无开发者目录硬编码。
- 启动不切换业务分支；并发 create / feedback / submit 原子可见，损坏 / 未知格式拒写。
- Web / MCP HTTP / stdio / CLI 同一投影；断线与重复请求不重复建对象 / agent / 检查。
- 缺设计决定、错版批准、旧审核 / 检查、跨角色回交不能放行；共享全权凭据的来源降级可见。
- 新需求 / feedback / head 撤销旧 ready；修复发布和原线逐项复核完整。
- 发现远端任务不自动派发，显式 adopt 唯一且不重建对象；目标 / base / 工作区创建、原区恢复、用户目标区授权均形成可测合同。
- 演示或产物缺失 / 过期、工作区错 head、旧实例和只回批准文字不能绕过验收计划。
- 旧写者存在未同步 uncertain 操作时，新 clone 没有最终 tip 就不能接管写入，移交后保留同一操作恢复。
- 远端编辑 / 关闭 / 合并 / 离线 / 限流 / 分页 / 冲突表现明确，缓存不成第二权威。
- 外部操作已发生但未存回执时终止进程，重启查证或 uncertain，不盲重发。
- 服务停止或 Harness 退出不假装继续派发，waitingFor 可见。
- 发布包复制到独立目录，仅规定 Node / Git 可运行，不解析 DSH peer 依赖。
- 迁移历史 / 产物完整、旧 writer 实际拒写；远端副作用不被虚假回滚。

## 18. 审阅与批准范围

已完成独立可实施性审阅与恢复 / 一致性审阅。首轮分别提出三个合同缺口（已有远端任务的显式纳入、目标 / base / 工作区责任、验收材料）和一个恢复缺口（跨 clone 必须承接最后权威账本）；已补入第 6.1、8.1、8.2、12 节并经原审阅者逐项复核关闭，可实施性复核结论为 nothing important left。该结论仅是设计审阅，不是产品运行或测试通过。

用户已批准全文，包括首版不直接启动 agent、网页只读、单写者 / 跨 clone 显式移交、远端按里程碑交付、决定来源默认 operator-attested，以及新增的纳入 / 工作区 / 验收合同。进入[实施总计划](../plans/2026-11-30-taskflow-service-implementation.md)；本文批准不等于实施、迁移或安装已完成。

## 附录：核对依据

现有代码：[GitStore](../../../lib/store.js)、[状态与交付](../../../lib/taskflow.js)、[DSH 运行时](../../../lib/runtime.js)、[固定提交检查](../../../lib/checks.js)、[当前 CLI](../../../scripts/taskflow.mjs)。

2026-11-30 查阅官方资料，仅用于协议边界，不代表产品或客户端已运行验证：

- [MCP Streamable HTTP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.md)：独立进程、多客户端、loopback / Origin / 认证；该版移除旧 GET 流和协议级 sessions。
- [MCP stdio 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio.md)：客户端子进程、标准流与生命周期。
- [官方 TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)：实现时锁定版本，验证兼容客户端，不沿用 v1 包名假设。
- [Git update-ref](https://git-scm.com/docs/git-update-ref)：old OID 校验与 ref 事务，并发读者不具跨 ref 快照保证。
- [GitHub Pull Requests REST](https://docs.github.com/en/rest/pulls/pulls)：sha 前置条件、合并结果、异步与队列区别。
- [Forgejo API usage](https://forgejo.org/docs/latest/user/api/usage/)：实例 Swagger / OpenAPI、版本与分页。
- [Agent Skills specification](https://agentskills.io/specification.md)：目录、元数据与渐进加载，不提供原生会话身份证明。
