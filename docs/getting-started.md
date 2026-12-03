# 首次使用与后端配置

本文对应 `0.0.1-beta.1`。需要 Node 24 或 26、npm、Git 2.31+，以及支持 Skill、MCP 和真实 agent 派发的宿主。

## 安装并连接

从 [GitHub Release](https://github.com/Oveln/ov-taskflow/releases/tag/v0.0.1-beta.1) 下载安装包与 `SHA256SUMS.txt`。Windows 可用 `Get-FileHash <包路径> -Algorithm SHA256` 核对摘要；macOS/Linux 可用 `shasum -a 256 <包路径>`。

```powershell
npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz
ov-taskflow --version
ov-taskflow doctor
ov-taskflow setup --repo D:/projects/your-project
```

目标必须是已有提交的 Git 项目。`setup` 安装五个同版本 Skill，输出 MCP 配置；按宿主的配置格式填写该输出。默认技能目录为 `<项目>/.agents/skills/`，可用 `--skills-dir` 指定宿主支持的目录。

## 选择后端

首次初始化时选择一种后端，在目标项目目录执行对应命令。每种后端都需要本地服务维护协调账本。

| 后端 | 任务来源 | 凭据 |
| --- | --- | --- |
| local | Git 数据分支中的本地任务 | 无远端凭据 |
| github | 指定仓库的原生 Issue、PR、CI | 默认使用本机 `gh` 登录 |
| forgejo | 指定实例和仓库的原生 Issue、PR、CI | 配置 HTTPS 主机的 Git credential helper |

```powershell
# 本地试用
ov-taskflow init --backend local

# GitHub：先 gh auth login，再初始化
ov-taskflow init --backend github --owner OWNER --repository REPOSITORY --target main

# Forgejo：先配置该主机的 Git credential helper
ov-taskflow init --backend forgejo --base-url https://forgejo.example --owner OWNER --repository REPOSITORY --target main
```

以上为三个备选命令。`init` 创建 `refs/heads/ov-taskflow` 数据分支，不能作为已初始化项目的后端切换命令。远端凭据由本机 helper 管理，账本记录 helper 引用。角色 Token 用于本地服务授权，和 GitHub/Forgejo 的访问凭据不同。

在单独终端保持服务运行：

```powershell
ov-taskflow serve
```

宿主按 setup 输出运行 `ov-taskflow mcp --repo <绝对路径>` 连接服务。之后可要求：“用 taskflow 推进这个项目，先整理任务与验收标准”。`ov-taskflow web` 输出一次性只读看板链接。CLI 初步检查可用：

```powershell
ov-taskflow task create --title "第一个任务" --request-id first-task-1
ov-taskflow status
```

默认启用设计、审核、检查、验收与合并闸门。实际项目应通过 `init --workflow-config <JSON文件>` 指定真实检查命令与策略；完整 schema 见 `service/src/contracts/config.ts`，远端 CI 签名和合并策略见 [服务说明](../service/README.md)。远端检查没有可信 checkout 签名时不能满足闸门。

## Agent 工具与 Issue / PR 关系

工具 schema 随角色 Skill 打包。协调者负责建任务、派发、反馈和推进；设计者提交设计；实施者提交交付；审核者提交自己的审核。服务持久化版本、操作回执和证据；宿主负责创建与续接真实会话。

```mermaid
flowchart LR
  U[用户] --> C[协调 Agent / taskflow Skill]
  C --> M[MCP / 本地服务]
  C --> H[宿主 Harness]
  H --> D[设计 Agent]
  H --> I[实施 Agent]
  H --> R[独立审核 Agent]
  D --> M
  I --> M
  R --> M
  M --> L[Git 协调账本]
  M --> B[local / GitHub / Forgejo]
  B --> Q[原生 Issue]
  B --> P[原生 PR + CI]
```

远端任务绑定原生 Issue 的实例、仓库和 ID；发现已有 Issue 后可显式 adopt。实施交付冻结 Git OID，先发布交付分支，再发布并绑定 PR。PR 关联保存在账本，服务验证仓库、目标分支与交付身份。PR 合并和 Issue 关闭是独立操作，关闭要等待当前交付的合并已验证。中断后使用原 requestId 和原输入重试，先查持久化回执，避免重复写入。

## 任务推进与凭据

以下是业务推进图；服务根据当前事实推导阶段，审核、检查、验收的具体条件由策略决定。

```mermaid
flowchart TD
  A[创建或接管任务] --> B[准备设计派发]
  B --> C[设计提交]
  C --> D{用户批准设计}
  D -->|修改| C
  D -->|批准| E[实施与冻结交付]
  E --> F[独立审核 + 版本绑定检查]
  F -->|反馈 / 失败| G[原实施会话修复]
  G --> E
  F -->|满足策略| H[生成验收材料]
  H --> J{用户批准验收}
  J -->|反馈| G
  J -->|批准| K[准备精确合并目标]
  K --> N{用户批准合并}
  N -->|批准且闸门仍有效| O[执行并验证合并]
  O --> P[显式关闭远端 Issue]
```

需求、交付或目标版本变化会使相关旧批准和检查失效；需要当前版本证据。反馈也可能要求设计重新批准。暂停、取消、失败和恢复由各操作回执记录。

协调者先 prepare 派发，服务生成一次性角色 Token；之后创建真实 subagent，使用真实 sessionRef 执行 `bind_session`，再让角色用专属连接 ack 和提交。不能恢复丢失的明文 Token；创建失败或凭据丢失时，取消孤立派发后准备替代派发。失败或取消的派发在服务重启后仍被拒绝访问。

本版采用受信任协调者模式：协调者持有角色 Token，因此没有密码学上的防冒充保证。Skill 明确禁止代替审核者提交、伪造会话或用户批准。用户决定记录为 `operator-attested`，只有确实存在可信宿主验证时才能使用更高证据等级。完整规则见 [协调者 Skill](../service/skills/taskflow-coordinator/SKILL.md) 和 [派发与恢复](../service/skills/taskflow-coordinator/references/delegation.md)。

## 更新与恢复

先停止前台服务，保存自定义 Skill，再安装新包并重新 setup；不同内容的已有技能不会被覆盖。beta 不承诺账本向前或向后兼容，升级前备份 Git 数据分支与 common-dir 下本地运行资料。旧 `taskflow-ledger` 自动迁移尚不支持。

服务异常退出后，确认原进程已退出，再执行 `ov-taskflow recover --service` 并重新 serve。工作流账本不会因此重建。写入所有权转移必须走显式 transfer 流程，详见服务说明。
