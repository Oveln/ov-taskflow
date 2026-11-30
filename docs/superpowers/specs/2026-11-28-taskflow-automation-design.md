# Taskflow 自动维护与主会话简化接口

日期：2026-11-28。状态：DSH 范围的历史草案，未实施。用户于 2026-11-29 扩展目标为跨 Harness 的 Skill；产品边界与顶层架构转由[跨 Harness 架构提案](2026-11-29-taskflow-portable-skill-architecture.md)讨论，本稿保留版本与恢复约束供迁移参考。

## 意图与验收目标

用户指出：主 Session 不会可靠地主动维护 Issue / PR，长上下文尤其容易漏操作。把可确定的步骤交给脚本和运行时，主 Session 用少量业务接口表达意图，不再搬运提交 SHA、拼审核任务书、逐条派审核、逐个补检查和手工补状态。

验收的核心是：设计确认并启动实施后，即使主 Session 不再主动调用 publish / dispatch / check，绑定角色按协议交付，程序也能把当前版本推进到待验收，或者持久化一个明确的等待原因。压缩对话和重复工具调用不能造成重派或错误绿灯。

## 当前实现及缺口

- [状态推导](../../../lib/taskflow.js#L12)已经存在：状态来自版本、反馈、审核、问题和检查；无需增加一套可任意设置的状态。
- [CLI](../../../scripts/taskflow.mjs#L21)和[主工具](../../../lib/roles.js#L318)提供细粒度操作，但发布、审核派发、检查的衔接仍靠主 Session。
- [complete / report](../../../lib/runtime.js#L168)只记活动；[子会话结束](../../../lib/runtime.js#L269)也只记生命周期。空闲、自然语言“完成”均不能当作交付或批准。
- [设计确认](../../../skills/taskflow/SKILL.md#L77)目前主要靠对话记忆；自动推进必须把这个停点记录下来。
- [恢复 / prepare](../../../lib/roles.js#L165)保证不写 ledger、不派发；保留这一契约。

## 方案与选择

1. **共享推进器 + Host 触发，推荐采用。** 可复用的 JavaScript 模块根据持久事实计算下一步，Host 提供真实会话身份、派发和执行能力；CLI 共用计算和诊断逻辑。现有工具与 UI 仍读同一份账本。
2. 批量 CLI 命令：工程量较小，但主 Session 忘记调用时依然停滞，也无法单独恢复 DSH 的真实父会话能力。
3. 独立常驻服务：可主动运行，但引入部署、凭据、进程管理和第二套恢复机制，不适合当前插件。

采用方案 1 是本设计的工程建议，尚未视为用户已批准。第一版不引入额外服务、定时任务、通用 DAG 编辑器、GitHub 同步或自动合并。

## 主 Session 的日常接口

沿用一个 taskflow 工具，新增高层动作；保留原细粒度动作作为兼容及诊断入口。

| 动作 | 主 Session 提供 | 程序负责 |
| --- | --- | --- |
| start | 稳定 requestId、标题、需求、验收标准、依赖、检查计划、项目约束 | 幂等建 Issue，冻结任务配置，创建角色工作区，生成任务书，派设计 |
| confirm | taskId、当前确认请求、用户确认来源（可自动定位） | 把用户决定绑定冻结设计与需求版本，生成实施任务书，派原任务的实施会话 |
| feedback | taskId、原文及来源，可选 target、验收变更或 findingIds | 自动生成任务书；实现反馈续接原实施者，设计意见续接设计者，争议问题交原审核线复核 |
| status | 可选 taskId | 返回短摘要、当前等待对象、阻塞原因、需要主 Session 处理的事项 |
| advance | 可选 taskId | 显式恢复 / 补推进，重建真实 owner 挂接，核对未明操作，再执行缺失步骤 |

已有 pause / resume 保留；resume 恢复自动推进，但不重跑失败检查，不解除未明确的派发。status、query、diff 和 prepare 都不执行推进。

start 的 requestId 在同一 owner + 仓库范围唯一；同 key 同请求返回原任务，不同请求报冲突。内部 operationId 由程序生成，主 Session 不需要管理各审核线的 key。主 Session 只需在创建时把具体检查命令和缓存 / 环境约束确定一次。advance 不指定 taskId 时仅推进当前真实 owner 名下的自动任务，不能接管其他主会话。

设计角色沿用按需加入的原则。已有设计可在 start 提供内容，程序直接冻结为本任务设计版本并生成确认请求，省去设计角色。只有账本中已有与同一任务、同一需求摘要和设计内容摘要完全匹配的确认收据，才复用原确认直接实施；不能把任意旧对话中的“通过”当成新任务的批准。不会因为采用自动化而强制每个修复任务再开一个设计会话。

示例接口意图（具体工具参数 schema 留给实现）：

~~~json
{"action":"start","input":{"requestId":"login-retry","title":"登录重试","acceptance":["失败后允许重试"],"checks":[{"name":"test","argv":["node","--test"]}]}}
{"action":"confirm","taskId":12,"input":{"approvalRequestId":"设计回交时返回的确认请求"}}
{"action":"status","taskId":12}
~~~

正常返回默认只含 taskId、status、revision、head 短摘要、waitingFor、blockers、needsDecision、recentActions。每个列表和文本都有上限及 omittedCount；完整历史继续用已有详情 / diff 查询，不把全账本灌回主上下文。

## 自动推进流程

~~~text
start → 设计角色 submit → 等用户确认设计
confirm → 实施角色 submit → 自动发布固定版本 → 自动派齐冻结审核名单
审核角色 review → 等待所有审核回交
  有 findings → 汇总为 needsDecision，主 Session 核实后 feedback 续接原实施者
  全部通过且问题已由原审核者复核 → 自动执行缺失的必需检查
检查通过 → ready，提示主 Session 起实例交用户验收
~~~

程序负责记录业务事实和推动可确定的下一步。需求取舍、findings 的事实裁决、项目验收、合入决定仍由用户与主 Session 处理。程序不从审核 prose 自动推断采纳 / 驳回，也不自动解除原审核者的复核要求。

### 结构化交付代替主会话抄报告

- 新增角色 submit：仅当前绑定的设计者 / 实施者可以调用。原 complete / report 继续只记活动，兼容旧调用。
- 设计 submit：运行时从绑定工作区读取 .taskflow/design.md，检查普通文件、路径和大小，冻结内容及摘要，生成递增 designVersion。主 Session 确认的是冻结版本；后续文件修改不改变已确认内容。
- 实施 submit：携带由本次任务书提供的 dispatch operationId、requirementsVersion、feedbackVersion 和交付摘要。运行时从绑定工作区读取真实分支 / HEAD、核对无未提交改动及版本一致，再记录交付。base 来自任务启动时冻结的基准，不由角色临时填写。此动作明确表达交付意图。
- 交付重复回报：相同身份、意图、版本和 head 返回原结果；相同 key 不同内容报冲突。未消费完本次需求版本对应的反馈、版本已过期或目录异常时，不发布。
- 审核沿用 review / finding 的身份与版本校验；自动任务可在 review 中显式提交 resolutions，原审核线逐条 verified / dismissed 与本轮 verdict 一并校验落账。单纯 APPROVE 不隐式清空遗留问题。每次新发布冻结本轮审核名单及路线，复用现有新审核轮绑定规则。
- 更新角色 canonical persona 和静态回退提示，让角色结束前先 submit / review。角色模板更新必须使用新的 preset generation id；不能用旧的不可变快照 id 覆盖新内容。已存在绑定仍保留原快照。

### findings 修复与新版复核闭环

主 Session 核实 findings 后，调用 feedback(target=implement, findingIds=[...]) 采纳明确的问题。程序在反馈版本变化前保存 repairIntent：来源 revision / head、问题稳定 id、原审核线、owner 裁决和证据；这条审核修复指令来源为主 Session 的审核裁决，不伪装为一条新用户消息。原始用户反馈仍保存真实用户来源。

实施任务书自动带入 repairIntent。实施 submit 增加 fixes=[{findingId, body}]，只能声明本次修复意图内的具体问题，不能凭“全部修好了”自动推断列表。旧 revision 在 feedback 后已过期，不要求实施者再对旧版调用 finding(fixed)。

发布新版与应用 fixes 是同一个领域事务：先构建携带未解决 findings 的新 revision，再仅将合法 fixes 对应的问题标为 fixed，记录真实实施 childId、submissionId、修复说明及新 head，最后一次性提交。事务完成后才派新审核轮。崩溃不能留下“已派审核但修复声明还没入账”的窗口；缺少声明的问题继续 open。

复用同一原审核线 reviewerId，在本轮绑定的新会话和固定 head 上逐条复核。新 review 可携带 resolutions=[{findingId, action:verified|dismissed, body}]；验证只能由原审核线提出，verified 要求该问题已经 fixed，dismissed 保存明确理由。resolutions 和 verdict 一并校验落账，也兼容角色逐条调用现有 finding。单纯 APPROVE 不能将 open / fixed 变成 verified。未解决项仍阻止检查与 ready。

争议问题可 feedback(target=review, findingIds=[...]) 交原审核线说明 / 驳回，程序生成定向任务书。此类讨论只记 review_question，不增加实现 feedbackVersion，不使审核快照过期；reviewer 本人负责最终 dismissed / verified。主 Session 不能代审核者关闭问题。

### 设计意见与重新设计路径

feedback 增加 target=design|implement|review。等待设计确认且尚无实施任务时默认 design；正常实施 / 修复默认 implement；实现中改变设计或验收范围时主 Session 显式选 design。程序不靠正文关键词猜测是否需要重新设计。

设计反馈按原文与来源入账，冻结目标 design，并更新需求版本、失效旧确认请求和在途实施交付资格。已有设计绑定就续接原设计者，没有则按当前设计角色配置创建一次；任务书由程序拼装，主 Session 无需手工 dispatch。设计者再次 submit 产生新 designVersion 和确认请求，用户修改意见不当作批准。

等待新设计确认期间，不向实施者派新工作；已有实施会话保留，迟到 submit 按旧需求版本拒绝。新设计 confirm 后，把新设计与本需求版本相关的实现反馈打包续接原实施 childId；没有绑定时才首次创建。design 反馈不再作为普通实施积压逐条投递。设计 / 实施 / 审核使用各自的冻结投递意图，但不绕过原有未明回执阻塞。

设计及修复轮次各自持久化并遵守 3 轮上限。正常设计退回、新版确认、实施中重设计，均由同一组高层动作完成。

### 触发和执行能力

推进器拆为纯计划计算与有副作用的执行两层。计划读取最新账本并返回缺失步骤或等待原因；Host 的工具成功回交、subagent/end、显式 advance / resume 触发单次有界 drain。事件只负责唤醒，同一事件重放不会重做业务步骤。

每次关键写入后重新读取当前版本，执行前在仓库锁内认领步骤；不持有 Git 写锁跨越模型调用或长时间检查。独立审核线分别认领并可并行启动；单线出错不丢失其余线的已接受记录。

后台派发必须拿到真实 owner Agent，不能伪造 {id: ownerSessionId}。第一版使用从已授权主工具调用获取的真实 Agent，并按仓库 + owner 缓存在当前 Host 生命周期中；会话销毁、插件卸载时释放。缺失 / 已失效 owner 时只保留待办并显示 waitingFor=owner，主 Session 一次 advance 重新挂接。Host 重启后的恢复不承诺无主会话自动开跑。

角色 submit / review 的真实 caller 只授权本角色回交；它本身不赋予协调权限。后续派发凭 start / confirm 记录的推进授权和有效 owner 引用执行。

不复用一次工具调用的短期 AbortSignal 来驱动后续后台任务。运行中的检查由插件生命周期和任务的执行控制管理；pause 阻止新步骤，已运行步骤可收尾，旧版本结果仍须拒绝。插件卸载取消并结算在途执行；无可靠结算时留下可诊断的未完成记录。

subagent/end 没有合法业务交付时，记录 waitingFor=role_submission 并提示角色未交付，不把 stopReason=completed 当成业务成功。第一版不自动无限催促或重建角色。

## 账本及恢复约束

新增可选 task.automation：保存启用标记、requestId、任务配置 / 检查命令快照、冻结 base、设计版本及确认来源、交付意图、内部步骤、阻塞原因。字段存在时严格校验；旧任务没有该字段仍使用原行为，不悄悄开启自动流程。保留现有 ledger 版本和读取契约，用兼容的可选扩展而非任意手改旧记录。

步骤按 task + 需求 / 反馈版本 + PR revision + 角色 / 检查名构造稳定 key，保存冻结输入和执行状态。身份、版本、内容变化不得复用同 key。关联关系始终是同一 Issue 的同一 PR 下新增 revision，不为每轮修复新建 Issue 或 PR。

- 子会话派发复用[已有 pending / accepted / uncertain 协议](../../../lib/runtime.js#L299)。accepted 不重发；未明操作先核对真实目录 / 收件事件，无证据保持阻塞，禁止用新 key 绕过。
- 反馈沿用[两遍顺序投递](../../../lib/runtime.js#L217)的意图先核对规则，冻结事件的目标、原文、来源和需求版本。旧事件缺省目标为 implement，保留原 N4 顺序；design / review 事件不进入实施者积压。首次绑定实施后要转交相关积压，不依赖用户再发一次反馈。最早未明投递仍阻止该顺序链上后续发送，不新建实施会话。
- 检查计划要求每个 requiredChecks 名字有明确 argv；缺命令返回 needsDecision，绝不猜测、跳过或以角色 TESTS 文本充当通过。
- 每个版本的每个检查最多自动发起一次。failed / timed_out / cancelled / 中断残留都要求显式重试，advance 不循环执行失败命令。异常处理用现有 check 动作加 retryOf（原尝试 id）与稳定 requestId，命令从冻结计划恢复，不让主 Session 重抄 argv；重试与推进器共用认领，不能并发启动同一检查。复用[固定提交检查执行器](../../../lib/checks.js#L7)，重跑先失效旧绿色，迟到结果不写入新版本。
- 暂停、关闭、未满足依赖、设计待确认、findings 待裁决、未明收据和失效 owner 都阻止相应新步骤。状态摘要应给可行动原因，不新增可随意设置的“成功”。
- 自动修复不越过 findings 裁决；主 Session 核实并安排修复后，以需求 / 反馈版本为界继续原实施者，无需用户为每条普通修复再次批准。设计与修复默认各最多 3 轮，计数持久化，达到上限后呈现 needsDecision；显式重试也要入账，不通过无限新 key 续跑。
- 旧记录不自动采纳自然语言报告、不凭现有 HEAD 反推已交付、不把旧对话当作已确认设计。

## 用户闸门及权限

设计确认从对话记忆变成账本事实，但自然语言中的批准意图仍由主 Session 判断，程序不宣称能够证明任意中文回复的语义。程序负责以下可核实的关联规则：

1. 设计 submit / 导入时创建不可变 approvalRequest，绑定 taskId、ownerSessionId、requirementsVersion、需求摘要、designVersion、设计内容 SHA-256 和冻结文档。变更其中任一项即使旧请求失效。
2. 返回一段可直接展示的确认文本，包含 approvalRequestId 和冻结文档链接；主 Session 把它交给用户。confirm 经只读会话历史核实：当前表面中存在同 owner 会话的真实 assistant/message 展示，文本包含该请求标记及对应的不可变文档链接。展示证据保存 messageId / event seq，不能仅靠主 Session 自报“我展示过”。
3. 用户来源必须来自对 owner 会话的查询，属于原始 user/message 且 source.kind=user；当前浏览器来源契约下还要求无非 owner principal。raw event 本体不自报 sessionId，不能跨会话拼接 seq。消息顺序晚于该展示，早于请求失效。确认消息只可消费一次。只有一个待答确认请求时可自动定位最近一次展示后的直接用户消息；有多个请求或来源歧义时，由主 Session 指定真实来源和请求，不能把旧版“通过”套到新版。
4. confirm 表达主 Session 对该条用户原文的批准判断；原文、展示引用和完整版本元组一起存入收据。来源真实性、展示关联和语义判断分别记录。无关用户消息不能仅因存在就由程序自动判为批准，角色转述、继承 / 注入事件、裸 approved=true 均不成立。缺证据返回 needsDecision，不启动实施。

历史确认仅在既存收据的版本元组完全匹配时复用。导入没有结构化确认收据的旧设计时，可直接使用该设计内容，但先生成本任务的确认请求；不伪造它此前已经通过当前任务的版本校验。

需求 / 设计变化走下文的设计反馈路径；普通实现修复沿用当前已确认设计，不为同一设计重复请求用户确认。

自动流程止于 ready，用户仍通过主 Session 起实例并验收。第一版不新增 merge 工具；现有 CLI merge 拒绝行为保持。Git 实际合并与任务 done 的验证 / 记录可另行实现，不能以 ready 或用户沉默代替合入事实。

现有 CLI 是本地操作者入口，不承载 Host 身份授权；不新增 CLI 伪造用户确认 / owner / reviewer 的通道。

## CLI 与看板

CLI 新增 status 和 plan（只读）复用同一计划模块，用于定位停在什么条件；真实角色派发只通过 Host 的高层 advance。不能给离线 CLI 的“推进”标记一个假成功。

现有 UI、query、prepare 保持只读业务行为。详情可从 query 的新增有界字段呈现 waitingFor / blockers / needsDecision，第一版不增加操作确认卡或第二个用户沟通入口。现有看板样式 / RPC 修复不在此范围。

## 实现边界和验证

预计新增一个不依赖 Host 的推进模块，扩展[领域层](../../../lib/taskflow.js)、[账本校验](../../../lib/store.js)、[运行时](../../../lib/runtime.js)、[工具适配](../../../lib/roles.js)、[查询](../../../lib/query.js)与[CLI](../../../scripts/taskflow.mjs)；更新[角色模板](../../../lib/compaction.js)、[回退配置](../../../cordis.patch.yml)及[流程手册](../../../skills/taskflow/SKILL.md)。具体函数拆分、内部 DTO 命名、锁重试机制留给实现者。

必要验证围绕业务行为：

1. 主 Session 只 start + confirm，角色 submit / review 后程序发布、派齐审核、真实跑检查到 ready；不需要手工 publish / check。
2. 新反馈、过期设计确认、旧角色回交和迟到检查不能推进当前版本；拒绝用无关 / 旧版用户消息及非 owner 来源关联新设计。设计退回与实施中重新设计能通过 feedback + confirm 完成，继续原实施者。
3. 结果事件重放、工具重试和两个唤醒并发不重复建任务、发布、启动子会话或执行检查。并发测试覆盖共享仓库的两个推进器实例，在认领与副作用之间设置可控屏障，验证只有一个实际执行者，而不只顺序重放事件。
4. Host 重启前后的每个意图窗口可诊断；无 owner 时只等挂接，无收件证据时不重发；恢复后续接原实施者。
5. 缺命令、失败 / 超时检查、角色结束未提交、暂停 / 关闭 / 依赖和待裁决 findings 均准确显示等待原因。findings 采纳 → feedback → submit(fixes) → 原子发布 / fixed → 原审核线逐条复核的回归，证明旧版失效后也能闭环，且未声明修复项不能误关闭。
6. 设计 / 用户消息和角色权限边界，旧任务兼容、不可变 preset generation、prepare / query 无副作用。
7. 主工具返回通过实际 Host 输出 schema 管线；旧回归保持通过。

测试使用一次性 Git fixture 和受控角色后端，检查命令真实执行；单元 / 契约证据与真实模型执行分别报告。检查名称和命令来自创建时主 Session 确定并冻结的项目检查计划；退出码 0 只能证明该命令执行成功，不能证明命令覆盖了业务验收，更不能把任意空操作配置当成项目检查验证。实现 / 审核内容的正确性仍须模型与主 Session 判断。设计评审后再写实施计划，实施前隔离现有未提交改动。
