# Taskflow Local Issues and PR Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 DSH 内提供本地 Issues/PR 浏览和可靠角色协作，用户只与主 Session 沟通。

**Architecture:** 领域服务统一维护 Git ledger；DSH 适配器绑定和续接子会话；CLI、Agent 工具及只读前端共享服务。新配置只影响下一次新派发，在途会话及审核轮保留快照。

**Tech Stack:** JavaScript ESM, Node 22 built-in test runner, Git plumbing, DSH Cordis/Schemastery and browser React.

**Spec:** docs/superpowers/specs/2026-11-26-local-taskflow-design.md

## Global Constraints

- 单主 Session 交接；原实施会话续接；不隐式交接、不重复派发。
- 本地 Git，无远端服务依赖；审核/检查/授权绑定精确提交。
- 只读 Issues/PR 页；无人工 Review 必经动作；不修改 DSH shell。
- 使用安装版 DSH 契约；不擅自改 profile 或数据分享设置。
- 在隔离 worktree 实施，最后审查完整 diff，验证与安装报告限度明确。

## Review Focus

- 重启或不确定投递不得再启动第二实施者；runtime 测试覆盖。
- 第二 worktree 读取同一记录，未来版本与损坏 ledger 不得静默重置；store 测试覆盖。
- 迟到审核/检查不能让新版通过；领域测试覆盖。
- 路径越界、大文件、二进制、含空格和中文路径应有确定结果；git/查询测试覆盖。
- 全局设置修改不改变在途审核名单；配置与runtime测试覆盖。

### Task 1: Local repository domain

**Files:** Create lib/git.js, lib/store.js, lib/taskflow.js, tests/taskflow.test.mjs, tests/helpers.mjs; modify scripts/taskflow.mjs.
**Interfaces:** GitStore(repo).read()/update(fn), Taskflow(repo).create(input), get(id), list(), feedback(id,input), publish(id,input), review(id,input), finding(id,input), check(id,input), view(id), diff(id,revision,path). All return JSON. Mutations have revision validation and append timeline entries.

- [ ] Write real Git fixture tests: create/reopen in another worktree, publish revision, collect two reviewers, repair/reverify issue, supersede old version, reject unsafe paths and protected status writes.
- [ ] Run `node --test tests/taskflow.test.mjs`; expected red for missing domain, then implement and reach green.
- [ ] Reuse domain in CLI; keep init/task add/get/list/journal/doctor, route restricted task set/claim/review through checked operations; add publish/feedback/check/query commands.
- [ ] Run whole Node suite, record evidence and commit.

### Task 2: DSH role dispatch and configuration

**Files:** Create lib/runtime.js, lib/role-settings.js, lib/compaction.js, tests/runtime.test.mjs; modify lib/roles.js, lib/config.js, cordis.patch.yml, package.json.
**Interfaces:** TaskflowRuntime.dispatch({repo,taskId,role,operationId,prompt},parent,signal) => {kind,name,childId,reused,...}; complete/review/check/report tools call Taskflow. resolveRoleSettings(config) returns normalized routes, lead threshold and reviewer list.

- [ ] Test start once/continue same childId, retry same operation once, uncertain start refuses replacement, unrelated parent rejected; test invalid config and preserved review snapshots.
- [ ] Run runtime test red; implement explicit task session bindings and deterministic DSH start/reuse adapter. Persist dispatch intent before external work; reconcile via catalog on retry, otherwise surface uncertainty.
- [ ] Wire structured task tool, compatibility role entry points, read-only session query command and per-role compaction provider with installed APIs.
- [ ] Run suites and installed-package import/mount validation; record and commit.

### Task 3: Local Issues/PR and Settings UI

**Files:** Modify client.js; create lib/query.js and tests/query.test.mjs as needed; add locale/resources and package metadata.
**Interfaces:** One session query endpoint returns known project, tasks/details and bounded revision diffs. UI consumes that endpoint; no arbitrary filesystem reads or mutation through the browsing UI.

- [ ] Test query authorization, diff semantics, deleted/renamed/binary/oversized paths and historical revision immutability; run red.
- [ ] Register a DSH main panel with sidebar navigation. Implement Issues and PR lists, detail tabs, timeline, reviewer/check states, file list, diff and local artifact links.
- [ ] Extend settings with role thresholds and dynamic reviewer list; distinguish actual task snapshots from global defaults, validate saves and show effective timing.
- [ ] Validate JS, manifest, locale, Host command contract and data loading; independent UX review, fix substantive defects and commit.

### Task 4: End-to-end delivery

**Files:** Create tests/e2e.test.mjs, docs/usage.md; update README.md and skill references.
**Interfaces:** Public CLI and TaskflowRuntime used by a clean disposable repository and controlled child backend; real DSH session validation when tooling permits.

- [ ] Run full create→implement→publish→multi-review→feedback→same-session repair→checks→ready→local integration flow, plus stale review, resume and duplicate operation failures.
- [ ] Record distinct evidence for program tests, actual DSH import/registration, model-driven execution and browser interaction. Do not claim one from another.
- [ ] Run independent whole-branch code/UX review; reproduce substantive findings red→green, run final suite and inspect diff.
- [ ] Integrate authorized local implementation into checkout and update existing installed bundle via plugin_manager; inspect application result and query existing GUI where possible. No replacement GUI server.
- [ ] Report final deliverable, tests and any remaining visual/live-model limits.
