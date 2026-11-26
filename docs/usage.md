# ov-taskflow 使用说明

ov-taskflow 是一个 DeepSeek Harness 插件：主 Session（协调者）拆任务、派发角色会话（设计 / 实施 / 多线审核）、按用户反馈续接原实施会话、在固定提交上执行检查，最终把任务交付到**待合入（ready）**。状态保存在项目仓库的 Git 账本分支（`refs/heads/taskflow-ledger`）里，不污染工作区。

本文描述的行为以当前代码为准：`scripts/taskflow.mjs`（本地 CLI）、`lib/taskflow.js`（账本域）、`lib/runtime.js`（角色运行时）、`lib/checks.js`（检查执行器）、`lib/roles.js`（Host 工具注册）。

## 安装

在 DSH 里：

```bash
plugin_manager install_bundle target=<本目录绝对路径>
```

或在 GUI 的 Plugins 页面安装本地目录。装完在 Plugins 里确认 `taskflow-*` preset 均为 `active`。

依赖：`node`（跑 CLI 与检查命令）、`git`。无第三方 npm 依赖。

## 本地 CLI（scripts/taskflow.mjs）

Host、CLI 和 UI 共用同一个账本域。全局参数：`--repo <目录>`（缺省为当前目录）。`--help` 打印帮助。

| 命令 | 说明 |
|---|---|
| `init [--backend local] [--repo DIR]` | 初始化账本。当前版本只支持 `local` 后端，传其它值会报错 |
| `task add --title TEXT [--input JSON] [--depends-on N]` | 建任务；`--input` 可带 `description`、`acceptance`、`requiredChecks`、`dependsOn` |
| `task list [--status S]` | 列任务（含推导状态） |
| `task get ID` | 任务详情 |
| `publish ID --input JSON` | 发布版本：`{branch, base, head, reviewers?, summary?}`。要求 `base` 是 `head` 的祖先、分支 ref 指向 `head`、1–8 位独立 reviewer；审核名单来自启用的配置名单 |
| `feedback ID --input JSON` | 记录用户反馈：`{text, source:{sessionId, messageId?}, acceptance?}`。原文逐字入账；同一 `messageId` 幂等跳过 |
| `review ID --input JSON` | 提交审核结论：`{reviewerId, verdict: APPROVE 或 REQUEST_CHANGES, findings, summary?}`（可带 `revision`/`head` 绑定版本） |
| `finding ID --input JSON` | 问题处理：`{findingId, action: fixed/verified/dismissed, body?, reviewerId?}`。`verified`/`dismissed` 仅限原审核者 |
| `check ID --input JSON` | 执行检查：`{name, argv:[...], timeoutMs?, revision?, head?}`。`argv` 真实执行，退出码由执行器产生，CLI 不接收捏造的检查结果 |
| `query [ID]` | 只读查询（列表或详情） |
| `diff ID --revision N --path PATH` | 查看某版本某文件的 diff |
| `pause ID` / `resume ID` | 暂停 / 恢复派发 |
| `journal TEXT` | 追加一条账本日志 |
| `doctor` | `{ok, repo, common, tasks, git}` 基础自检 |

以下 CLI 入口**被有意拒绝**，报错退出码 1：`task set`（业务状态只能由审核、问题和检查推导，不允许直接改状态）、`claim`（角色绑定由派发时记录的真实 Session ID 决定）、`merge`（请在主 Session 明确授权当前交付版本）、`verify`（请用 check 在固定提交上真实执行）。

## Host 工具面

主 Session（受信 lead 预设）使用 `taskflow` 工具，动作：`create | dispatch | publish | feedback | finding | pause | resume | check | query | review | complete | report | lead-preset`。角色会话通过 `subagent_design` / `subagent_implement` / `subagent_review_a` / `subagent_review_b`（审核线数量以配置为准）派发与回交结果。所有动作在执行时以**真实调用者 Session ID** 授权：绑定角色只能提交本角色结果，reviewer id 从任务绑定推导，绝不取自调用参数。

角色工作区由运行时自动创建在 `<repo>/.taskflow/worktrees/` 下：实施用 `taskflow/task-<N>` 分支 worktree，设计/审核用绑定发布 head 的 detached worktree。协调者不需要手工 `git worktree add`。

## 任务状态

状态由账本事实推导（`lib/taskflow.js` 的 `statusOf`），不能手工设置：

| 状态 | 含义 |
|---|---|
| `implement` | 尚无与当前需求/反馈版本匹配的发布版本 |
| `changes_requested` | 当前版本存在未解决（未 verified/dismissed）的问题 |
| `review` | 还有审核者未对当前版本 APPROVE（且其未解决 findings 均已处理） |
| `checks` | 审核齐了，但 `requiredChecks` 里还有名字没有退出码 0 的记录 |
| `ready` | 审核全部通过且必需检查全部真实通过——**待合入** |
| `paused` / `closed` / `done` / `legacy` | 暂停、关闭、合并完成、旧格式迁移标记 |

## 检查的真实性

- 通过必须由执行器产生：`check` 记录真实 `argv`、退出码与输出；**未运行、失败、取消和超时不视为通过**。
- 检查在发布 head 的干净 detached checkout 中运行，与审核看到的字节一致（固定 `core.autocrlf=false`）。
- 每次开跑都会把同名旧结果替换为 `pending`（退出码 null 永不通过），所以就绪状态永远不会依赖过期绿色记录。

## 反馈与恢复（N4）

- 反馈原文、来源（sessionId / messageId）和当时的验收清单**逐字冻结**进账本；同一 `messageId` 重放幂等跳过。
- 已绑定实施会话时，反馈按账本顺序续接**原实施 childId**，每个反馈事件有自己的稳定 operationId（`fb-<taskId>-<n>`），prompt 从冻结事件确定性重建；重复投递不会重发。
- 交付结果不确定（发送已接受但确认丢失）时，该 operation 保持 `uncertain`：恢复只认**真实收件证据**（子会话持久化收件事件中的操作标记）；无证据时保持阻塞并给出可诊断错误（点名 operationId 与核对途径），**绝不盲重派**。任一未明确项阻塞后续积压——最早的未明项决定停止点。
- 尚未绑定实施会话时反馈保留为待转交，绝不标记为已交付。

## prepare 保证边界（F5）

- 只有当对应 workspace 的 `prepare` **成功返回之后**，lead 的 create / resume 才保证其动态预设可解析。
- prepare 成功之前（包括客户端未连接、prepare 持续失败：账本损坏、注册失败、工作区目录异常）**没有任何保证，也没有时间上界**。这不是短暂窗口。此时 Host 返回 `agent-preset/not-found`（create）或 `gateway/internal resume failed`（resume）。
- 补充恢复路径：从默认预设会话跑 `/taskflow`、Host 重启后的 apply 屏障。看板对 prepare 失败只显示一行提示（该项目的 Taskflow 主会话暂不可用，直至恢复成功；**不显示预计时长**），`刷新`即重试；列表/详情照常可读。
- `prepare` 是幂等的：只读账本、只写 Host 预设注册表与运行时内存，不写 ledger，不启动/发送任何子会话。

## 合并边界

- 默认本地交付至**待合入（ready）**。
- 仅在**可核实的用户消息明确授权当前版本**时才提供程序合并；CLI 不接收伪造的用户批准（`merge` 直接报错），不能从任意 task set 绕过。

## 验证状态（诚实声明）

| 验证类别 | 当前状态 |
|---|---|
| 程序测试 | `node --test`（单元 + 本 E2E 套件）全绿；E2E 使用一次性临时 Git 仓库与受控假子会话后端 |
| 已安装 Host 契约探针 | `scripts/host-probe.mjs` 在 Electron-as-Node 下运行，`HOST-PROBE ALL OK`；**仅契约证据** |
| 模型驱动的真实执行 | 本分支**未验证** |
| 浏览器 / GUI 验证 | 本分支**未执行** |

后两类不是"已验证只是没写"——是不曾做过。请勿据本文推断真实模型会话或 GUI 行为已获验证。

## 端到端测试覆盖

`tests/e2e.test.mjs` 在一次性临时 Git 仓库 + 受控假子会话后端上覆盖：完整本地交付闭环（init → 建任务 → 派实施 → 发布 → 双审核 → 反馈续接原实施会话 → 修复发布下一版 → 复审 → 真实执行检查 → `ready`）、旧版本审核结果被拒、accepted 操作重试不重复派发、无证据的不确定反馈保持阻塞且可诊断。
