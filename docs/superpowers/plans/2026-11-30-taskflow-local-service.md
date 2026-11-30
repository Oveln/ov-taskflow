# Taskflow 本地服务、Web、MCP 与 Skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 M1 核心上交付可独立运行的 local 端到端产品，包括工作区、角色回交、真实检查、验收 / 合并、本地网页与 MCP。

**Architecture:** Application 是唯一业务写入口；工作区 / 检查执行器只返回证据；server 持有唯一 application。HTTP MCP 每请求实例与 stdio 桥接共享同一个应用，不拥有独立调度循环。

**Tech Stack:** [总计划工具链](2026-11-30-taskflow-service-implementation.md#3-首次实现时固定的工具链)，追加 SDK server 2.4.0 / node adapter 2.1.2 / client 2.4.0，Web 用 esbuild 0.28.2、原生 DOM 与 Playwright 1.65.1。

**Spec:** [已批准设计](../specs/2026-11-30-taskflow-service-design.md)，以及[总计划共享接口](2026-11-30-taskflow-service-implementation.md)。前置：[A1–A5](2026-11-30-taskflow-core-storage.md) 全部通过。

## Global Constraints

- 继承总计划约束；所有新文件在独立 service 包，根插件仍不切换。
- 服务默认 127.0.0.1、单仓库 / 单写者；stdio 退出不停止服务；无服务返回 service_unavailable。
- 设计未批准不派实施；原实施区 / 会话丢失阻塞，不静默替换；审核每版新快照。
- 本地检查真实执行，pending 立即撤旧绿；验收必须有冻结计划与有效材料，ready 不跳到 delivered。
- 网页只读，不携带协调者或远端写 token；HTTP 验证 Host / Origin / scope；stdout 仅 MCP 协议。

## Review Focus

1. 任务目标分支已在用户 root 检出且有未提交工作：不得 stash / 切换 / 清理；B1 / B4。
2. 同一个 MCP 连接伪填另一个 role / assignment / reviewer：服务器必须拒绝；B2 / B6。
3. 子进程后代或 PID 重用：只终止本任务确认拥有的进程树，不误伤；B3。
4. 旧演示 URL 仍活着但 head 已变：不发可用验收请求；B4。
5. 网页含恶意 Issue HTML、长 diff、RPC 断线：无脚本执行且状态可恢复；B7。

---

## 文件责任与顺序

B1–B4 构成 local 业务闭环，B5 挂载服务，B6 暴露 MCP，B7 提供网页，B8 验证安装包与 Skills。各任务实际生产接口见下文；所有共用实体 / DTO 回到 A1 contracts，不定义同名影子类型。

### Task B1: 工作区与设计 / 交付应用命令

**Files:** Create: `service/src/infrastructure/workspaces.ts`、`service/test/workspaces.test.ts`；Modify: application/service、contracts/commands、test/helpers。参考现有 [workspace 规则](../../../lib/runtime.js#L40) 和 [publish 证据](../../../lib/taskflow.js#L66)，不生产导入旧 runtime。

**Interfaces:** Consumes: A2 RepositoryIdentity / GitProjectStore，A3 decide，A4 runOperation。Produces: `WorkspaceManager.ensure(action: WorkspaceAction): Promise<VerifiedWorkspace>`、`verify(workspaceId: string, stamp: VersionStamp): Promise<VerifiedWorkspace>`、`attach(input: AttachWorkspace, actor: ActorContext): Promise<VerifiedWorkspace>`；Application 完成 design.submit / decision.record / delivery.submit。提供总计划的 applicationFixture / call 夹具。

- [ ] **Step 1: 写失败测试。** `target_does_not_follow_serve_cwd`、`workspace_creation_receipt_loss_reuses_directory`、`review_and_acceptance_use_fixed_detached_head`、`missing_implement_workspace_blocks`；fixture 用不同 worktree 启动、同目录占用、中文 / 空格与越界 cwd。

```ts
assert.equal(task.targetRef, 'refs/heads/main');
assert.equal(review.head, delivery.head);
assert.equal(missing.error.code, 'continuation_unavailable');
assert.equal(await f.git(['symbolic-ref', '--short', 'HEAD']), 'main');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test workspaces`，预期缺少 WorkspaceManager / 应用回交失败。
- [ ] **Step 3: 实现。** task create / adopt 冻结 target / baseOid；prepared action 先落意图，ensure 再创建设计 detached、实施持久分支、审核 / 验收 fixed-head 区。验证 common-dir / ownership / branch / clean / stamp；路径映射本机，分支存逻辑 workspaceId。设计内容冻结成 hash，交付读真实 clean HEAD 后同事务发布 revision / fixes，保护真实 Git refs。原区丢失 / 他任务占用不恢复成新空区。
- [ ] **Step 4: 绿测试。** workspaces、workflow、operations、typecheck；提交新 head 后旧审核区与旧决定均拒用。任何失败不切换用户分支或删除用户文件。
- [ ] **Step 5: 提交。** `feat: manage role workspaces and verified local deliveries`。

### Task B2: 角色能力、派发包、原会话续接与结构化回交

**Files:** Create: `service/src/server/auth.ts`、`service/src/application/assignments.ts`、`service/test/{authorization,assignments}.test.ts`；Modify: application / contracts，补全 review.submit / feedback / assignment.transition。

**Interfaces:** Consumes: B1 workspace，A3 reviewer rules，A4 persisted action。Produces: `CapabilityStore.issue(scope: AssignmentScope): Promise<CapabilitySecret>`、`verify(secret: string): Promise<ActorContext>`；`prepareAssignment(taskId: TaskId, role: Role, actor: ActorContext): Promise<AssignmentPacket>`；`ackAssignment(input: AssignmentAck, actor): Promise<CommandResult>`。本机 capability 只存 hash，文件权限受限；secret 仅通过指定输出交给目标角色。

- [ ] **Step 1: 写失败测试。** `implementer_cannot_review_or_verify`、`spoofed_session_does_not_upgrade_evidence`、`same_assignment_retries_same_packet`、`feedback_resumes_original_session`、`unsupported_resume_blocks`、`all_review_lines_and_resolutions_required`。

```ts
assert.equal(rejected.error.code, 'authorization_required');
assert.equal(nextPacket.sessionRef, originalPacket.sessionRef);
assert.equal(sharedCredentialReceipt.evidenceLevel, 'operator-attested');
assert.equal(assignment.phase, 'prepared'); // 不是已派发
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test authorization assignments`。
- [ ] **Step 3: 实现。** 单一 actor 授权函数，强校验 task / role / revision / assignment 与 evidence threshold。prepare 生成服务 actionId / operationId 与完整任务书；ack 持久化实际 receipt，accepted / running / submitted 分开。reviewer id 从已核验绑定推导，原线问题逐项复核。feedback 原文 / source 幂等，按原 sessionRef 给续接包；无 start / resume 能力明确 waitingFor=harness_dispatch 或 continuation_unavailable，不自建 agent loop。
- [ ] **Step 4: 绿测试。** authorization / assignments / workflow / operations；重启 CapabilityStore 后合法 token 能恢复验证，项目移交后旧 owner token 失效；通用数据 / 日志不含 secret。
- [ ] **Step 5: 提交。** `feat: scope role assignments and preserve original session handoffs`。

### Task B3: 固定提交检查、取消与进程恢复

**Files:** Create: `service/src/infrastructure/{processes,checks}.ts`、`service/test/{checks,processes}.test.ts`；Modify: application check.run、advance 的检查 action executor。参考现有 [check runner](../../../lib/checks.js#L7)。

**Interfaces:** Consumes: B1 VerifiedWorkspace、A4 OperationExecutor。Produces: `runCheck(action: CheckAction, signal?: AbortSignal): Promise<CheckOutcome>`；`inspectProcess(ref: ProcessRef): Promise<ProcessObservation>`；`stopOwnedProcessTree(ref: ProcessRef): Promise<StopOutcome>`。ProcessRef 必含 hostInstance、pid、start marker / nonce、owned job 标识；不是裸 PID。

- [ ] **Step 1: 写失败测试。** `pending_replaces_old_green_before_checkout`、`check_uses_exact_head_bytes`、`late_exit_does_not_approve_new_revision`、`cancel_and_timeout_are_nonpass`、`pid_reuse_never_kills_unrelated_process`。用真实短 Node 子进程与后代，t.after 清理所有已登记进程。

```ts
assert.equal(duringAttempt.exitCode, null);
assert.notEqual(cancelled.exitCode, 0);
assert.equal(executedHead, revision.head);
assert.equal(unrelatedProcess.stopped, false);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test checks processes`。
- [ ] **Step 3: 实现。** 先落 pending 再准备临时 detached 区，core.autocrlf=false；冻结 argv、shell=false，输出上限 64000 字符，默认 120000ms / 最大 600000ms。超时 124、取消 130、启动 / 准备失败 127，均不可 pass。Windows 用经确认的本进程树终止路径，POSIX 使用已登记子进程组；原运行归属不能证明时不强杀、不自动重试。写回核验 stamp，临时区清理不触及角色区。
- [ ] **Step 4: 绿测试。** checks / processes / operations + typecheck，在三 OS 验证完整进程树清理。服务重启的 orphan 场景保留未知而不是重跑；JSON 不能自报 exitCode 绕过执行器。
- [ ] **Step 5: 提交。** `feat: execute version bound checks with owned process recovery`。

### Task B4: 验收材料、用户决定与 local 合并闭环

**Files:** Create: `service/src/domain/acceptance.ts`、`service/src/application/{acceptance,merge}.ts`、`service/test/{acceptance,local-merge}.test.ts`；Modify: contracts / application 的 acceptance.submit 与合并 action。

**Interfaces:** Consumes: B1 workspace、B2 actor、B3 check evidence、A3 decision。Produces: `validateAcceptance(plan: AcceptancePlan, run: AcceptanceRun, workspace: VerifiedWorkspace, now: number): AcceptanceValidation`；`submitAcceptance(envelope, actor): Promise<CommandResult>`；`executeLocalMerge(action: MergeAction): Promise<ExternalOutcome>`。主会话 / Harness 管启动保活，服务只核对记录和实际 Git。

- [ ] **Step 1: 写失败测试。** `approval_without_required_demo_material_is_refused`、`old_url_with_new_head_is_stale`、`acceptance_expiry_invalidates_request`、`dirty_target_never_stashed_or_cleaned`、`merge_requires_target_binding_approval`、`merge_done_issue_close_failure_is_not_remerged`。演示用测试自有 Node HTTP 进程，不复用插件网页。

```ts
assert.equal(noMaterial.waitingFor, 'acceptance_material');
assert.equal(stale.error.code, 'stale_version');
assert.equal(merged.workflowPhase, 'delivered');
assert.equal(await f.git(['merge-base', '--is-ancestor', delivery.head, 'main']), '');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test acceptance local-merge`。
- [ ] **Step 3: 实现。** 纳入时冻结 AcceptancePlan，应用需演示，非应用需计划内等价材料。验证 plan / revision / artifact hash / workspace head / freshness，再生成含材料 hash 的决定请求；新材料 / 停止 / 新 head 作废。merge 再验当前决定 / clean 目标 / 独占绑定，默认 no-ff；用户 root 已检出目标时必须有绑定许可，不 checkout / stash / clean。记录 actual merge 证据，未知先 inspect；关闭任务单独确认。补 control pause / resume / close，不把 close当delivered。
- [ ] **Step 4: 绿测试。** acceptance / local-merge / checks / workflow；一个 local fixture 完整执行设计 → 决定 → 实施提交 → 两审核 / 修复复核 → 检查 → 材料 / 决定 → 实际合并，重启再读取 delivered。
- [ ] **Step 5: 提交。** `feat: gate local merge on valid acceptance and user decisions`。

### Task B5: 单实例服务、管理 CLI 与浏览身份

**Files:** Create: `service/src/server/{lifecycle,http}.ts`、`service/src/cli/client.ts`、`service/test/{lifecycle,http}.test.ts`；Modify: CLI main、server/auth，增加 serverFixture。

**Interfaces:** Consumes: A/B Application、B2 CapabilityStore。Produces: `startService(options: ServiceOptions): Promise<ServiceHandle>`（origin、projectId、instanceNonce、stop()）；`discoverService(repo: RepositoryIdentity): Promise<ServiceEndpoint>`；`createHttpHandler(app: Application, auth: AuthVerifier): HttpHandler`；`AppClient.execute / query` 与 application 同签名但 actor 来自已验证凭据，禁止公开 actor 参数。

- [ ] **Step 1: 写失败测试。** `two_worktrees_one_daemon`、`reused_pid_or_port_fails_handshake`、`missing_branch_does_not_init`、`host_origin_and_scope_rejected_before_command`、`web_cookie_cannot_mutate`、`shutdown_preserves_pending_operation`。

```ts
assert.equal(second.instanceNonce, first.instanceNonce);
assert.equal(badOrigin.status, 403);
assert.equal(readOnlyMutation.status, 403);
assert.equal(missing.error.code, 'needs_init');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test lifecycle http`。
- [ ] **Step 3: 实现。** common-dir 运行锁与握手发现，serve 前台 loopback / port0，不自动 init；内部 POST /commands 统一校验 CommandEnvelope，GET /health 的实例握手与 GET /api 的只读分页投影，日志脱敏。控制 bearer 凭据本机受限保存；浏览用一次性只读 bootstrap ticket（URL fragment，交换后 history.replaceState），换成 HttpOnly / SameSite=Strict 查询 cookie，凭据不入 Git / 普通日志，禁止网页持有协调者 token。服务关闭停止自有检查与 HTTP，不把未知角色完成；CLI 已有服务走 client，离线 mutation 同锁，不抢另一个实例。
- [ ] **Step 4: 绿测试。** lifecycle / http / local-merge / typecheck，真实第二进程连接 linked worktree，不重复启动；错误端口只报冲突不终止其他软件。默认不监听 0.0.0.0。
- [ ] **Step 5: 提交。** `feat: host a single project service with scoped local access`。

### Task B6: MCP HTTP 与 stdio 桥接

**Files:** Create: `service/src/mcp/{tools,http,stdio}.ts`、`service/test/{mcp-http,mcp-stdio}.test.ts`；Modify: contracts 导出的工具 schemas、CLI mcp、service dependencies / lock。

**Interfaces:** Consumes: Application、AppClient、CapabilityStore。Produces: `createScopedMcpServer(app: Application, actor: ActorContext): McpServer`；`createMcpEndpoint(app, verifier): McpHandler`；`serveMcpBridge(client: AppClient, options: BridgeOptions): BridgeHandle`。MCP tool → CommandName 映射在 tools.ts 一处；Application 不 import SDK。

- [ ] **Step 1: 写失败测试。** 官方 SDK Client 列出 / 调用 tools；测试 `http_and_stdio_have_same_business_facts`、`per_request_actor_never_leaks_between_clients`、`legacy_and_current_clients_negotiate`（2025-11-25 / 2026-07-28）、`stdio_stdout_is_jsonrpc_only`、`stdio_eof_does_not_stop_daemon`、`reconnect_reuses_pending_request_id`。

```ts
assert.deepEqual(httpTask.workflowPhase, stdioTask.workflowPhase);
assert.equal(implementerReview.error.code, 'authorization_required');
assert.equal((await fetch(endpoint.origin + '/health')).status, 200);
assert.equal(effectCounter.count, 1);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test mcp-http mcp-stdio`。
- [ ] **Step 3: 实现。** 安装 exact SDK 包 / 锁，createMcpHandler 每请求 factory 只建工具，闭包捕获唯一 app；toNodeHandler 前用官方 localhostHostValidation / localhostOriginValidation，再验证 bearer / per-request authInfo。角色调用只用验证所得 ActorContext；旧 / 新协议差异交 SDK。stdio serveStdio 仅转发到 AppClient，持久保存待回执 requestId 后再发，重连先恢复，不用新 JSON-RPC id 重建 intent；写入没有稳定 key 则拒绝。stderr 日志，stdout只协议。未实现远端能力返回 capability_missing，不 fake ok。
- [ ] **Step 4: 绿测试。** MCP 两 suites、authorization、operations、typecheck；杀 bridge 后服务仍运行。SDK 真实序列化返回值覆盖每动作成功 / 错误 DTO，防副作用已发生后输出 schema 失败。
- [ ] **Step 5: 提交。** `feat: expose shared workflow through scoped MCP transports`。

### Task B7: 本地只读网页与静态构建

**Files:** Create: `service/web/{index.html,styles.css,src/main.ts,src/api.ts,src/views.ts}`、`service/test-web/board.spec.ts`、`service/playwright.config.ts`；Modify: build script、server静态资源路由 / dependencies，追加 esbuild / Playwright exact锁。

**Interfaces:** Consumes: B5只读分页 API / 浏览 bootstrap；contracts 只做 type import，不把 Node 运行库打进浏览器。Produces: `BoardClient.query(input: Query): Promise<QueryResult>`；`renderBoard(root: HTMLElement, client: BoardClient): {dispose(): void}`；静态 `dist/web/`。Node tsc 编译服务，esbuild bundle Web，独立 DOM typecheck。

- [ ] **Step 1: 写失败测试。** Playwright cases `list_detail_filters_survive_refresh`、`native_closed_with_unmet_gates_is_visible`、`malicious_html_is_text`、`long_diff_is_paged`、`disconnect_shows_retry_without_stuck_loading`、`browser_never_calls_mutation_endpoint`。

```ts
await expect(page.getByText('已合并，门禁未满足')).toBeVisible();
expect(await page.evaluate(() => window['injected'])).toBeUndefined();
expect(mutationRequests).toHaveLength(0);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service run test:web`，预期缺少资源 / 页面行为失败；测试自有端口，不改变当前 DSH GUI。
- [ ] **Step 3: 实现。** 设计的列表和详情 tabs，当前 / 历史版、native / compliance、evidence / freshness / waitingFor分开，远端链接校验协议。DOM textContent，不 innerHTML外部文本；有界请求 / 取消 / 重试 /分页，刷新保留筛选，退出清理timer。不加审批按钮或编辑器。bootstrap fragment清除后才查询，HTTP写token不会下发页面。
- [ ] **Step 4: 绿测试。** Web suites、http、typecheck / build；三OS Chromium检查响应布局，记录实际截图和页面URL。检查生成 assets能脱离源码目录被服务加载，无别的devserver。
- [ ] **Step 5: 提交。** `feat: add a lightweight read only task dashboard`。

### Task B8: 四角色 Skills、独立包与本地真实闭环

**Files:** Create: `service/skills/taskflow-{coordinator,design,implement,review}/SKILL.md` 及相对 references、`service/scripts/{generate-reference,pack-check}.mjs`、`service/test/{package,local-e2e}.test.ts`、`docs/verification/taskflow-local-service.md`；Modify: service README / package files / scripts。本任务实际编写或验证 Skill 前加载 writing-skills，不在计划阶段运行行为实验。

**Interfaces:** Consumes: B6单一工具 schemas、B7 dist、全B命令。Produces: 工具参考从schemas生成；完整包内资源，bin / HTTP / stdio皆无 ../lib 或用户profile依赖；三条角色恢复场景记录，而非只有文案。

- [ ] **Step 1: 写失败测试。** `packed_bin_runs_without_dsh_or_source_tree`、`all_skill_references_are_inside_package`、`missing_resume_is_visible_not_new_agent`。依写Skills技能，记录无指引时遗漏回交 / 忘记状态的基线行为场景，不能只测试文字是否含关键词。

```ts
assert.equal(packSmoke.dependsOnDsh, false);
assert.equal(packSmoke.outsidePackageReferenceCount, 0);
assert.equal(recovered.sessionRef, original.sessionRef);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test package local-e2e` 与明确的Skills基线；缺包内资源 / 角色恢复应失败。
- [ ] **Step 3: 实现。** 短Skill入口、角色工具allowlist、完整任务书按需加载、结构化回交、用户决定与原会话续接。生成参考不复制状态算法。pack-check 在临时目录 unpack并只装生产依赖，启动编译bin / Web / MCP，角色演示只在临时Git仓库。录入真实Harness的start / resume /来源等级，不把可加载Skill等于可恢复agent。
- [ ] **Step 4: 绿测试与M2门。** local-e2e / package /全部A+B、typecheck /build /test:web /pack:check；同一local任务从设计到合并，含一次反馈修复 / 原线复核 /服务重启 /主会话上下文恢复。缺真实agent环境则该项未验证，不能宣布M2真实闭环已完成。
- [ ] **Step 5: 提交。** `feat: ship role skills and standalone local service package`；记录capabilities只含local，GitHub /Forgejo仍明确未支持。
