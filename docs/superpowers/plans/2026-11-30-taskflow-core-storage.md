# Taskflow 核心、存储与迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付不依赖 DSH 的 TS 核心、local 数据分支 CLI 和可验证的旧账本迁移。

**Architecture:** contracts 是唯一类型与 schema 来源；纯 domain 决定变化，Git store 原子提交 local entities / workflow / operations。外部动作先持久化再执行，迁移显式进行。

**Tech Stack:** [总计划的 exact 工具链](2026-11-30-taskflow-service-implementation.md#3-首次实现时固定的工具链)，本阶段只安装 Zod、TypeScript、Node types；Node 内置测试。

**Spec:** [已批准设计](../specs/2026-11-30-taskflow-service-design.md)；必须同时阅读[总计划与共享接口](2026-11-30-taskflow-service-implementation.md)。

## Global Constraints

- 继承总计划全部约束；本计划未执行，所有复选框初始未完成。
- Git 数据引用精确为 `refs/heads/ov-taskflow`，旧引用 `refs/heads/taskflow-ledger` 仅在显式迁移 fixture / 命令中处理。
- 不 import DSH / Cordis / Typert；根插件 exports 与源工作区 WIP 不改。
- 新配置 schemaVersion=1、minimumWriterProtocol=1；迁移旧 writer guard 的 ledger version=3。
- A2 起所有文件变更用同一 store 事务；A4 前不提供远端写或 agent 启动能力。

## Review Focus

1. 数据分支恰好被用户 worktree 检出，必须拒写；A2。
2. SHA-256、大小写不同路径、中文 / 空格 worktree，必须识别和预览正确；A2。
3. 已有“ready”旧记录无固定证据，不能迁移成合规 ready；A5。
4. 发送已发生而本地回执缺失，租约过期仍不能重发；A4。
5. 新 clone 仅有旧 tip，哪怕确认旧进程停止也不得接管；A5。

---

## 文件责任与接口依赖

结构与公共类型以总计划第 2、4 节为准。执行顺序 A1 → A2 → A3 → A4 → A5；任务之间有接口依赖，不并发改 contracts / application。M1 完成后可从编译后的 bin 做 init / task create / status / migrate dry-run；未实现角色命令返回 capability_missing。

### Task A1: 独立包、类型契约与可重复测试入口

**Files:** Create: `service/package.json`、`service/pnpm-lock.yaml`、`service/tsconfig{,.build,.web}.json`、`service/scripts/{test,build}.mjs`、`service/src/contracts/{model,config,commands,backend}.ts`、`service/src/cli/main.ts`、`service/test/{helpers,contracts.test}.ts`、`service/README.md`。Modify: [旧 E2E 测试](../../../tests/e2e.test.mjs#L14) 仅替换硬编码解释器为 process.execPath，不接触其他现有 WIP。

**Interfaces:** Consumes: 批准设计的配置、实体、错误与来源等级。Produces: 总计划第 4 节所有公共类型；`parseConfig(value: unknown): ProjectConfig`；`parseCommand(value: unknown): CommandEnvelope`；`oidSchema`（Zod string 校验真实 SHA 形状）；`repoFixture(...)`、`unwrap<T>(...)`；CLI `main(argv: string[], io: CliIO): Promise<number>`。未实现动作返回显式错误，不能 stub 成 ok。

- [ ] **Step 1: 写 contracts 的失败测试。** 创建 `contracts.test.ts`，具名测试 `rejects_unknown_backend_and_duplicate_reviewers`、`accepts_exact_design_config`、`refuses_array_shaped_oid`。以下断言分别用设计示例配置与其变体：

```ts
assert.equal(parseConfig(validConfig).backend.type, 'local');
assert.throws(() => parseConfig({ ...validConfig, backend: { type: 'other' } }));
assert.throws(() => parseConfig({ ...validConfig, workflow: { ...validConfig.workflow, reviewers: [{id:'a'}, {id:'a'}] } }));
```

- [ ] **Step 2: 运行红测试。** `node --test service/test/contracts.test.ts`；预期缺少 contracts 模块导致失败，不能因 try/catch 吞掉导入而 skip。
- [ ] **Step 3: 实现契约和包入口。** 创建 private 的 ov-taskflow-service 包（version 0.1.0、bin ov-taskflow），按总计划创建 typed discriminated unions；phase / operation / assignment / evidence enum 用 string union。安装本阶段 exact 依赖并提交锁；建立 test suite 映射（contracts、storage、workflow、operations、migration、handover 等）与 NodeNext 严格类型检查。bin 指向 `dist/src/cli/main.js`；doctor 检查 Node 24/26、Git >=2.31。测试运行器用 process.execPath 和 argv，build 只清理 service 自有 dist。旧 E2E 改解释器，其他内容保持。
- [ ] **Step 4: 运行绿测试。** `pnpm --dir service test contracts`、`pnpm --dir service run typecheck`、`pnpm --dir service run build`；预期零失败。再用当前 Node 跑旧 E2E，若历史依赖缺失须明确记录，不把未运行算通过。
- [ ] **Step 5: 提交。** 仅 add 本任务文件；message `feat: establish portable service contracts and toolchain`。独立复核 package 没有 DSH peer / ../lib 生产导入。

### Task A2: Git 事务、仓库身份和 local task CLI

**Files:** Create: `service/src/infrastructure/git/{runner,repository,store}.ts`、`service/src/backends/local/index.ts`、`service/src/application/query.ts`、`service/test/{storage,local-backend}.test.ts`。Modify: contracts 中对应具体 DTO、CLI init / task create / status 分支；不修改旧 [GitStore](../../../lib/store.js)。

**Interfaces:** Consumes: A1 contracts / fixture。Produces: `locateRepository(path: string): Promise<RepositoryIdentity>`；`GitProjectStore.open(repo): Promise<GitProjectStore>`、`read / transact`（总计划签名）；`initializeProject(repo, config, actor): Promise<InitResult>`；`LocalTaskBackend implements TaskBackend`；`projectQuery(snapshot, query, actor): QueryResult`。Local planMutation 只返回 EntityChange，不在 adapter 中独立 commit。

- [ ] **Step 1: 写失败测试。** `one_commit_contains_task_workflow_and_operation`、`two_process_writers_do_not_lose_updates`、`linked_worktree_shares_common_dir`、`checked_out_metadata_branch_refuses_write`；参数化 sha1 / sha256、目录名“空间 任务”、大小写敏感文件系统。两进程 barrier 由 IPC fixture 控制，不 sleep。

```ts
assert.equal(await f.git(['symbolic-ref', '--short', 'HEAD']), 'main');
assert.equal(after.tip, await f.git(['rev-parse', 'refs/heads/ov-taskflow']));
assert.deepEqual(await f.git(['status', '--porcelain', '--untracked-files=no']), '');
assert.equal(reopenedFromLinked.project.projectId, after.project.projectId);
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test storage local-backend`；预期模块 / 功能未实现失败。
- [ ] **Step 3: 实现。** argv Git runner、真实路径 / common-dir 识别（不统一小写 POSIX）、临时 index、短锁、单提交和 expected-tip CAS；读到未知 schema / 非服务提交 / 损坏拒写。init 生成 projectId / 本机 owner / 确认 targetBranch；backend 非 local 目前报 capability_missing。CLI create 同事务写 task / 初始 workflow / request 与 confirmed local operation；status 无副作用。diff 从受保护 commit 读取，拒路径越界、二进制 / 大文件有界结果。
- [ ] **Step 4: 绿测试与 CLI 验收。** `pnpm --dir service test storage local-backend`、typecheck / build；在 fixture 中执行编译 bin 的 init → task create → status，确认复开进程仍见数据、当前 HEAD 不变。显式把 metadata 分支检出时 mutation 非零且 tip 不变。
- [ ] **Step 5: 提交。** `feat: add transactional git storage and local task commands`；只含本任务文件和其 contracts / CLI 增量。

### Task A3: 纯工作流、审核与决定的版本合同

**Files:** Create: `service/src/domain/{workflow,review,decisions}.ts`、`service/src/application/service.ts`、`service/test/{workflow,decisions,query}.test.ts`；在 `service/test/helpers.ts` 增加 `scenario(input: ScenarioInput): WorkflowFixture`，输入能指定 required design、reviewers、checks、feedback 与各事实。

**Interfaces:** Consumes: A1 types、A2 store / query / local plan。Produces: `deriveWorkflow(task: WorkflowTask, facts: WorkflowFacts, policy: WorkflowPolicy): WorkflowProjection`；`decide(snapshot, command, actor): Transition`（参数依次为 ProjectSnapshot / CommandEnvelope / ActorContext）；`createApplication(deps): Application` 的 local task / query 子集，其他动作明确拒绝。

- [ ] **Step 1: 写失败测试。** `no_implementation_action_before_design_decision`、`old_revision_never_approves_new_head`、`repair_fixed_is_atomic_with_new_revision`、`approve_does_not_clear_unverified_finding`、`native_closed_is_not_delivered`、`config_change_invalidates_affected_gate`；query 分页不写 tip。

```ts
assert.equal(deriveWorkflow(f.task, f.withStaleApproval, f.policy).phase, 'review');
assert.equal(deriveWorkflow(f.task, f.withMissingCheck, f.policy).phase, 'checks');
assert.equal(deriveWorkflow(f.task, f.withAllEvidence, f.policy).phase, 'ready');
assert.equal(deriveWorkflow(f.task, f.withNativeCloseOnly, f.policy).compliance, 'unmet');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test workflow decisions query`；预期缺少纯推导 / 决定校验而失败。
- [ ] **Step 3: 实现。** 使用设计中的精确 phases / blocks，decision 必须匹配 requestId、内容 hash、head / target / policy 与 evidence threshold。findings 保留原审核线，fixed 与新版同 Transition；历史保留、当前不采信。纯函数不读磁盘 / 网络；actor rule 防实施自审。应用事务调用 pure decide，查询有界且无写入。
- [ ] **Step 4: 绿测试。** 前述 suites + A2 回归；typecheck。实现测试中同时验证原始 feedback 含空白仍原样保存、同来源幂等、输入变化不改历史证据。
- [ ] **Step 5: 提交。** `feat: derive version bound workflow and review gates`。

### Task A4: 持久动作、重复请求与未知结果恢复

**Files:** Create: `service/src/engine/{operations,advance}.ts`、`service/test/operations.test.ts`；Modify: application command routing 与 contracts 中 Operation / Action 的完整 schema。

**Interfaces:** Consumes: A2 store、A3 Transition。Produces: `OperationJournal.prepare(envelope: CommandEnvelope, transition: Transition): Promise<Operation[]>`；`OperationJournal.get(id: string): Promise<Operation>`；`runOperation(id: string, executor: OperationExecutor, signal?): Promise<ExternalOutcome>`；`reconcileOperation(id, executor): Promise<ExternalOutcome>`；`advance(taskId, actor): Promise<Progress>`。OperationExecutor 为 `execute(op, signal?) / inspect(op)`，均 Promise<ExternalOutcome>；Harness dispatch 首版只生成 packet，不执行。

- [ ] **Step 1: 写失败测试。** fake executor 在“effect 已发生 / receipt 未保存”barrier 终止子进程；测试 `lost_receipt_inspects_without_second_effect`、`same_request_different_digest_rejected`、`expired_lease_is_not_permission_to_resend`、`stale_result_only_enters_history`。

```ts
assert.equal(executor.effectCount, 1);
assert.equal((await journal.get(operationId)).state, 'uncertain');
assert.equal((await reopened.advance(taskId, actor)).waitingFor, 'operation_uncertain');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test operations`；预期副作用重复 / 未实现恢复导致失败。
- [ ] **Step 3: 实现。** prepare 在短事务保存动作及 digest，锁外执行，写回二次验 stamp。confirmed 原请求返回既有结果；pending / uncertain 先 inspect，证据不足不换 key / 重派。claim 与并发 barrier 验证确保同 actor / role 只有一个未明动作。错误输出区分 accepted、confirmed、completed；配置 / feedback 变化不篡改冻结请求。
- [ ] **Step 4: 绿测试。** operations、workflow、storage 同跑；从另一个应用实例 query 同一未知意图，确认状态可解释、nextActions 不含重复外部调用。
- [ ] **Step 5: 提交。** `feat: persist idempotent actions and evidence based recovery`。

### Task A5: 最终账本移交（2026-11-30 裁定：Beta，破坏性更新可接受，旧账本迁移与旧 writer guard 取消）

**Files:** Create: `service/src/migration/{legacy,handover}.ts`、`service/test/{migration,handover}.test.ts`、`service/test/fixtures/legacy/`；Modify: CLI migrate / transfer / recover 命令。兼容证据读取 [旧 store](../../../lib/store.js#L164)，生产代码不导入它。

**Interfaces:** Consumes: A1 schema、A2 store / Git transactions、A4 Operation。Produces: `planLegacyMigration(repo): Promise<MigrationPlan>`；`applyLegacyMigration(plan, confirmation): Promise<MigrationReceipt>`；`exportHandover(repo): Promise<HandoverManifest>`；`acceptHandover(repo, manifest): Promise<HandoverReceipt>`。清单必含 finalTip、owner、refs / artifact hashes 与全部未明操作集合。

- [ ] **Step 1: 写失败测试。** `dry_run_changes_no_ref`、`history_revisions_and_artifacts_survive`、`old_writer_refuses_guard_version_3`、`migration_crash_reopens_same_stage`、`stale_clone_cannot_take_over_without_final_tip`；v1 历史 ready 不伪装新 ready，旧 done / 显示任务号保留。

```ts
assert.equal(await f.git(['rev-parse', 'refs/heads/taskflow-ledger']), beforeTip);
assert.equal(await f.git(['merge-base', '--is-ancestor', beforeTip, receipt.newTip]), '');
assert.equal(guard.version, 3);
assert.equal(takeover.error.code, 'final_ledger_required');
```

- [ ] **Step 2: 红测试。** `pnpm --dir service test migration handover`；预期未实现转换 / 接管约束失败。
- [ ] **Step 3: 实现。** 显式停旧写者，备份 refs / artifact 清单；新 tip 以旧 tip 为 parent，受控 ref 事务发布新分支和旧入口 guard；保留旧 IDs / SHA / operationId / 原文 / DSH namespace。dry-run 纯读。移交先冻结旧 writer 导出 finalTip，再校验完整链 / Operations / refs / 必要产物，CAS owner；拿不到最终账本只读，不允许“force takeover”跳过不明副作用。新模式外部 effects 后 rollback 返回 needs_reconciliation，不声称撤销平台。
- [ ] **Step 4: 绿测试与 M1 验收。** 全部 A suites、typecheck / build；运行 fixture 上编译 bin migrate --dry-run / apply，随后用真实旧 Node-only writer 尝试写 guard 必须失败。只在临时仓库运行，不迁移当前项目。
- [ ] **Step 5: 提交。** `feat: migrate legacy ledger with guarded writer handover`；记录 M1 capabilities，远端 / 模型派发未实现。
