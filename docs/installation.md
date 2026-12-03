# 安装入口、代码与 Skill 整理

更新日期：2026-12-03。本文对应 `v0.0.1-beta.1` 预览版；安装包通过 GitHub Releases 分发，npm registry 发布尚未启用。

## 产品形态

一个 npm CLI 包 `ov-taskflow-service`，提供命令 `ov-taskflow`；一个面向用户的 `taskflow` Skill 入口。协调、设计、实施、审核四个角色 Skill 和工具 JSON schema 同包分发，版本保持一致。CLI 和技能不分别从不同仓库下载。

服务负责持久化、权限、版本绑定、检查与合并闸门；Skill 提供操作方式；宿主 Harness 负责真正启动、续接 AI 会话。MCP 将宿主连接到运行中的服务。Skill 本身不会自动获得这些能力。

## 当前代码地图

| 目录 | 当前用途 | 安装包中 |
| --- | --- | --- |
| `service/src/contracts` | 配置、命令、模型和接口契约 | 编译后 |
| `service/src/domain`、`engine` | 工作流推导、闸门与运行逻辑 | 编译后 |
| `service/src/application` | 用例、角色派发、反馈、验收和合并 | 编译后 |
| `service/src/backends` | local、GitHub、Forgejo 后端 | 编译后 |
| `service/src/infrastructure` | Git 存储、worktree、进程与外部系统实现 | 编译后 |
| `service/src/server`、`mcp` | 本地服务生命周期、传输与 MCP 工具 | 编译后 |
| `service/src/cli`、`migration` | 命令行、安装和所有权交接；旧 ledger 转换仍不支持 | 编译后 |
| `service/web` | 只读看板源码 | 构建产物 |
| `service/skills` | 统一入口、四个角色与各自工具 schema | 原样随包 |
| `service/test`、`test-integration` | 程序、故障、包与显式远端目标验证 | 不随包 |
| `service/scripts` | 构建、引用生成、验包与 Harness 验证工具 | 不随包 |
| `scripts/install-service.mjs` | 当前源码的一条安装入口 | 仅源码 |
| `adapters/dsh` | DSH 适配器 | 不进入独立包 |
| 根目录旧 `lib`、`scripts/taskflow.mjs`、`skills/taskflow` | 旧插件兼容实现 | 不进入独立包 |
| `.superpowers`、`docs/verification` | 实现过程与验证证据 | 不进入独立包 |

保留旧代码以便追溯与适配；没有删除未提交文件或把历史账本自动转换成新账本。新的安装入口只从 `service/` 构建。

## 成熟项目的参考方式

以下命令来自 2026-12-03 读取的项目官方 README。它们是参考项目的真实安装命令，不是 Taskflow 的已发布命令。

| 项目 | 官方入口 | 采用的做法 |
| --- | --- | --- |
| [OpenAI Codex CLI](https://github.com/openai/codex#readme) | `npm install -g @openai/codex`；也提供 Homebrew | 安装一个 CLI，运行时不要求克隆源码 |
| [Google Gemini CLI](https://github.com/google-gemini/gemini-cli#readme) | `npx @google/gemini-cli` 或 `npm install -g @google/gemini-cli` | 全局安装与临时运行共用 npm 包，版本可固定 |
| [Vercel Skills](https://github.com/vercel-labs/skills#readme) | `npx skills add vercel-labs/agent-skills`；可指定 `--skill` 与 `-a` | 独立的技能安装命令，按宿主选择技能位置 |

Taskflow 采用 npm 分发 CLI、显式 setup 安装 Skill。暂不增加 curl/PowerShell 在线引导器，避免额外维护多平台下载与更新渠道。未来 npm 发布完成后，入口可以简化为 `npm install -g ov-taskflow-service`，再运行 `ov-taskflow setup`。当前 `private: true`，不能将该未来命令当成已可用的安装方式。

## 今天可用的入口

在集成源码根目录：

```powershell
node scripts/install-service.mjs --repo D:/projects/your-project
```

该脚本按锁文件安装构建依赖，构建、打包并通过 npm 全局安装，再调用已安装的 CLI 执行 setup。可以加 `--prefix D:/tools/taskflow` 指定 npm 安装位置，或加 `--skills-dir <宿主扫描的目录>`。需要网络下载 npm 依赖；目录权限使用本机 npm 配置。

分发构建产物时，维护者在 `service/` 构建并 `npm pack`，用户只需：

```powershell
npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz
ov-taskflow setup --repo D:/projects/your-project
```

后续新项目重复运行 setup，无需重复安装 CLI。setup 默认复制到 `<repo>/.agents/skills/`，也可指定宿主支持的位置。它不覆盖不同内容的现有技能，也不自动编辑宿主配置。更新后如果提示冲突，请先保存自定义技能，把冲突的 Taskflow 技能目录移出扫描目录，再重新 setup。

setup 返回的 `mcpConfig` 使用常见的 `mcpServers` JSON 结构，包含 Node 和已安装 CLI 的绝对路径、目标仓库参数。按宿主自己的配置方式填写；使用 TOML 的客户端需要转换为对应格式，不要直接粘贴 JSON。使用临时 npx 缓存安装生成的路径可能随缓存清理失效，长期使用应从正式安装位置运行 setup。

第一次使用需在目标 Git 项目中 `ov-taskflow init`，然后在单独终端运行 `ov-taskflow serve`；服务运行后宿主才能调用 `ov-taskflow mcp --repo <绝对路径>`。新建的 init 默认启用设计、审核、真实检查、验收与合并闸门；可用已有的工作流配置入口调整。setup 不自动初始化项目，避免在未选择后端和检查策略时写入账本。

## 尚待收尾

- 跨平台验收、真实远端故障注入和生产运行验证仍需继续，详见发布说明及验证记录。
- 正式 npm 包发布、版本渠道、签名与升级体验尚未落地。
- 当前接入需手动配置宿主 MCP，并显式运行服务；未实现开机服务和自动修改宿主配置。
- 本轮安装验证覆盖 Windows Node 24/26，不代表已经完成 Linux/macOS 安装验收。
