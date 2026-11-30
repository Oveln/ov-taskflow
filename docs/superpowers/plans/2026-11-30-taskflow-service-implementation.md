# Taskflow 独立服务 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将已批准设计交付为独立跨平台任务服务，具有本地网页、MCP、角色 Skills 和 local / GitHub / Forgejo 后端。

**Architecture:** 单一应用服务维护工作流事实，TaskBackend 适配原生任务权威；一个 Git common-dir 对应一个服务写者。实现先放在独立的 `service/` 包，最终让根目录 DSH 插件成为 HTTP / 宿主能力薄适配，避免迁移中影响当前安装。

**Tech Stack:** Node.js 24 / 26、TypeScript、node:test、node:http、官方 MCP TypeScript SDK v2、Zod、原生 DOM Web、esbuild、Playwright、Git plumbing；开发包管理器 pnpm。

**Spec:** [已批准的独立服务设计](../specs/2026-11-30-taskflow-service-design.md)。批准日期 2026-11-30；本计划尚未执行。

## Global Constraints

- `refs/heads/ov-taskflow`；不切换、清理或覆盖用户业务工作区；local tasks 与 workflow / operations 同 Git 提交。
- local 任务权威在分支；GitHub / Forgejo 原生任务和 PR 状态权威在远端；远端缓存不是第二份可写任务。
- 原实施会话续接；旧 revision / head / feedback / 策略回交不能放行当前版本；角色身份不采信自报字符串。
- 设计确认、版本绑定审核、真实检查、验收材料与用户决定、实际合并核实均为门禁；ready 不等于 delivered。
- 只读网页；首版由 Harness 派发 agent；明确 waitingFor=harness_dispatch；不创建系统服务或计划任务。
- 单 common-dir 写者；跨 clone 接管必须承接停机后的最终账本和未明操作；无最终 tip 则只读。
- 发布包仅要求规定 Node / Git，不要求 DSH / Electron / TS 执行器；不得保留开发者绝对路径。
- 节点版本选择：运行时 / CI 支持 Node 24、26（最低 24.0.0），Git >=2.31；其他 Node 主版本不宣称实测。根插件现有 exports 在最后兼容阶段之前不改。
- 现有 [client.js](../../../client.js)、[usage.md](../../usage.md)、[client.test.mjs](../../../tests/client.test.mjs) 的未提交工作原样保留；隔离执行时不默认复制、覆盖或丢弃。

## Review Focus

1. 外部副作用发生后连接中断：复用原操作并对账，不能因未收到响应重建对象；A4 / C2 测试。
2. linked worktree、空格 / 中文、大小写、SHA-256：识别唯一项目，路径不越界；A2 / B1 测试。
3. 远端已有 Issue / PR 与人工编辑：发现不自动开工，adopt 唯一，原生状态与合规分别显示；C1 / C3 测试。
4. 错版角色回交与过期演示：不继承旧绿灯，不凭批准文字跳过材料；A3 / B2 / B4 测试。
5. 停机时尚未同步的 operation：接管者没有最终 tip 不得写；A5 / C7 测试。

---

## 1. 分阶段计划和交付门

这是一个产品重构，拆成三个可独立阅读、顺序执行的子计划。每个任务有自己的红绿测试与提交点；不能把下阶段未实现能力伪装为已支持。

| 里程碑 | 执行计划 / 任务 | 可验收结果 |
| --- | --- | --- |
| M1 核心与本地存储 | [核心计划](2026-11-30-taskflow-core-storage.md) A1–A5 | 独立包可 init / task create / status；事务、状态、意图恢复和最终账本移交（2026-11-30 裁定：Beta，不再迁移旧账本） |
| M2 本地完整产品 | [本地服务计划](2026-11-30-taskflow-local-service.md) B1–B8 | 一个服务、Web、HTTP / stdio MCP、Skills，local 从需求到核实合并闭环 |
| M3 GitHub | [远端与宿主计划](2026-11-30-taskflow-remote-harness.md) C1–C3 | 明确纳入、远端任务权威、PR / CI / 合并及未知结果恢复 |
| M4 Forgejo | 同上 C4–C5 | 独立能力检测与契约测试，受控实例集成 |
| M5 兼容与宿主实测 | 同上 C6–C7 | DSH 薄适配、另一 Harness 实测、完整包与迁移验收 |

- [ ] M1：核心 CLI 与 handover fixture 通过，未修改实际项目数据分支（旧账本迁移已取消）。
- [ ] M2：无 DSH 的新目录中执行包内 CLI / Web / MCP，真实 agent 场景可恢复原实施者。
- [ ] M3：fake HTTP 契约通过，并在用户指定的测试仓库完成真实集成；缺凭据只报告未验证。
- [ ] M4：指定 Forgejo 实例完成独立集成，不能以 GitHub 测试代替。
- [ ] M5：最终账本移交校验完整、两宿主能力矩阵准确，用户另行批准后才切换现有安装（旧账本迁移与旧 writer guard 已取消）。

## 2. 文件与发布边界

所有新服务路径以 `service/` 为包根，设计中的 `src/` / `web/` / `skills/` 置于其中。根目录暂保留旧插件；主发布包为 service，根插件最终只委托它。不是两个状态内核，禁止新模块 import 旧 DSH runtime。

| 路径 | 唯一责任 | 所有者 |
| --- | --- | --- |
| `service/src/contracts/{model,config,commands,backend}.ts` | Zod / TS 类型、命令与后端协议单一来源 | A1 |
| `service/src/infrastructure/git/{runner,repository,store}.ts` | argv Git、仓库身份、数据分支事务 | A2 |
| `service/src/backends/local/index.ts` | local task / PR 的纯补丁与查询 | A2 |
| `service/src/domain/{workflow,review,decisions}.ts` | 纯状态、审核、决定规则 | A3 |
| `service/src/engine/{operations,advance}.ts` | 意图、回执、可执行动作与恢复 | A4 |
| `service/src/application/{service,query}.ts` | 命令路由 / 授权 / 有界投影 | A3–B4 |
| `service/src/migration/handover.ts` | 最终 tip 冻结、所有者移交与回滚（旧账本迁移已取消） | A5 |
| `service/src/infrastructure/{workspaces,processes,checks}.ts` | 工作区与实际子进程，不计算业务状态 | B1 / B3 |
| `service/src/domain/acceptance.ts`、`service/src/application/merge.ts` | 验收材料与合并授权 / 事实 | B4 |
| `service/src/server/{lifecycle,auth,http}.ts` | 单实例、能力凭据、只读浏览与命令端点 | B2 / B5 |
| `service/src/mcp/{tools,http,stdio}.ts` | 协议与共享应用服务适配 | B6 |
| `service/web/{index.html,src/,styles.css}` | 原生 DOM 只读看板 | B7 |
| `service/skills/taskflow-{coordinator,design,implement,review}/` | 四角色可独立安装 Skill | B8 |
| `service/src/backends/remote/{cache,sync}.ts` | 非权威缓存、同步与显式纳入 | C1 |
| `service/src/backends/{github,forgejo}/` | 各平台 HTTP、字段映射、能力和证据 | C1–C5 |
| `service/src/cli/{main,client}.ts` | init / serve / mcp / status / doctor / migrate 等入口 | A1–B6 |
| `service/test/`、`service/test-web/`、`service/scripts/` | 公共测试夹具、浏览器验证、编译 / 打包 | 各任务 |

## 3. 首次实现时固定的工具链

2026-11-30 已读取官方包元数据；实现使用下列 exact 版本并提交独立 `service/pnpm-lock.yaml`：运行依赖 `@modelcontextprotocol/server@2.4.0`、`@modelcontextprotocol/node@2.1.2`、`zod@4.6.7`；开发依赖 `@modelcontextprotocol/client@2.4.0`、`typescript@7.0.2`、`@types/node@24.10.0`、`@playwright/test@1.65.1`、`esbuild@0.28.2`；开发包管理器 `pnpm@11.28.5`（2026-11-30 执行裁定：12.23.0 自管理需要沙箱外全局锁，采用已验证可运行版本；不全局安装新管理器）。Node adapter 有独立版本号，不能误写为 2.4.0。不安装 Express 或 React。

实际安装由 A1 在隔离工作区执行，不在编写计划时执行。运行时只使用编译 JS；测试可由 Node 24 的类型擦除运行限定为 erasable TS 的源码。`tsconfig` 使用 NodeNext、strict、erasableSyntaxOnly、rewriteRelativeImportExtensions；Web 单独 DOM / ES module 配置。测试必须同时 typecheck，不能把类型擦除当类型正确。

`service/scripts/test.mjs` 接收 suite 名称，枚举对应 `test/<suite>.test.ts` 后通过 `process.execPath`、argv、stdio inherit 启动 node:test，禁止依赖 Bash glob。`build.mjs` 调用本地 TS 编译器生成 Node JS，B7 起用 esbuild 打包 Web TS，再复制 HTML / CSS / Skills。tsconfig.json 对 src / test 做 noEmit 类型检查，tsconfig.build.json 仅编译 src（rootDir 为 service 包根，输出 dist/src），tsconfig.web.json 单独检查 DOM；生产包不含测试。以下各计划的命令约定：

```text
pnpm --dir service test <suite>          # 单个或多个明确 suite；all 表示全部
pnpm --dir service run typecheck
pnpm --dir service run build
pnpm --dir service run test:web
pnpm --dir service run pack:check
```

在 DSH 工具中执行时，用依赖工具返回的 Node executable + pnpm script path 调用相同参数，不把该机器绝对路径写进仓库。缺 Node / Git / pnpm 先给明确原因，不偷偷安装系统级工具。CI 在 Windows / macOS / Linux × Node 24 / 26 运行核心 / 打包测试；浏览器至少每 OS 的 Chromium，额外浏览器另列验证矩阵。

## 4. 跨任务接口约定

以下类型统一归 A1 的 contracts，不在后续模块重复定义。所有时间通过注入 Clock，ID 通过注入 IdSource，测试不靠睡眠。

- `TaskId = number`，保留旧任务显示编号；`Oid = string` 只接收真实 40 / 64 位提交；安全 taskKey 由程序编码，不直接拼远端路径。
- `BackendRef`：type、instance、project、objectType(issue/pr)、nativeId；显示 number 另存。`NativeTask` / `NativePullRequest` 仅是观察 DTO。
- `VersionStamp`：taskVersion、requirementsVersion、feedbackVersion、configRevision、designHash、revisionId、head、targetRef / baseOid（适用字段必须存在）。
- `ActorContext`：principalId、role、assignmentId、scopes、evidenceLevel、sessionRef；来源等级为 host-verified / assignment-scoped / operator-attested。客户端不能直接构造可信 context。
- `ProjectSnapshot`：tip、project、config、localTasks、localPullRequests、workflows、operations；实体容器是按内部 ID 索引的 Record，不是 Map。远端当前完整 task 不进入 localTasks。
- `CommandEnvelope`：schemaVersion=1、requestId、expectedVersion、command（有类型的判别联合）；`CommandResult`：ok、data 或 error，加设计第 10 节的有界投影字段。requestId 来自调用端持久请求，副作用 operationId 由服务生成。stdio bridge 保存待回执请求，重连先恢复原 requestId；原生调用端 sourceRef 可稳定关联用户意图；缺 key 的写入拒绝，不能把新 JSON-RPC id 冒充重试 key。
- `Operation`：operationId、requestDigest、VersionStamp、target、state(planned/in_flight/confirmed/failed/uncertain)、attempts、receipt、owner；`ExternalOutcome` 判别 confirmed / pending / failed / uncertain，并带来源证据。
- `Transition`：entityChanges、events、actions；`Action` 有 actionId、kind、VersionStamp、payload。业务状态变更无网络；动作执行在锁外。
- `TaskBackend`：`capabilities(): BackendCapabilities`；`listTasks(query: NativeQuery): Promise<Page<NativeTask>>`；`getTask(ref: BackendRef): Promise<NativeTask>`；`planMutation(m: BackendMutation, basis: BackendBasis): BackendPlan`；`execute(intent: ExternalIntent, signal?: AbortSignal): Promise<ExternalOutcome>`；`inspect(op: Operation): Promise<ExternalOutcome>`；`getPullRequest(ref): Promise<NativePullRequest>`；`getChecks(ref, head): Promise<NativeCheck[]>`。未注类型的两个 ref 也为 BackendRef；BackendPlan 是 local changes 或 external intent 判别联合。
- `GitProjectStore.read(): Promise<ProjectSnapshot>`；`transact<T>(expectedTip: Oid, update: (draft: ProjectSnapshot) => T): Promise<{tip: Oid; value: T}>`。local changes 与 workflow / operation 同一 transact；不得让 local adapter 自己再提交一次。
- `Application.execute(envelope: CommandEnvelope, actor: ActorContext): Promise<CommandResult>`；`query(query: Query, actor): Promise<QueryResult>`；`advance(taskId: TaskId, actor): Promise<Progress>`。`createApplication(deps: ApplicationDeps): Application`；依赖含 store、backends、workspace、executor、clock、ids，不含 DSH。
- 夹具在 A1 提供 `repoFixture(t: TestContext, options?: {objectFormat?: 'sha1'|'sha256'; name?: string}): Promise<RepoFixture>`，含 root、base、git(argv)、commit(text)、write(path,text) 与清理。A3 提供纯 `scenario(overrides): WorkflowFixture`；B1 的 `applicationFixture(t, options?): Promise<ApplicationFixture>` 提供 app、repo、lead 和 `call(command,payload,actor?)`（自动稳定测试 requestId，返回 CommandResult）。`unwrap<T>(result): T` 断言 ok 后读取数据。B5 增加 `serverFixture(t, options?)`。这些仅为测试支撑，不进入发布包。

公共工具命名严格映射：taskflow_task_create → task.create，taskflow_task_adopt → task.adopt，taskflow_task_update → task.update，taskflow_feedback → feedback，taskflow_assignment → assignment.transition，taskflow_design_submit → design.submit，taskflow_delivery_submit → delivery.submit，taskflow_review_submit → review.submit，taskflow_acceptance_submit → acceptance.submit，taskflow_decision_record → decision.record，taskflow_check → check.run，taskflow_control → control，taskflow_advance → advance；status / context / diff / events / artifacts 走 Query，不进入 mutation。assignment.transition 用 action 字段区分 prepare / ack / start / fail / cancel，执行时逐项授权。

## 5. 隔离执行、旧改动与验收范围

执行前加载 using-git-worktrees；从当前 HEAD 建独立分支 / worktree。将这份已批准设计及三份子计划的快照复制到该工作区并记录校验，作为文档提交；不要使用 git add .。源工作区的三份未提交代码改动另记哈希和差异，保持原地不动。C6 接触相同文件前再比较并以三方方式整合，不把 HEAD 版本覆盖回源工作区。

若 Windows 沙箱在启动子进程并捕获输出时报告 EPERM / named-pipe 策略拒绝，按工具策略对同一必要命令申请一次精确授权或调整无关测试运行器为 stdio inherit；不能换路径绕过、删日志验证或把基础设施失败当作产品通过。

实现提交只含当前任务列明文件；提交前运行该任务红绿测试、类型检查和相关回归。独立 reviewer 可拒绝一个任务而接受前一个任务。只有最后整分支审核与实际测试通过后，才讨论集成、发布、真实项目迁移或安装切换；本计划没有授权自动变更实际 profile 或向生产仓库创建 Issue。

## 6. 规格覆盖索引与自审规则

| 设计章节 | 任务 |
| --- | --- |
| 第 1–3 定位、分层、单规则源 | A1 / A3 / B5 / C6 |
| 第 4 生命周期 / 跨平台 | A1 / B3 / B5 / B6 |
| 第 5 分支、配置、CAS、策略版本 | A1 / A2 / A3 / A5 |
| 第 6–7 原生权威、adopt、后端能力 | A2 / C1–C5 |
| 第 8、8.1–8.2 状态、工作区、验收 | A3 / B1–B4 / C3 |
| 第 9–11 执行、MCP、身份 | A4 / B2 / B5 / B6 / B8 / C6 |
| 第 12 恢复 / 移交 | A2 / A4 / A5 / B3 / C2 / C7 |
| 第 13 Web | B7 |
| 第 14–15 Skills / 包 / 宿主 | B8 / C6–C7 |
| 第 16 迁移 | A5 / C7 |
| 第 17 验收矩阵 | 各任务红绿测试 + C5 / C7 真集成 |

2026-11-30 自审已按规格覆盖、步骤粒度、类型一致性、Review Focus 与篇幅完成：20 个任务、100 个红绿 / 实现 / 验证 / 提交步骤；设计第 1–18 节均有任务或批准状态归属。已修正 Record / Map 混用、MCP Node adapter 独立版本、构建路径、HTTP 合并方法和元数据 / 未明操作移交遗漏。具体产品测试尚未执行，所有任务复选框保持未完成。

执行者仍需逐项确认：所有接口由前置任务生产；每个 Review Focus 有具名测试；测试代码是断言不是实现正文；冻结版本与原生观察没有混用；每阶段有可运行交付且明确未实现能力。

## 7. 官方依赖依据

- [SDK HTTP 与 Node 适配](https://ts.sdk.modelcontextprotocol.io/v2/serving/http.md)：使用 createMcpHandler / toNodeHandler；认证、Host / Origin 必须在前；每请求 factory 不重建应用服务。
- [SDK stdio](https://ts.sdk.modelcontextprotocol.io/v2/serving/stdio.md)：serveStdio，stdout 只协议，EOF 不结束上游服务。
- [Node 发布周期](https://nodejs.org/en/about/previous-releases)：选择已支持的 LTS 主版本，不要求最新 Node。
- exact 包版本已通过 npm 官方 registry 核对；执行前若 exact 不可获得或违反兼容约束，先记录原因并调整锁文件 / 计划，不静默换成未验证的 latest。
