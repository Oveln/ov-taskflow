# Taskflow 架构与验收状态

更新日期为 2026 年 12 月 3 日。本文描述独立服务的集成实现与历史验证。B3 fix round 2 基线为 `3ab8cfb`；B4–C7 后续实现和安装、派发改动已纳入 `0.0.1-beta.1` 发布分支。产品总验收尚未完成，最终发布检查以 [beta 验证记录](release-0.0.1-beta.1.md) 为准。

下文保留实现阶段的验证过程与局限。`.superpowers` 回执、绝对路径和测试仓库地址属于维护者本地证据索引，不随发布包或源码仓库上传；它们不是读者可以直接重现的在线证据。公开的检查入口为仓库测试脚本及 GitHub Actions。

## 项目目的与领域模型

Taskflow 将多角色开发任务中的设计、实施、独立审核、检查、用户验收、合并和恢复组织成可追溯的工作流。Git 数据分支保存任务协调事实和证据，具体宿主负责真正启动、续接和接收 Agent。

核心对象包括 Project、Task、WorkflowState、Assignment、DeliveryRevision、Review、Finding、CheckPlan、CheckAttempt、AcceptancePlan、AcceptanceRun、DecisionRequest 和 Operation。VersionStamp 将证据绑定到需求、反馈、配置、设计、交付 head、目标分支和 base。Operation 区分 planned、in_flight、confirmed、failed 和 uncertain。

本地 Task 由账本管理。远端 Issue 和 PR 的当前事实必须以平台为权威。RemoteCache 只保存可重建的本机观察；远端写入前刷新原生对象并经 OperationJournal 保存意图、结果和恢复证据。远端标题和正文 PATCH 目前只有 `refresh-only` 保护，不具备原子条件写保证。

## 当前系统结构

实线表示已接通的执行或查询路径。远端平台适配已分别通过真实测试仓库只读探测。

```mermaid
flowchart TB
  user[用户与协调 Agent]
  host[Harness 的实际启动与续接]
  dsh[DSH Taskflow 薄适配]
  cli[CLI 与 AppClient]
  mcp[MCP HTTP 与 stdio]
  browser[只读 Web]
  http[Loopback HTTP 与身份校验]
  app[Application]
  assignments[Assignment 与反馈续接]
  domain[纯工作流与版本门禁]
  journal[持久 OperationJournal]
  workspace[真实角色 Git 工作树]
  checks[固定提交的本地进程检查]
  acceptance[验收材料与实际制品校验]
  merge[精确目标审批与合并保护]
  remote[远端发布、Issue 更新、PR 合并与关闭]
  git[GitProjectStore 与 CAS]
  ledger[(ov-taskflow 元数据分支)]
  evidence[(受保护代码引用与本机制品)]
  credentials[(本机受限凭据与运行记录)]
  sync[RemoteSynchronizer]
  cache[(可重建远端观察缓存)]
  gh[GitHub 读取适配]
  forgejo[Forgejo 独立读取适配]
  native[GitHub 与 Forgejo 写入适配]
  platforms[原生 Issue 与 PR 平台]

  user --> cli
  user --> mcp
  user --> browser
  user --> dsh
  dsh -->|公开 AppClient| http
  dsh --> host
  cli --> http
  mcp --> http
  browser -->|一次性 ticket 与只读 cookie| http
  http --> app
  http --> credentials
  app --> assignments
  app --> domain
  app --> acceptance
  app --> journal
  assignments -->|准备派发包| host
  host -->|实际会话确认与角色提交| http
  assignments --> workspace
  journal --> checks
  journal --> merge
  journal --> remote
  checks --> workspace
  acceptance --> evidence
  merge --> workspace
  app --> git
  journal --> git
  git --> ledger
  git --> evidence
  app -->|发现与读取状态| sync
  app -->|显式纳入与回执| git
  sync --> cache
  sync --> gh
  sync --> forgejo
  gh --> platforms
  forgejo --> platforms
  remote --> native
  native --> platforms
```

## 数据与控制流

1. 命令使用稳定 requestId 和 expectedVersion。身份来自已验证凭据。Application 将业务变化、动作意图和请求回执一起交给 Git 存储提交。
2. Git 存储写入对象，通过引用事务发布元数据和受保护代码引用。读取使用有界 cat-file 批处理，并校验每个对象的长度和边界。
3. 派发准备创建持久 assignment 和工作区绑定。宿主实际启动或续接角色之后再确认。DSH 已用真实 headless 会话完成设计回交、实施初始确认、同会话续接和反馈持久化；Codex CLI 的构建后 harness 脚本也重验了确认、查询和设计回交。完整第二 Harness 与重启后真实角色续接仍待验收。
4. 交付从实际干净的实施工作树冻结 Git head。审核、检查、验收和合并决定均绑定当前版本。历史证据保留在账本。
5. 检查操作先持久化 pending，再启动固定 head 的自有进程。取消、超时、后代进程和目录归属都影响结果能否被确认。未知进程结果阻塞新效果。
6. 本地合并先记录精确候选提交和用户批准的目标身份，在引用事务准备阶段检查目标 ref、旧 base 和候选提交。恢复通过观察既有候选提交确认结果。
7. 服务启动和恢复使用 common-dir 身份及实例 nonce。运行记录完整发布。显式恢复仅清理已证实退出进程的运行记录，并保留持久操作。
8. Coordinator 可发现并显式纳入 GitHub 或 Forgejo Issue，也可通过同一 Taskflow 流程创建 Issue、发布任务分支和 PR、采集可信 CI 检出证明、审批合并并关闭 Issue。远端动作先持久化操作意图，变更前刷新远端状态，写入后以原生对象或 Git 证据确认；Issue/PR 的条件写并非原子保证。

## 已有优点与剩余风险

| 方面 | 当前证据与影响 |
| --- | --- |
| 业务与外部效果分离 | 领域规则与持久动作引擎可分别测试，响应丢失后可使用原操作对账 |
| Git 版本绑定 | 用户决定、交付引用、检查和验收以明确版本关联，可识别旧绿和过期证据 |
| 角色身份 | 每个 assignment 有独立作用域，重启、撤销和重放均有测试覆盖 |
| 运行恢复 | 实际子进程崩溃、并发恢复、重复服务启动和端口占用已有 Windows 测试 |
| 远端模型 | 新增原生 ID 与显示编号分离，PR 保留 fork 来源与目标的完整仓库身份 |
| 远端闭环 | 在专用 GitHub 与 Forgejo 测试仓库实际验证 Issue 创建/更新、任务分支与 PR 发布、可信 CI 证明、Taskflow 合并及 Issue 关闭；C5 显式目标只读观察入口已加入未提交集成 WIP，并在 Node 24/26 上再次核对两个真实测试仓库的 Issue #3 / PR #4。条件写、生产部署和签名仍未覆盖 |
| 写入并发保证 | Issue 字段更新和相关远端刷新是 `refresh-only`；平台在最后一次读取后并发变化时仍有竞态，不能描述为原子 CAS |
| CI 信任 | 真实 fixture 的检出证明通过独立验证作业日志后用本机临时 Ed25519 密钥签名；生产签名服务尚未部署，merge-group 发现也未实现 |
| Harness 与深路径 | DSH 真实 headless 设计及实施反馈已验证。Codex CLI 已在本地合成仓库完成设计重新批准、原实施会话修复、两位独立审核、验收材料与批准、实际合并、关闭、服务重启和合并重放。验收材料为 operator-attested；宿主重启后的角色恢复及跨工作区续接仍待完成 |
| 平台矩阵 | Windows Node 24.23 和 26.14 的 C7 集成源码均有全量回归回执，39 套件、296 项，295 通过、1 项因 Windows 文件系统大小写特性跳过，源码摘要前后相同；两版类型检查、构建、独立安装包及各 7 项浏览器测试通过。当前基线前移到 B3 commit 后，Node 24 的检查/操作/进程定向测试 71 项、类型检查和构建再次通过。Git 2.31.0 已通过候选版定向回归。Linux/macOS 验收仍待完成 |
| 移交 | C7 v2 已纳入服务工作树。候选安装包实测了真实克隆在缺少最终交付提交、缺少本地验收制品及制品内容被改写时拒绝接管；补齐引用和原始字节后接收方可写。定向回归同时验证未决操作保留、元数据历史及账本文件可达性 |
| 进程恢复 | Windows Job-object 监督和检查执行已验证；真实服务崩溃后的孤儿进程接管/终止仍未端到端证明 |
| B3 收尾 | N1–N3 修复已作为 `3ab8cfb` 纳入 `taskflow-service` 基线；集成源码在 Node 24 上重新通过 checks 22/22、operations 37/37、processes 12/12，以及类型检查、构建和 `git diff --check`。尚无另一位 reviewer 的独立复审 |
| 历史与交付 | 主工作区及服务工作树仍有未提交修改和审阅证据。最终整合、包切换和发布验收未完成；不要清理这些工作区内容 |

## 实施优先级

### 必须修复与完成

- 对 B3 `3ab8cfb` 与后续 B4–C6 变化做独立 reviewer 复核；beta 发布不等于该复核已经完成。
- 每当整合源码发生变化，重跑 Windows Node 24 与 Node 26 验收，包含类型检查、构建、完整服务测试、打包和浏览器回归，并保存一致源码摘要与终态回执。
- 在 Linux/macOS、Git 2.31 和实际第二 Harness 上执行声明的支持矩阵；补齐真实服务崩溃后进程树回收和服务重启后的角色续接。
- 将生产签名服务纳入 CI 证明链，并明确远端 `refresh-only` 写入竞态的产品接受标准或后续条件写方案。
- 主工作区已有其他 WIP 保持独立；正式稳定版仍需安装切换和升级兼容验收。beta 只整合发布分支内的服务与适配代码。

### 近期建议

- 用实测完善 MCP 与只读 Web 的运维提示，清晰显示远端新鲜度、操作状态和当前服务能力，保留独立审批与用户决定。
- 为 GitHub/Forgejo 版本及实例差异维护契约矩阵，尤其是条件写、CI attempt/job head 和合并提交观察的限制。
- 为缓存批量写入和账本持续增长建立实测性能基线，优先消除 Windows 上重复启动 Git 和 ACL 查询的成本。
- 将验收材料有效期和远端轮询策略纳入明确的版本化配置，并补充时间前移、回退和过期场景。

### 长期演进

- 在已有合并和 CI 证据链稳定后，增加可选部署证明。部署动作需要独立环境、权限、审批和回滚模型。
- 按平台逐项扩展保护分支、合并队列和条件写能力，并以协议及实例测试证明每个保证。
- 根据真实账本规模决定事件归档、增量索引或持久化结构调整，保留可移交与重建能力。

## CI/CD 接入方向

项目自身 CI 已有三操作系统与 Node 24/26 工作流定义，但最终完整矩阵仍待验证。Taskflow 管理的远端任务现可采集 CI 观察，并要求可信签名将准确 checkout OID、source/target、仓库、PR、job 和 attempt 绑定到同一观察。当前生产签名方尚未集成；缺失、运行中、来源不符、测试提交不明或平台信息过期时，门禁保持关闭。

CD 作为后续可选阶段接入。部署结果应产生环境、制品摘要、部署版本、观察时间和来源证明。现有版本的 native merged 观察不能单独证明交付合规，也不能单独证明部署完成。

## B3 第二轮修复与复审状态

- N1–N3 的实现已有最终 focused 回执（checks 21/21、operations 37/37、processes 12/12），类型检查、构建通过；Windows Node 24.23 的 combined-worktree service 全量为 38 套件、293 项，292 通过、1 项跳过。
- N1 阻止未知检查历史通过新 planId 清除；N2 在任何计划变更前拒绝活动/未知检查，使原运行能正常记录实际结果；N3 将 Windows 可执行文件绑定到交付 checkout，并有 checkout helper 与 job/PATH decoy 测试。
- N1–N3 已在独立 checkout 上隔离并提交为 `3ab8cfb`。Windows Node 24.23 和 26.14 的隔离定向测试均通过，分别覆盖 checks 21 项、operations 36 项、processes 12 项，两个运行时的类型检查和构建均通过。
- 2026 年 12 月 3 日，`taskflow-service` 基线前移到 `3ab8cfb`，保留 B4–C6 和 C7 的所有工作区文件内容。集成源码在 Windows Node 24.23 上通过 checks 22/22、operations 37/37、processes 12/12，类型检查、构建和差异格式检查通过。最新全量回归、安装包与浏览器回执见进度记录。
- 当前会话对隔离差异做过 scoped review，没有发现其他阻塞项；这是同一会话内的复核，不是第二位 reviewer 的独立审查。

## 2026-12-03 Codex 闭环与合并修复

真实 Codex 的基础夹具和必需设计/验收夹具均已达到 `delivered-after-restart`。后者验证反馈撤销原设计批准、原设计会话重新批准后才允许原实施会话在同一工作区修复，随后由两个独立审核会话和一个验收会话回交。验收输出由夹具协调者执行并保存，证据级别保留为 `operator-attested`；服务重启与合并重放不能替代 Codex 宿主重启后的身份恢复测试。精确回执见 [宿主矩阵](taskflow-harness-matrix.md)。

闭环暴露并修复了独立 Git 元数据目录的合并目标查找问题：`git worktree list` 的主条目可能指向元数据目录。服务在确认当前仓库为主工作区后，将这个条目解析到实际工作区，并再次核对 common-dir 和目标分支；批准、清洁状态和引用事务检查继续执行。新增测试覆盖此布局下的查找、缺失分支拒绝和实际合并。Windows Node 26 合并测试 6/6；Node 24 完整本地生命周期 1/1 和合并测试 6/6。

`continuation-20261203-155916` 中原有 Node 24/26 全量运行跨越了此次源码修改，即使测试最终成功，也不能标作固定源码验收。修复后的类型检查、构建、显式目标守卫及安装包检查单独保存 `postfix-v*.status.json`，其中记录源码前后摘要。仍需最终冻结源码的全矩阵验收。

## 2026-12-03 协调者信任与派发凭据

产品采用“信任协调者，由 Skill 约束其行为”的模式。协调者可自主拆分、排序和调度已授权工作，也可领取并向 subagent 发放服务生成的受限 Token。服务校验角色、任务、assignment 与版本；不宣称能阻止持有角色 Token 的协调者冒用。用户批准保留原始授权文字与可用来源引用，默认 operator-attested；不能自动提升为 host-verified。

统一 Skill 与四个角色 Skill 已明确：协调者使用自己的连接，subagent 自行确认接单并提交成果；每条审核线真实独立运行；不得代交审核、复制审核结论、虚构用户批准或会话 ID。详见打包随附的 `service/skills/taskflow-coordinator/references/delegation.md`。

新会话派发链：`prepare(sessionRef:null)` 先生成 Token 与工作区 → 宿主创建 subagent → 协调者用 `bind_session` 绑定实际宿主 ID → 原 Token 通过服务读取该绑定 → subagent 自行 ack 并提交。绑定只允许当前 prepared assignment，不能替换已有会话，事件标记 operator-attested，不代表角色已经开始运行。继续原会话时可在 prepare 中传入真实已有 ID。

创建失败或 Token 丢失且没有可用连接时，协调者取消孤立 assignment 后再派发新身份。失败/取消 assignment 的鉴权根据持久账本拒绝，包含只读请求，并在凭据再次出现时持久撤销；服务重启不恢复访问。取消不会自动终止宿主进程。未知派发结果必须先查询，不能以取消重建规避未知副作用。

这是工作流约束与可审计性，不是针对同一 OS 用户下恶意协调者的隔离沙箱。宿主实际接入、凭据通道和真实会话仍需对应 Harness 能力。
