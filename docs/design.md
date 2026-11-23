# ov-taskflow 设计

> 状态：待批准
> 日期：2026-11-23

## 1. 意图

把「一个协调者会话 + 多个角色子 agent」的多任务并行开发流程固化成一个可安装的 DSH 组合。协调者拆任务、派单、调度审核、执行合并；每个任务一个 git worktree；每个角色一个独立 preset，模型和参数各自可配。

目标用户是单人开发者：同一台机器上并行推进多件事，不想每次手工重讲一遍流程，也不想让协调者的上下文被几十份报告撑爆。

## 2. 目标

- 4 个角色 preset：协调 / 设计 / 实施 / 审核
- 每个角色的 provider、model、reasoningEffort、maxTokens 独立配置
- 审核角色可挂多个实例，模型各自钉死（双线复审）
- 协调者自己的自动 compact 阈值可配
- 任务状态存在 git 孤儿分支里，写操作并发安全，历史独立
- 三种后端：`local` / `github` / `forgejo`
- 两道用户闸门：设计方案确认、合入前实例确认
- 合并闸门：审核零 findings + （有平台时）远端 CI 绿 + 用户批准

## 3. 非目标

- 不做 GUI 设置卡片（v1 改参数 = 改 YAML 重装）
- 不做 GitLab（DSH 无 GitLab 集成，见 §4）
- 不做跨机器协调（单机）
- 不做自动合并（必须用户明确批准）
- 不做产物（artifact）管理

## 4. 已验证的约束

这些是实现前用运行中安装核实过的事实，不是假设：

| 事实 | 影响 |
|---|---|
| `@deepseek-ai/dsh-tool-subagent` 的 `agentPreset` 只在 in-process `spawn` 上生效，fork 和外部后端（codex/acp/claude-code/dsh-sdk）直接拒绝 | 角色隔离必须走 spawn |
| 一个 preset 可挂多个 `tool-subagent` 实例，各有独立 `toolName` + `agentOptions` | 角色模型可确定性钉死，不靠模型传参 |
| preset 无法给会话自己定模型 | 协调者的模型在建 session 时于 GUI 选择 |
| `compaction-basic` 是 preset 级配置，支持 `thresholdRatio` / `headroomTokens` / `retainRatio` | 每个角色可有自己的 compact 阈值 |
| DSH 无本地 CI 服务；`ctx.forge` 只有 GitHub provider，无 GitLab 实现 | CI 闸门在有平台时读远端状态，无平台时不做 |
| 孤儿分支 rel='ledger' 可用 `hash-object -w --stdin` + `read-tree --empty` + `update-index --cacheinfo` + `write-tree` + `commit-tree` + `update-ref` 写入，完全不碰工作区 | ledger 不污染任何 checkout |
| `update-ref <ref> <new> <old>` 是 CAS，并发第二写者退出码 128 | 并发写安全 |
| worktree 共用 common gitdir，任一 worktree 写的 ref 其他立即可见 | 各 agent 在各自 worktree 读写同一 ledger |
| `git merge-base main refs/heads/taskflow-ledger` 退出码 1 | 历史独立成立 |

## 5. 排除的方案

| 方案 | 为什么没选 |
|---|---|
| 纯 skill（照抄 forgejo-parallel-dev 形态） | 做不到每个角色固定模型；做不到按角色设 compact 阈值；角色共用父会话工具表，审核 agent 会拿到写权限 |
| 代码插件 + 客户端设置卡 | 流程本质是提示词加调度，不是算法；Host 插件加客户端卡片是数倍工作量，收益主要是"改模型不用动 YAML" |
| 仓库内文件当 ledger | 每个 worktree 一份副本，互相冲突；写工作区也违反"基础仓不动" |
| 仓库外文件当 ledger | 干净但换机器就丢，且不随仓库分发 |
| GitLab 后端 | 服务端闸门确实更强（保护分支 + pipeline 必须成功），但 DSH 对 GitLab 零支持，得自己写全套 adapter；且 v1 后端数量应以"确定会用"为准 |

## 6. 组件

```
ov-taskflow/
  package.json
  cordis.patch.yml          # 4 个 preset 声明
  skills/taskflow/SKILL.md  # 流程手册（后端无关）
  skills/taskflow/references/
    roles.md                # 各角色职责、派单模板、交付物格式
    ledger.md               # 状态机 + ledger 模式 + CLI 契约
    backends.md             # local / github / forgejo 差异
    failures.md             # 失败模式与恢复
  scripts/taskflow.sh       # 后端适配器 + ledger 实现
  docs/design.md            # 本文件
```

分层原则：**preset 管能力边界，skill 管流程，脚本管状态与后端**。skill 正文不提任何后端命令，全部经 `taskflow.sh` 子命令。

## 7. 角色

| preset id | 角色 | 工具 | 工作目录 | 写权限 |
|---|---|---|---|---|
| `taskflow-lead` | 协调 | fs 读、search、pwsh、skill、subagent×N、subagent-control、todo | 基础仓 | 无（只经 `taskflow.sh` 与 git 改状态） |
| `taskflow-design` | 设计 | fs 读+写、search | **detached** worktree @ base | 只有 `tool-fs.write`，无 `edit` |
| `taskflow-implement` | 实施 | fs 读+写+edit、search、pwsh、todo | 任务 worktree（自有分支） | 全量 |
| `taskflow-review` | 审核 | fs 读、search、pwsh | **detached** worktree @ head | 无 |

设计者和审核者都跑在 detached 检出上：它们写下的任何东西在 worktree 删除时一并丢弃，结构上不可能把未审代码塞进分支。这条比"提示词里叮嘱不要改代码"强。

设计文档本身写到仓库外的 `<repo>-agents/design/task-<N>.md`，不进分支——设计是过程产物，不是交付物。若某任务的设计需要长期留存，合并时由协调者另行决定是否随代码提交。

### 7.1 协调者 preset

```yaml
- insert:
    - id: preset-taskflow-lead
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: taskflow-lead
        name: Taskflow 协调
        order: 10
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |
                你是任务协调者。你拆任务、派单、调度审核、执行合并，不写实现代码。

                两道必须停下来等用户确认的闸门：
                1. 设计完成后，把设计交用户确认，通过才派实施。
                2. 审核与 CI 都过了，起实例交用户验收，批准才合并。

                派发实施 agent 前，先判断该项目的构建缓存共享策略（读 package.json /
                pyproject.toml / Cargo.toml / go.mod 等），把具体做法写进任务书。
                worktree 之间不共享缓存，不处理就会 N 份依赖。各技术栈做法见 skill
                的 references/roles.md。
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(BUNDLE_DIR, 'skills')
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
            config:
              write: false
              edit: false
              applyPatch: false
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: tool-subagent-control
            name: '@deepseek-ai/dsh-tool-subagent-control'
            config:
              interrupt: false

          # ---- 角色入口：一个实例 = 一个可派发的角色 ----
          - id: role-design
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent_design
              agentPreset: taskflow-design
              agentOptions:
                provider: zai-coding-cn
                model: glm-5.3
                reasoningEffort: high

          - id: role-implement
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent_implement
              agentPreset: taskflow-implement
              agentOptions:
                provider: opencode-go
                model: deepseek-v4.1-flash
                reasoningEffort: max

          - id: role-review-a
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent_review_a
              agentPreset: taskflow-review
              agentOptions:
                provider: zai-coding-cn
                model: glm-5.3-flash

          - id: role-review-b
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent_review_b
              agentPreset: taskflow-review
              agentOptions:
                provider: xc
                model: gpt-6.1-sol

          # ---- compact 阈值 ----
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
                config:
                  thresholdRatio: 0.6
                  headroomTokens: 65536
                  retainRatio: 0.16
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
```

加一个审核线 = 复制 `role-review-b` 段，改 `id`、`toolName`、`agentOptions`。改模型 = 改对应 `agentOptions`。改 compact 阈值 = 改 `thresholdRatio`。

### 7.2 三个角色 preset

结构同上，去掉 `tool-subagent*`、`skill-filesystem`、`tool-skill`，按 §7 表格配工具，各自带一份 `compaction-basic`（默认 `thresholdRatio: 0.8`）。

## 8. Ledger

### 8.1 存储

孤儿分支 `refs/heads/taskflow-ledger`，单文件 `ledger.yml`。

选单文件而不是每任务一文件：CAS 粒度是 ref，多文件不会带来更细的并发粒度，只会让读操作多几次 `cat-file`。

选 `refs/heads/` 而不是自定义命名空间：`git clone` 自动带、push/fetch 零配置。代价是 `git branch` 里多一行，接受。

### 8.2 模式

```yaml
repo: /abs/path/to/base
backend: local            # local | github | forgejo
updated: 2026-11-23T21:20:00+08:00

tasks:
  - id: 1
    title: 登录重试
    status: review        # todo|design|design-review|implement|review|ci|ready|done|blocked
    round: 1
    design_round: 1
    worktree: /abs/.../wt/task-1
    branch: agent/task-1-login-retry
    base: 3f2a1c9
    head: 8b41d02
    issue: null           # forgejo/github 模式下的 issue 号
    pr: null              # forgejo/github 模式下的 PR 号
    design: /abs/.../design/task-1.md
    agent: implementer-1
    review:
      - name: reviewer-a
        verdict: REQUEST_CHANGES
        findings: 2
      - name: reviewer-b
        verdict: APPROVE
        findings: 0
    ci: n/a               # n/a | pending | pass | fail
    instance: null        # 合入前实例的访问地址
    depends_on: []

journal:
  - at: 2026-11-23T20:40:00+08:00
    task: 1
    note: 打回——reviewer-a 指出重试次数硬编码
```

### 8.3 写入协议

每次写 = 一次 commit，走 §4 的 plumbing，全程不碰工作区。并发写者用 CAS，失败者重读、重放自己的改动、重试（最多 5 次），仍失败则报错。

协调者是 ledger 的唯一写者。子 agent 不写 ledger，它们通过返回消息汇报，由协调者落账。这样并发写实际上只发生在"协调者与自己的下一条命令"之间，CAS 是保险而不是热路径。

### 8.4 CLI 契约

格式由脚本拥有，协调者只调子命令，绝不手改 YAML。

```
taskflow.sh init [--backend local|github|forgejo]
taskflow.sh task add --title TEXT [--depends-on N]
taskflow.sh task set ID key=value [key=value ...]
taskflow.sh task get ID
taskflow.sh task list [--status S]
taskflow.sh claim ID --agent NAME
taskflow.sh verify ID
taskflow.sh merge ID
taskflow.sh close ID
taskflow.sh journal TEXT [--task ID]
taskflow.sh doctor
```

所有子命令：`stdout` = 机器可读结果，`stderr` = 诊断，退出码 0 成功 / 1 业务失败 / 2 用法错误。

`task set` 是状态转移的唯一入口，脚本负责校验合法转移（例如 `design-review` 不能直接跳 `ready`），非法转移返回退出码 1 并说明原因。这样状态机由脚本强制，不靠协调者自觉。

## 9. 状态机

```
todo → design → design-review → implement ⇄ review → ci → ready → done
                      ↑                      │
                      │                      └── 打回，round++ ──┐
                      │                                          │
                      └──────── 设计不通过，重做设计 ─────────────┘
```

| 状态 | 谁在动 | 出口条件 |
|---|---|---|
| `todo` | — | 依赖满足，协调者派发 |
| `design` | 设计 agent | 设计文档产出 |
| `design-review` | **用户** | 你确认设计 |
| `implement` | 实施 agent | 代码写完、自测过 |
| `review` | 审核 agent（可多条） | 所有审核线零 findings |
| `ci` | 脚本 / 远端 | 有平台时 CI 绿；`local` 跳过 |
| `ready` | **用户** | 你启动实例验收并批准合并 |
| `done` | 协调者 | 合并完成、清理完毕 |

- `design-review` 是**硬停点**：设计没经你确认，协调者不得派实施。设计不通过则回 `design`，`design_round++`
- `review` 要求**所有**已挂审核线都返回零 findings 才出得去
- `ci` 在后端无平台时（`backend: local`）直接跳过，ledger 记 `ci: n/a`
- `ready` 是终态前的停点，协调者起实例、给证据、等你批准
- 任一阶段不可自动恢复 → `blocked`，附原因，等用户裁决

每次状态转移必须同时写 ledger。漏写即失真，恢复时以 ledger 为准，不以对话记忆为准。

## 10. 闸门

### 10.1 设计确认闸门

设计 agent 产出设计文档后，协调者**必须**停下来把设计交给你确认，不得直接派实施。

交给你的内容：设计文档路径、关键决策清单、待你拍板项、影响面（改哪些文件、动哪些接口）。你回"通过"才进 `implement`；回修改意见则回 `design`，把意见原文转给设计 agent。

设计轮次上限默认 3，超限 `blocked`。

### 10.2 审核闸门

打回依据 = 任一审核线任一 `- [Critical|Important|Minor]` 行。Minor 也修，无搭车豁免。范围外备注不构成打回依据。

协调者转给实施者前先做**事实验证**：findings 里的事实声明（文件、行号、行为）以 git / 运行时复核属实的才转，不实的记录并驳回该条。

### 10.3 CI 闸门

按后端分两种：

| 后端 | CI 行为 |
|---|---|
| `local` | **无 CI**。`ci` 阶段跳过。合并闸门 = 审核零 findings + 用户批准 |
| `forgejo` / `github` | 读远端 pipeline / checks 状态，非绿不许进 `ready` |

`local` 模式不提供测试闸门，是刻意选择：自造一个半吊子 CI 不如不做，测试属于项目自身责任（实施者在自己的 worktree 里跑、审核者复核结论）。如果以后想在本地也跑一次测试命令，加一个 `ci.local_command` 配置项即可，是二十行改动。

### 10.4 合入前实例闸门

审核与 CI 都过了之后、合并之前，协调者**必须**起一个可运行的实例交给你验收。

实例要求：

- 从任务分支的 head 检出，不是实施者的工作区
- 后端 + 前端都起，用虚构演示数据，不碰真实数据
- 给你：访问地址、演示账号（如有）、验收要点清单（对应任务验收标准逐条）
- 实例保持运行直到你给出结论

你回"可以合"才进合并；回问题则回 `implement`，`round++`。

实例起不来或起不来完整 → `blocked`，把失败输出交给你，不猜。

### 10.5 合并闸门

用户批准是必须的。协调者先给证据（验收逐项对照、审核链、CI 输出、diff 摘要、实例验收结果），再单独请求批准。沉默不算批准。

批准后由协调者执行：

- `local`：`git -C <base> merge --no-ff <branch>`，然后删 worktree 和分支
- `forgejo` / `github`：走 `taskflow.sh merge`，内部调平台合并 API，然后同步 label、删远端分支

## 11. 后端差异

| 动作 | local | forgejo / github |
|---|---|---|
| 任务登记 | ledger 行 | 建 issue + label，ledger 记 issue 号 |
| 状态流转 | ledger 行 | 改 label，成功后写 ledger |
| 交付物 | 分支 | 分支 + PR（body 含 `Closes #N`） |
| CI | 无 | 读 pipeline / checks |
| 合并 | `git merge --no-ff` | 平台合并 API |
| 认证 | 无 | token 从环境变量读，不落盘、不进对话 |

**ledger 先落，远端后同步**。远端调用失败时 ledger 记 `sync: pending`，不前进状态。恢复时以 ledger 为准，重放未同步的远端操作。

## 12. worktree 与缓存共享

一个任务一个 worktree，路径 `<repo>-agents/wt/task-<N>/`，分支 `agent/task-<N>-<slug>`。

**worktree 之间不共享构建缓存**，这是 git worktree 的固有行为：每个检出是独立目录，`node_modules`、`target/`、`.venv`、`__pycache__`、`.gradle` 各自一份。并行 N 个任务就有 N 份依赖，磁盘和首次安装时间都按 N 倍增长。

协调者必须在派发实施 agent 时，把该项目的缓存共享策略写进任务书。不同技术栈做法不同：

| 技术栈 | 做法 |
|---|---|
| Node / pnpm | 共享 store：`pnpm config set store-dir <共享路径>`，各 worktree 的 `node_modules` 仍独立但硬链接到同一 store |
| Node / npm、yarn | 共享 cache 目录（`npm config set cache`），`node_modules` 无法共享 |
| Python | 共享 wheel 缓存（`PIP_CACHE_DIR`）；`.venv` 不能共享，但可用 `uv` 的共享 cache |
| Rust | 共享 `CARGO_TARGET_DIR` 指向仓库外同一目录，可跨 worktree 复用编译产物 |
| Go | 共享 `GOMODCACHE`、`GOCACHE`（默认已在用户目录，天然共享） |
| Java / Gradle | 共享 `GRADLE_USER_HOME` |
| 其他 | 查该工具是否支持外部缓存目录；不支持则接受 N 份 |

协调者的职责是**在派发前确认该项目的策略**（读 `package.json` / `pyproject.toml` / `Cargo.toml` 等判断技术栈），并写进任务书。这条写在协调者 preset 的 persona 里，不写死在 skill 里——因为策略随项目变，而 skill 是跨项目复用的。

## 13. 失败模式

| 情况 | 处理 |
|---|---|
| 子 agent 失联（派发报错或无报告） | 清点在途，对未报告者重派一次；仍失联则 `blocked` |
| `agentPreset` id 拼错 | 只在派发时暴露，返回 errored tool result，不建子 agent。检查 preset 是否已注册 |
| ledger CAS 连续失败 5 次 | 停止，报用户——正常单写者场景不该发生，出现即说明有第二个写者 |
| worktree 报分支已被检出 | 先 `worktree remove` 旧目录或换路径，绝不 `--force` |
| 基础仓工作区被改动 | 立即停止。基础仓只允许 fetch / worktree 增删 / merge |
| 远端 API 非 2xx | 重试一次；仍失败则 `blocked`，附状态码 |
| 审核线与实施者互相矛盾 | 协调者以代码事实裁决；裁不了则 `blocked` |
| 设计轮次超上限（默认 3） | `blocked`，把设计文档和你历次意见交给用户 |
| 修复轮次超上限（默认 3） | `blocked`，把全部 findings 和 diff 交给用户 |
| 实例起不来 | `blocked`，附启动日志，不猜原因 |

## 14. 交付物

1. `ov-taskflow/package.json` + `cordis.patch.yml`（4 个 preset）
2. `skills/taskflow/SKILL.md` + 4 个 reference
3. `scripts/taskflow.sh`（init / task / claim / verify / merge / close / journal / doctor）
4. 安装与自检说明

## 15. 留给实现的决定

- `BUNDLE_DIR` 在 `cordis.patch.yml` 里的具体获取方式（`!!js` 表达式）
- `taskflow.sh` 用什么解析 YAML（有 `yq` 用 `yq`，没有就用 python 或 node 的内建解析）
- Windows 下 `taskflow.sh` 的调用方式（git-bash / pwsh 包装）
- 实例启动的具体形态（协调者直接跑命令，还是派一个专门的"起实例"子 agent）
