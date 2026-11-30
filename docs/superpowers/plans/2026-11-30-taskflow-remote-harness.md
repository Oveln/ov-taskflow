# Taskflow 远端后端与宿主兼容 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 增加 GitHub / Forgejo 原生任务后端，并让 DSH 成为薄适配，验证另一 Harness 的真实 MCP / Skill 工作流。

**Architecture:** 两个远端 adapter 共用 TaskBackend 合同、缓存与 outbox，分别实现 HTTP 映射 / 能力 / 证据。远端为原生任务权威，metadata 分支只保留工作流和历史证据；宿主桥接只提供真实执行与来源证明。

**Tech Stack:** 前置[总计划](2026-11-30-taskflow-service-implementation.md)与[本地服务](2026-11-30-taskflow-local-service.md)全部接口；Node fetch、原生 HTTP fake server、真实 Git bare fixtures，无平台专用 SDK 生产依赖。

**Spec:** [已批准设计](../specs/2026-11-30-taskflow-service-design.md)。顺序 C1→C2→C3 为 M3，C4→C5 为 M4，C6→C7 为 M5；M2 之前不启用远端写。

## Global Constraints

- 继承总计划约束；远端失败不得降级为 local 任务权威。
- 发现不自动纳入；task_adopt 不新建 Issue；native closed / merged 不伪造合规 delivered。
- 变更先刷新、字段级 patch；头提交、受信 CI 来源、用户决定均精确绑定，未知先对账。
- secret 通过本机 credentialRef，永不置 argv / URL query / Git /普通日志；redirect不能携带到另一origin。
- 自动合并只用已验证 expected-head 能力；队列 / 保护规则不支持则 manual / pending，不绕过平台。
- 真集成只能用明确指定的测试仓库 / 实例与获授权凭据；没有则标未验证，不碰当前生产仓库。

## Review Focus

1. GitHub / Forgejo Issue 列表混入 PR、分页或原生号重叠：不混对象，不重复纳入；C1 / C4。
2. 创建已落平台但响应丢失、marker暂时搜索不到：保持uncertain，不重复创建；C2。
3. CI名称相同但SHA / app来源不同、PR外部提前合并：拒作合规证据；C3。
4. Forgejo实例缺expected-head能力却API返回200：能力不足不能假绿；C4 / C5。
5. DSH旧API有副作用但新版输出DTO不匹配，或接管缺最新账本：输出契约与移交测试必须阻止误报 / 重派；C6 / C7。

---

## 文件责任与集成规则

新增远端代码在 `service/src/backends/`；C6之前根插件入口不改。共享逻辑只在 remote/cache、remote/sync、engine，不能复制两份状态机。所有平台操作复用 A4 OperationJournal；adapter只处理协议和观察，不能直接“set status”。

### Task C1: 非权威缓存、显式纳入与 GitHub 读取

**Files:** Create: `service/src/backends/remote/{cache,sync}.ts`、`service/src/backends/github/{http,index}.ts`、`service/test/{remote-sync,github-read}.test.ts`、`service/test/platform-fixture.ts`；Modify: contracts/backend、application/service的 task.adopt，CLI init backend与配置校验。

**Interfaces:** Consumes: TaskBackend、A4、B5 AuthVerifier。Produces: `GitHubBackend implements TaskBackend` 的读能力；`RemoteCache.get(ref): Promise<CachedObservation | null>`；`RemoteSynchronizer.refresh(ref): Promise<NativeObservation>`、`discover(query): Promise<Page<NativeTask>>`；`adoptTask(input: AdoptTaskInput, actor: ActorContext): Promise<CommandResult>`。缓存只有common-dir，存储操作历史可含冻结输入但不得出现可写当前task副本。

- [ ] **Step 1: 写失败测试。** `discover_never_prepares_assignment`、`adopt_is_unique_and_does_not_create_issue`、`github_issues_filter_pull_requests`、`pagination_preserves_native_object_type`、`remote_cache_not_metadata_task_authority`、`offline_cannot_approve_or_merge`。fake clock默认轮询15000ms，缓存超过30000ms标stale；变更无论年龄均主动refresh。

```ts
assert.equal(discoveredTask.managed, false);
assert.equal(fakeGithub.count('POST', '/issues'), 0);
assert.equal(firstAdopt.taskId, repeatedAdopt.taskId);
assert.equal(Object.keys(snapshot.localTasks).length, 0);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test remote-sync github-read`。
- [ ] **Step 3: 实现。** 固定配置仓库，原生id / number分开，API headers Accept=application/vnd.github+json、X-GitHub-Api-Version=2026-03-10；GET issues / issue / pulls / PR，分页Link只允许同origin。429 /限流尊重retry信息并有界退避。adopt刷新并核对Issue / PR所属与base/head关系，原子登记managed映射；closed / merged只读追踪。远端配置不支持fork自动执行则capability_missing。同步不自动执行评论，字段变化导入对应版本事件。未实现writes capability=false。
- [ ] **Step 4: 绿测试。** 远端读取、http、workflow、typecheck；缓存被删除能重建，离线显示freshness和最后错误，无新对象 /决定副作用。
- [ ] **Step 5: 提交。** `feat: discover and explicitly adopt native github tasks`。

### Task C2: GitHub写入、任务分支发布与未知回执

**Files:** Create: `service/src/backends/github/{mutations,reconcile}.ts`、`service/src/application/publication.ts`、`service/test/{github-write,remote-publication}.test.ts`；Modify: backend能力 / operation executors / Application命令。

**Interfaces:** Consumes: GitHubBackend读、B1 VerifiedWorkspace、A4ExternalIntent。Produces: `GitHubBackend.planMutation / execute / inspect` 写能力；`publishBranch(action: PublicationAction): Promise<ExternalOutcome>`，source 为冻结Oid、target 为已授权任务分支，禁止默认分支与force。

- [ ] **Step 1: 写失败测试。** `issue_or_pr_created_response_lost_no_duplicate`、`missing_marker_does_not_prove_absence`、`same_request_changed_body_refused`、`patch_does_not_overwrite_other_fields`、`branch_push_uses_captured_oid`、`foreign_remote_or_branch_rejected`。真实Git bare remote配fake平台，丢响应在受控barrier触发。

```ts
assert.equal(fakeGithub.createdIssues.length, 1);
assert.equal(retry.waitingFor, 'operation_uncertain');
assert.equal(await remoteHead(taskRef), frozenHead);
assert.equal(logText.includes(platformSecret), false);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test github-write remote-publication`。
- [ ] **Step 3: 实现。** 任务create / patch / close、PR关联 / create，单一稳定marker与原生回执；每个effect已持久化、锁外执行。字段patch前刷新 / hash检查，平台不支持原子版本条件时capability如实标false，冲突不拿整对象重写。Git push用冻结SHA:refs/heads/任务分支与非force，读回remote ref再建PR。inspect先查id / marker /精确引用，查不到保持uncertain；凭据经本机helper /受控env，不放命令参数。重定向跨origin拒绝。
- [ ] **Step 4: 绿测试。** write / publication / operations /storage；两个并发客户端对同request只一次effect；重新启动服务仍能恢复原请求，而非使用新JSON-RPC id。
- [ ] **Step 5: 提交。** `feat: publish github work through durable reconciled operations`。

### Task C3: GitHub CI、原生漂移与绑定版本合并

**Files:** Create: `service/src/backends/github/{evidence,merge}.ts`、`service/test/{github-evidence,github-merge}.test.ts`、`docs/verification/taskflow-github.md`；Modify: sync、domain native observation、merge executor。

**Interfaces:** Consumes: TaskBackend.getChecks / getPullRequest，B4 decisions / acceptance，C2effects。Produces: `mapGitHubCheck(raw, expected: TrustedCheckRequirement): NativeCheck`；`mergeGitHub(action: MergeAction): Promise<ExternalOutcome>`，明确支持 expected-head synchronous merge；需要queue /stack但未实现时capability_missing /needs_manual_merge。

- [ ] **Step 1: 写失败测试。** `check_same_name_wrong_sha_or_app_refused`、`outside_close_stops_new_work`、`outside_merge_shows_unmet_not_forged_success`、`head_change_between_approval_and_merge_is_409`、`squash_merge_uses_platform_evidence`、`issue_close_failure_never_remerges`。

```ts
assert.equal(untrustedCheck.accepted, false);
assert.equal(earlyMerge.nativeState, 'merged');
assert.equal(earlyMerge.compliance, 'unmet');
assert.equal(fakeGithub.lastMergeBody.sha, approvedHead);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test github-evidence github-merge`。
- [ ] **Step 3: 实现。** 按精确head / name / trusted appId读取check-runs，冻结来源；未支持legacy statuses则明确缺能力，不把同名结果通配。merge前刷新、验决定 /材料 /策略 /head /目标，使用 PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge，body 含 sha=批准head、merge_method=action.method（merge / squash / rebase），按API协议确认真正merged，非200 /queued不当成功。原生closed /merged /新head更新观察与阻塞，历史门禁不补造。Squash /rebase以平台关联head + merge SHA核实，不强求旧head祖先；target-tip原子锁不支持则按项目策略禁自动合并。
- [ ] **Step 4: 绿测试与M3门。** 全部C1–C3 + A/B回归。真实集成在用户指定一次性测试仓库进行：create/adopt、push/PR、实际CI、反馈修复、批准合并、Issue关闭；记录版本、实际对象与恢复证据。若无授权测试仓库 /凭据，fake测试可通过但M3真实集成保持未验证，不能使用当前生产仓库替代。
- [ ] **Step 5: 提交。** `feat: enforce native github evidence and approved head merges`。

### Task C4: Forgejo独立适配与实例能力检测

**Files:** Create: `service/src/backends/forgejo/{http,index,capabilities,mutations,evidence}.ts`、`service/test/{forgejo-contract,forgejo-capabilities}.test.ts`、`service/test/fixtures/forgejo/{openapi,version}.json`；不继承GitHub具体HTTP类。

**Interfaces:** Consumes: TaskBackend和remote缓存 /outbox。Produces: `ForgejoBackend implements TaskBackend`；`detectForgejoCapabilities(version: string, openapi: unknown): BackendCapabilities`。每项能力需要实例OpenAPI /契约证据，API前缀 /认证 /字段映射独立。

- [ ] **Step 1: 写失败测试。** 从官方或已指定实例获取并固定有版本 /hash的OpenAPI fixture；不得保存token。测试 `version_and_operation_shape_determine_capability`、`issue_pr_number_collision_is_typed`、`labels_must_be_in_actual_response`、`missing_expected_head_disables_auto_merge`、`success_status_without_matching_evidence_is_not_confirmed`。

```ts
assert.equal(noHeadCondition.capabilities.expectedHeadMerge, false);
assert.notEqual(issueRef.objectType, prRef.objectType);
assert.equal(mergeDenied.error.code, 'capability_missing');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test forgejo-contract forgejo-capabilities`。
- [ ] **Step 3: 实现。** 先读 /api/v1/version 与实例OpenAPI（路径以该实例官方文档为准），固定支持面；分别实现列表 /create /patch /PR /checks /inspect。验证返回对象而非仅HTTP200；缺能力fail closed。共享业务engine，不复制GitHub Review /CI字段假设；分页、凭据不跨host、429 /断网行为与总合同相同。默认不因名字叫Forgejo就宣称完整合并能力。
- [ ] **Step 4: 绿测试。** forgejo两suite、backend共用契约 /operations；同一工作流fixture分别在local /GitHub /Forgejo adapter跑，允许native字段与声明capability不同，门禁结论一致。
- [ ] **Step 5: 提交。** `feat: add capability checked forgejo task backend`。

### Task C5: Forgejo受控实例集成与远端故障矩阵

**Files:** Create: `service/test-integration/{forgejo,github}.test.ts`、`service/scripts/integration.mjs`、`docs/verification/taskflow-forgejo.md`；Modify: package scripts与能力矩阵。

**Interfaces:** Consumes: C1–C4真实后端；Produces: `pnpm --dir service run test:integration -- forgejo|github`，环境变量只引用已授权测试实例 /repo /credentialRef，默认无环境时明确not-run并非通过。实例版本 /OpenAPI hash进入报告。

- [ ] **Step 1: 写失败测试。** 预期任务闭环与fault scenarios写成可运行suite；用fake环境先验证 `integration_without_explicit_test_target_refuses_network_write`、`fault_after_remote_effect_recovers_same_id`、`queue_or_protection_never_bypassed`。真实HTTP proxy故障只放测试实例。

```ts
assert.equal(unconfigured.error.code, 'test_target_required');
assert.equal(afterRestart.nativeId, beforeFailure.nativeId);
assert.equal(adapter.capabilities.expectedHeadMerge, measuredExpectedHeadSupport);
```

- [ ] **Step 2: 红测试。** 无target时运行必须产生明确拒绝，不能意外写默认origin；受控target执行实际red场景，平台不支持的功能以capability拒绝而不是改预期为成功。
- [ ] **Step 3: 实现。** integration harness登记所有创建对象 /进程 /临时repo以供准确清理；API事实逐项核实，保留脱敏request /receipt /真实CI证据。不得为跑测试更改平台保护规则、组织设置或真实profile。临时容器仅在既有运行环境且明确授权时用，不自动安装Docker或自建替代服务冒充指定实例。
- [ ] **Step 4: 绿测试与M4门。** 两平台独立记录实际可用能力、版本、限制和故障窗口；跑远端全部单测 /typecheck。没有所需外部环境就停该验收门并报告具体缺项，仍可推进不依赖外部环境的C6代码。
- [ ] **Step 5: 提交。** `test: verify native backends against controlled platform instances`。

### Task C6: 将DSH根插件收为薄适配并整合原WIP

**Files:** Create: `adapters/dsh/{client,proofs,sessions}.js`、`tests/service-adapter.test.mjs`；Modify: [roles.js](../../../lib/roles.js)、[query-service.js](../../../lib/query-service.js)、[client.js](../../../client.js)、[usage.md](../../usage.md)、[client.test.mjs](../../../tests/client.test.mjs)、[cordis.patch.yml](../../../cordis.patch.yml)、[package.json](../../../package.json)、[旧CLI](../../../scripts/taskflow.mjs)、[旧Skill](../../../skills/taskflow/SKILL.md)、[旧后端说明](../../../skills/taskflow/references/backends.md)、[旧账本说明](../../../skills/taskflow/references/ledger.md)、[旧恢复说明](../../../skills/taskflow/references/failures.md)。

**Interfaces:** Consumes: B5AppClient /discovery，B2AssignmentPacket，B6schemas。Produces: `TaskflowServiceClient.call(envelope, proof): Promise<CommandResult>`；`DshSessionBridge.start(packet, execContext) / resume(packet, execContext) / inspect(operationId)`，回执按ExternalOutcome /AssignmentAck。根exports名保持兼容，实际apply只委托服务，不再运行旧TaskflowRuntime写者。

- [ ] **Step 1: 写失败测试。** 导入源工作区三份WIP的经核对patch到隔离分支，保留其原行为，再写 `old_taskflow_tool_delegates_same_application`、`real_exec_agent_required_for_host_proof`、`service_down_does_not_create_legacy_ledger`、`compat_output_roundtrips_real_host_pipeline`、`ui_links_service_without_old_board_writer`。

```ts
assert.equal(adapterResult.taskId, serviceResult.taskId);
assert.equal(fakeSubagents.startCount, 1);
assert.equal(afterLegacyTip, beforeLegacyTip);
assert.equal(verifiedProof.sessionRef.sessionId, exec.agent.session.id);
```

- [ ] **Step 2: 红测试。** `node --test tests/service-adapter.test.mjs`与相关root客户端测试；旧实现仍直接写旧账本时必须失败。
- [ ] **Step 3: 实现。** exec.agent与真实宿主收件事件由受信bridge核实，service能力证据由bridge专用凭据提交，不给agent伪造host-proof参数。旧subagent工具prepare →真实DSH start/resume →ack，丢回执复用同operation；角色回交绑定真实caller。设置模型 /preset留DSH，本地网页入口指向服务。旧CLI转发新协议或给迁移指引，不写v2；旧Skill /references删失效流程并指向四角色资源。保留rootexports，所有DSH peers可选以免影响独立包，但安装DSH插件仍校验实际依赖。
- [ ] **Step 4: 绿测试。** root相关回归、真实ToolExecutionPipeline DTO probe、service全部测试；确认迁移guard拒绝旧writer。任何预存WIP冲突三方审阅，源工作区不被覆盖。现有GUI须在批准的安装切换后通过原URL刷新验证；不启动替代DSH服务器、不承诺未经核实的HMR。
- [ ] **Step 5: 提交。** `refactor: delegate dsh taskflow workflows to standalone service`；本步骤只准备可审查变更，不擅自修改当前profile安装指向。

### Task C7: 第二Harness、迁移 / 移交与整包交付

**Files:** Create: `docs/verification/taskflow-harness-matrix.md`、`service/examples/{dsh,codex}/`、`service/test/release.test.ts`；Modify: service README /packing脚本 /根使用文档的经审阅部分。

**Interfaces:** Consumes: 所有阶段接口与A5迁移；Produces: 版本化能力矩阵（start/resume/inspect/真实收件/身份/模型选择）、真实release smoke记录与完整包。第二Harness计划默认Codex CLI，只用其正式MCP /Skills /resume机制，不调用本会话subagent_codex工具；没有安全可隔离的已安装CLI则该格未验证，不擅装客户端或改真实用户配置。

- [ ] **Step 1: 写失败测试与验收脚本。** `release_unpack_has_no_source_or_dsh_dependency`、`stale_handover_cannot_lose_uncertain_operation`、`migrated_history_and_artifacts_reachable`。真实agent脚本含设计闸门、实施反馈续接、两审核、检查失败重跑、验收材料、合并和重启 /压缩恢复。

```ts
assert.equal(releaseSmoke.externalSourceImports, 0);
assert.equal(staleClone.error.code, 'final_ledger_required');
assert.equal(continuedImplementer.sessionRef, initialImplementer.sessionRef);
assert.equal(matrix.unsupportedResume.behavior, 'blocked');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test release`；真实Harness的无能力场景明确阻塞，不通过换agent让脚本假绿。
- [ ] **Step 3: 实现。** 先读取已安装CLI的help /version，按正式机制用临时配置启用包内Skills /MCP，记录真实start/resume/收件证据；共用完整Application，不另写宿主状态机。发布包解压到独立临时目录验证Web /CLI /两传输。旧fixture迁移保留完整parent链 /refs /artifacts与未明意图；跨clone必须接收finalTip，不能force接管。更新使用文档区分实测 /声明 /不支持。
- [ ] **Step 4: 绿测试与全产品门。** 全A/B/C单测、typecheck /build /Web /pack，三OS ×Node24/26；两平台真实集成与DSH /Codex真实场景独立记录。缺外部环境不虚报完成。整分支独立review通过后，将实际安装切换、项目迁移、发布与集成作为最后明确操作交用户审阅，不把测试包当已部署。
- [ ] **Step 5: 提交。** `test: validate portable taskflow release and harness continuity`；只对已验证范围给交付声明。
