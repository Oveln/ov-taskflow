# Taskflow：以 Skill 为入口的跨 Harness 架构提案

日期：2026-11-29。状态：历史架构提案；没有实现或部署声明。

后续方向已更新为[独立 TypeScript 服务、Web、MCP 与角色 Skills](2026-11-30-taskflow-service-design.md)。该新稿记录用户确认的原生后端数据权威，并调整主要发布物与服务边界；两稿均不构成实现或迁移已完成的声明。

本提案调整项目定位：Taskflow 是可独立安装的开发协作 Skill，随包携带确定性的脚本内核；DSH 插件是可选的宿主适配与看板。它取代前一份[DSH 自动维护草案](2026-11-28-taskflow-automation-design.md)的产品边界，其中已验证的版本、回执、反馈与复核约束继续保留。

## 1. 用户目标与设计原则

- 在 DSH 及其他支持 Skill 和本地脚本的 Harness 中使用同一套任务、PR、审核、检查与恢复流程。
- 主会话表达需求与决定，脚本维护状态、生成任务书、关联交付与复核，避免长上下文下逐步记账。
- 已有 Git ledger、固定提交证据、原实施者续接、审核独立性及用户闸门继续有效。
- 用户入口是 Skill；安装 DSH、使用它的工具名、preset 或界面均不是读取和维护项目状态的前提。

工程决策由本提案建议，尚未视为用户已批准。目标不是实现任意工作流平台，也不自建模型网关或 LLM agent loop。

## 2. 现有架构的根本问题

[领域层](../../../lib/taskflow.js#L12)、[Git ledger](../../../lib/store.js#L158)、[Git 操作](../../../lib/git.js)和[检查执行器](../../../lib/checks.js)已基本不依赖 DSH 的运行时包，可以继承。但现有领域数据仍包含 ownerSessionId、bindings 和 [preset 快照](../../../lib/taskflow.js#L164)；无 import 依赖不等于数据模型已经可移植。

需要拆开的不是文件扩展名，而是职责：

1. [运行时](../../../lib/runtime.js#L26)把业务意图、worktree、重试、精确 Session 身份、DSH 启动 / 续接、preset 和生命周期放在一起。
2. [工具适配](../../../lib/roles.js#L63)同时承担宿主工具注册、命令路由、权限、preset 恢复和业务编排。
3. [Skill](../../../skills/taskflow/SKILL.md#L38)仍以 DSH 工具与会话模型描述正常操作，而且要求协调者“每次状态转移立刻落账”；这把确定性工作交给了长上下文记忆。
4. [角色设置](../../../lib/role-settings.js#L1)把业务审核线与具体 provider/model/压缩设置捆绑；这些不是所有 Harness 都能配置的能力。
5. [CLI](../../../scripts/taskflow.mjs#L21)和 Host 入口的身份与可用动作不同；仅抽出 imports 不会自动得到同等保证。
6. [后端说明](../../../skills/taskflow/references/backends.md)与[账本说明](../../../skills/taskflow/references/ledger.md)仍有旧版本流程，和当前领域代码不一致。通用 Skill 必须从统一协议生成命令参考并删除失效步骤。
7. [E2E 入口](../../../tests/e2e.test.mjs#L14)硬编码本机 DSH 的 Node 路径，[路径规范化](../../../lib/runtime.js#L15)一律转换为 Windows 分隔符及小写。跨宿主验收须消除用户目录依赖，按实际文件系统核实路径，不能把当前机器上的绿灯视为可分发证据。

## 3. 方案取舍

| 方案 | 优势 | 局限 | 结论 |
| --- | --- | --- | --- |
| 只有 Skill 文本 | 容易复制安装 | 状态衔接仍依赖模型执行，无法自主观察会话与保证幂等 | 不满足原始自动维护目标 |
| Skill + 自带 CLI / 内核 + 小型宿主适配 | 共享流程、可离线使用、逐步增强 | 自动会话调度依赖适配器能力 | 推荐 |
| 独立常驻编排服务 + 多模型执行器 | 可统一后台运行 | 另行维护进程、认证、模型调用和部署 | 需要无人值守执行时再评估 |

推荐方案采用一个代码仓库、一个内核、一套命令协议。初期按模块隔离，不先拆大量 npm 包或微服务。MCP 如后续需要，只包装同一命令服务，不建立第二套状态机。

## 4. 分层及依赖方向

~~~text
用户 ↔ 当前 Harness 的主会话
             │ 加载
       Taskflow Skill
             │ 业务命令
      CLI / 可选原生工具 / 可选 MCP
             │
      应用服务 + 固定流程推进器
      ├─ 领域规则与查询投影
      ├─ Git ledger / worktree / 固定提交检查
      └─ 动作意图与结果回执
             │ 执行端口
      ┌──────┴────────┐
      宿主会话适配器   本地检查执行器
      DSH / 其他       Git + argv
             │
      角色结构化回交 → 同一应用服务

DSH 看板 / CLI 摘要 → 同一查询投影，只读
~~~

核心不得 import DSH、Cordis、Typert、宿主 tool schema 或 preset API。适配器依赖核心，核心只依赖自己的端口契约。Skill 文本只保留判断和交互指引；可检验、可执行的规则进入代码。

## 5. 每层真正负责的内容

**Skill 层**：触发时机、短入口、用户需求 / 反馈归属、何时展示设计与请求验收、恢复时调用一个入口。按需加载角色说明和故障处理。它不是循环调度程序，也不假设所有宿主有同名工具。

**应用服务与领域层**：Issue、同一 PR 的多轮 revision、需求 / 反馈版本、冻结设计、确认请求、repairIntent、findings、审核名单、检查计划、产物和关闭事实。所有入口执行相同校验。状态为事实投影，不能任意 set。

**推进器**：从当前事实、策略和能力计算下一步；生成并持久化缺失动作，认领执行，处理回执，直到等待角色、用户、能力或错误。只实现当前开发流程的固定阶段；不做通用 DAG 语言。

**基础设施层**：共享 common-dir 下的 Git ledger、锁 / CAS、版本 refs、worktree 生命周期、检查 argv 执行及有界输出。先保留已有存储，避免同时更换存储与宿主模型。

**宿主适配层**：真正启动 / 续接 / 观察角色会话、核实宿主来源、把原生结果转换为通用回执、提供完成 / 恢复唤醒。DSH preset、压缩阈值、动态注册、精确 live Agent 都留在 DSH 适配器内。

**界面层**：展示摘要、PR diff、审核和阻塞项。DSH 看板继续作为第一个视图；基础版无需 GUI。独立 Web 看板不是第一阶段前置条件。

## 6. 公共接口：表达意图，不抄底层步骤

| 主会话命令 | 语义 |
| --- | --- |
| start | 幂等登记任务、冻结检查 / 工作约束与设计输入，准备下一步 |
| decide | 对某个明确 decisionRequest 作 approve / revise / resolve 决定；不接收任意状态 |
| feedback | 记录原文、来源、目标角色及采纳的问题，自动生成续接内容 |
| status | 只读摘要，默认给出 waitingFor、blockers、needsDecision、nextAction |
| advance | 对账、恢复并执行当前执行端有能力执行的缺失步骤；不盲重试 |

pause / resume、角色 submit / review 和诊断命令另行保留，不在日常主会话说明中堆出十几项。旧 confirm 可兼容映射为 decide(approve-design)。缺少检查命令时通过明确的配置请求补齐；失败检查重试引用原 attempt，不重抄 argv。

同一 command schema 供 CLI、原生工具及未来 MCP 使用。CLI 支持 stdin 或请求文件，不要求在 PowerShell / Bash 中转义大段内联 JSON。所有返回都有 schemaVersion、当前任务 / 版本标识、有界摘要、明确错误码及省略计数。实际端口不支持的动作返回 capability_missing，而非假成功。

Skill 发布包内的调用形式：

~~~text
node <skill-root>/scripts/taskflow.mjs doctor
node <skill-root>/scripts/taskflow.mjs start --request <request-file>
node <skill-root>/scripts/taskflow.mjs status --task 12
node <skill-root>/scripts/taskflow.mjs advance --task 12
~~~

这是目标接口，不是现有命令已实现的声明。requestId 处理重复业务请求，内部派发 operationId、任务书、revision/head 由程序维护。

## 7. 能力协商与诚实的可移植性

支持 Skill 格式，只保证能够发现和加载资源；不等于标准化子代理、hooks、shell、原生身份、用户确认或后台权限。[Agent Skills 官方规范](https://agentskills.io/specification.md)允许随包携带 scripts，脚本语言和工具能力仍由实现决定。

适配器报告经过验证的能力，而非仅按产品名称猜测：shell / filesystem、start、resume、inspect、可核实接收证据、完成唤醒、原生用户来源、原生角色来源和模型选择。版本变化或验证失败可关闭某项能力。

| 运行方式 | 可做到 | 明确边界 |
| --- | --- | --- |
| Skill + Node + Git | 状态、版本、任务书、交付校验、检查、摘要和恢复计划 | 仅有脚本进程时不能凭空调用宿主内存中的子代理工具 |
| 主会话执行宿主原生工具 | 领取脚本生成的任务书，按 Harness 能力派发，回填回执 | 仍需主会话完成这次工具调用；不声称已自动后台派发 |
| 已验证宿主适配器 | 原生身份绑定，角色回交唤醒后续审核 / 检查 | 受宿主会话与生命周期能力限制 |
| 可独立调用的 agent CLI 执行器 | 可用子进程消费已授权动作并恢复会话 | 只有确认 CLI 的 start/resume/回执协议后才启用，不默认所有产品都有 |

“自动维护业务事实”是共同基线；“主会话空闲时仍自动派发下一位角色”是执行端能力。共享代码和数据不等于所有平台同等级调度保证。

无后台桥接时，advance 执行本地可执行步骤并输出待派发 action packet；Skill 指导主会话通过其已有原生工具执行这个明确包，再回填结果。主会话不重新编工作流、不编造收据。这个降级模式存在被遗忘的调度间隙，必须在 status 标明，不能拿它充当原目标的完整自动化验收。

## 8. 最小执行协议及恢复

一条动作只需要稳定 actionId、任务 / 需求 / 反馈 / revision 快照、目标逻辑角色、冻结输入 / 内容摘要、执行端引用、认领记录与结果证据。输入变化生成不同业务意图；同一意图重放不会产生新动作。

会话执行端的首版接口限于 capabilities、start(action)、resume(sessionRef, action)、inspect(operationId/sessionRef)。调用返回通用 receipt，宿主可选完成唤醒。用户 / 角色来源核实由入口适配器提供 actorContext 和 evidence，不把 DSH 事件对象交给核心。回执写回是同一应用服务的动作；CLI 降级时可 advance --receipt 导入原生工具返回，注明 operator-attested，不能凭自报字符串伪称可核实回执。业务规则和 pending / accepted / uncertain 沿用既有语义，不在适配器再造一套状态机。

~~~text
计划 → 持久化意图 → 原子认领 → 执行端调用 → 核实回执 → 结果落账 → 重新计划
~~~

- 纯 plan 不执行、不写 ledger；advance 执行时在短锁内核对快照并认领。长模型调用 / 检查不持有 Git 写锁。
- accepted 仅代表相应调用已被接受，和角色已收件、已执行、已 submit 分开记录；角色自然语言回复或 end 只表示活动，不代替业务回交。
- 宿主回调只负责唤醒，正确性依靠持久意图和事实。没有 hook 但可 inspect 的执行器可以在自身运行期间对账；不偷偷创建计划任务或启动常驻服务。
- 认领租约到期不代表外部副作用没有发生。发送 / 启动结果不明时，先按执行端查证；无证据保留 uncertain，禁止换 key 或因超时重复 start。
- 重试要求原 attempt 已可靠终止，单版本单名检查至多一个活动 attempt；取消 / 失败 / 中断不算通过。每个阶段有持久轮数 / 重试上限。
- 变更需求、暂停、关闭或新 revision 后，执行前和结果写回都要核对快照。旧结果留作历史，不能提交给当前版本。
- 端口 / 适配器错误返回可诊断状态。业务算法不假设任何宿主会返回 parent Agent 或完整对话历史。

保证目标是“幂等处理、可核查对账、未知结果停住”，不宣称对任意外部 API 实现恰好一次执行。

## 9. 会话、角色和批准的重设计

领域身份采用 Taskflow 的逻辑 coordinator / worker / reviewer id。宿主会话引用带 harness / 实例命名空间，并作为运行绑定，不能继续以裸 DSH childId 或 preset 字符串充当跨平台业务身份。

同一个实施角色固定关联原实施会话。宿主缺少 resume，或迁移宿主后无法访问原会话，则 waitingFor=continuation_unavailable：可以读状态与历史，不能静默新建“原实施者”。显式 handoff 作为单独操作记录授权、旧执行已停止的证据及新旧绑定；第一版可先只报告不支持，不必立即实现交接。

DSH 仍使用实际 exec.agent 和精确 live parent 校验；不可将通用 actorId 拼成假的 Agent。Host 重启后只有重新获取真实能力才能 dispatch。更换主会话也需要显式绑定 / 接管，不因读到了 ledger 就获得原会话权限。

批准分为“决定内容”和“来源证据”：decisionRequest 总是绑定当前设计 / 验收版本与内容摘要；证据注明由原生宿主核实、由本地操作者声明，或缺少证明。自然语言意图由主会话解释，脚本验证版本、唯一请求、来源类别及可用的展示关联。

通用 CLI 作为同一 OS 操作者的本地工具，不能证明自然语言批准、原生 reviewer 身份或进程隔离。即使加 token 也不能把共享可写文件系统变成强隔离。默认必须真实取得并记录用户决定，禁止自动批准；没有来源读取能力时记录 operator-attested，而非标注 native-verified。若项目策略要求原生证明而执行端缺少能力，返回 needsDecision / capability_missing，不悄悄降低策略。

同一逻辑角色的结果，不因从 CLI 传入 reviewerId 就升级为原生身份校验结果。审核名单与身份 / 来源等级都保留，界面可准确展示保证边界。MCP 本身也不会额外赋予这些证明。

## 10. 原流程闭环继续保留

- 设计按需：已有设计可导入冻结内容；批准仍关联当前请求。设计反馈交原设计者，确认后续接原实施者。
- 实施 submit：从绑定 worktree 核实真实分支、干净 HEAD 与当前需求 / 反馈版本；程序生成 PR revision，固定 base/head，不让主会话抄 SHA。
- findings 采纳保存 repairIntent；submit(fixes)逐项声明；新版发布和 fixed 处理同事务完成后才派复核。原审核线显式 resolutions，APPROVE 不能清除未复核项。
- 本轮审核名单冻结逻辑审核线与实际执行选择；其他宿主不支持指定模型时不伪称已使用指定模型，按项目要求拒绝或记录实际路由。
- 必需检查用冻结 argv 在该 head 的干净检出真实执行；角色自报 TESTS 只作说明。
- 全部通过进入 ready，提示用户实例验收；用户决定不由空闲事件替代。实际合并可由外部 Git 操作完成，再由 reconcile 核实目标分支确已包含交付提交并记录 merged / done，不能只看用户“可以合”就关闭 Issue。

## 11. 配置、存储与分发

**可移植项目配置**：审核线 / focus、检查计划、并行上限、轮次、用户停点及所需证明等级。它描述业务要求，不包含 DSH preset 或本机绝对路径。

**本机 / 宿主配置**：可用执行端、角色模型映射、凭据引用、DSH 压缩阈值和 preset、运行目录。敏感数据不进入 ledger；历史里已有的路由只作为本轮执行快照保留。

**账本**：继续在 Git common-dir 上共享唯一 ledger 和受保护 revision refs。保留现有任务号、PR 号、revision、SHA、operationId、原文和证据；适配器私有历史放入命名空间扩展，不要求其他宿主加载它才能读业务内容。迁移保留 ledger 的完整父提交链、每轮 base/head 真实 refs 和 common-dir 下的产物目录；只搬当前 JSON 不是完整迁移。

**本机活动状态**：进程引用、短期认领 / 会话能力缓存不混入可移植身份。持久恢复信息有来源、执行实例及失效规则；迁移 checkout 后不直接信任旧绝对路径。worktree 以仓库标识 / 相对布局定位，本机路径由执行端重新核实。

**主要发布物**：一个完整 Skill 目录。可通过复制或各宿主 Skill 安装机制加载；内含所需脚本及代码，安装不依赖源仓库外的 ../lib、DSH profile junction 或 Codex / Claude 的特定目录。

~~~text
源仓库（单代码源）                 发布产物（可单独复制）
src/core/                         taskflow/
src/engine/                         SKILL.md
src/infrastructure/                 scripts/taskflow.mjs
src/adapters/dsh/                   scripts/lib/...
src/cli/                           references/...
skills/taskflow/                   assets/...
~~~

路径是建议布局，不要求第一步搬完文件。打包阶段从单一源生成完整目录，不手工维护两份核心；可选 npm bin 也是同一 CLI。doctor 检查 Node / Git、权限和执行端能力，给缺失原因，不自动安装依赖。对只支持文本加载而无法运行脚本的环境，返回不满足运行条件。

## 12. 渐进迁移路线与完成条件

1. **先建立独立入口与边界。** 从现有模块提取无 DSH 依赖的应用服务，统一 command / result schema，CLI 与原工具同路由；保持旧 v2 数据与原安装可用。用只含 Node / Git 的干净环境执行核心测试，禁止解析 DSH peer 依赖；测试解释器从当前 Node 环境取得，不依赖开发者的 DSH 目录。路径身份按运行平台核实，保留大小写敏感文件系统语义。
2. **先让 Skill 单独跑通。** 产出完整 Skill 包，完成 start / decide / submit / review / status / advance 的基础闭环，以及无插件检查 / 查询。以真实 agent 场景证明长上下文恢复只需有界摘要与动作包；不凭文案评审宣布 Skill 有效。
3. **落地一个通用执行协议和两个执行端。** DSH 桥接是第一个原生适配；基础 CLI 是可用的本地执行端，但不算第二个已验证原生 Harness。第二个实际 Harness 由用户的使用频率选择，验证 start、resume、回执及恢复能力后，才能声明原生跨 Harness 自动化。
4. **迁移持久模型。** 在前面协议稳定后，引入带版本的可移植 actor / binding / action schema。提供 migrate 的 dry-run、备份与校验，执行显式迁移；保留所有既有引用与未明操作。未知新 schema 的旧写者拒绝，不能让旧插件写坏新账本。
5. **把 DSH 插件收成薄层。** 保留旧工具 / preset 名称的兼容映射与现有看板，业务推进全部委托核心。原生用户证据、live Agent、动态 preset 恢复只在适配器测试中出现。
6. **需要时再加分发通道。** MCP、独立看板、更多 agent CLI 执行器都复用稳定协议，按实际需求增加。

迁移以行为里程碑验收，不把“文件已搬家”视为去耦完成。旧 CLI 引用迁移后入口或明确报废，不长期维持两套命令实现。

## 13. 必须验证的架构性质

- 不安装 DSH 的环境，Skill 包可发现、脚本可运行，核心测试与交付 / 审核 / 检查闭环成立。
- 同一份 fixture 与命令经 CLI / 原生适配产生相同业务事实；只允许来源证明和调度能力存在声明过的差异。
- 两个独立执行进程在认领 / 副作用窗口竞态，不重复派发；重启、缺收据、过期租约均保留正确等待状态。
- 旧版本回交、新反馈、新设计、暂停、失败检查不产生错误 ready；修复声明与原审核线复核形成完整回路。
- 不支持 resume 的宿主不静默更换实施者；读取同一仓库不被当作接管授权。
- 不加载 DSH 事件格式也能读取通用历史；DSH 原生证据仍由对应适配器准确解释，不伪造等级。
- 打包测试在独立目录中运行，验证复制完整 Skill 后没有隐式依赖源仓库或用户 profile。
- Skill 做无指引 / 有指引的 agent 行为验证，覆盖遗忘回交、压缩恢复和 unsupported 能力，避免只写更多提醒。
- 老账本迁移保留 id / revision / SHA / 意图 / 历史，保留未明项，回滚以备份及 schema 版本约束为准。

## 14. 待用户确定的产品选择

推荐的架构方向已经明确：Skill 为主要产品，脚本内核为唯一规则来源，DSH 是可选适配器。还需要用户指定第一批重点支持的另一套 Harness；这决定第二个原生适配器与真实验收环境，不改变以上内核分层。

是否需要“主会话退出后仍无人值守推进”应作为单独的运行要求：若需要，后续选择可独立工作的 agent CLI 执行器或显式启动的 worker；纯 Skill 安装不承诺该能力。本提案不偷偷启动新服务。

官方格式依据：[Agent Skills 概览](https://agentskills.io/what-are-skills.md)、[格式规范](https://agentskills.io/specification.md)。格式兼容不等于本项目已经在列举的 Harness 中实测。
