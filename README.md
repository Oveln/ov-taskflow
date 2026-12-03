# ov-taskflow

通过 CLI 和 Skill 编排设计、实施、审核、检查、验收与合并。独立服务维护 Git 数据分支上的工作流状态，通过 MCP 连接 AI 工具，并提供只读看板。

## 安装与开始

需要 Node **24 或 26**、附带的 npm，以及 Git **2.31+**。当前版本为 **0.0.1-beta.1**，通过 [GitHub Releases](https://github.com/Oveln/ov-taskflow/releases/tag/v0.0.1-beta.1) 分发，尚未发布到 npm。

下载 Release 中的 `ov-taskflow-service-0.0.1-beta.1.tgz`，执行：

```powershell
npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz
ov-taskflow setup --repo D:/projects/your-project
```

也可以在包含 `service/` 的源码目录执行：

```powershell
node scripts/install-service.mjs --repo D:/projects/your-project
```

macOS/Linux 使用相同的命令，将项目路径换成 `/path/to/your-project`。

这个入口安装锁定的构建依赖、构建并打包 CLI、通过 npm 安装到全局位置，然后在目标项目的 `.agents/skills/` 中安装 `taskflow` 入口及配套角色 Skill。可用 `--prefix <目录>` 指定 npm 安装位置，或用 `--skills-dir <目录>` 指定宿主扫描的技能目录。自定义 prefix 的可执行目录需加入 PATH；安装输出也会提供不依赖 PATH 的调用路径。

安装之后，在目标 Git 仓库执行：

```powershell
ov-taskflow doctor
ov-taskflow init
ov-taskflow serve
```

`serve` 保持在一个终端运行。按安装输出中的 `mcpConfig` 配置宿主的 MCP 连接，然后在 AI 工具里使用 `taskflow` Skill：例如“用 taskflow 推进这个项目，先整理任务和验收标准”。宿主需支持 Skill 与 MCP；真正的 agent 派发还依赖它的 Harness 能力。

已有 CLI 时，新项目只需 `ov-taskflow setup --repo <项目目录>`。该命令只安装技能并输出配置，不创建工作流账本、不启动服务、不改宿主配置。相同内容可重复安装；发现已有技能内容不同会停止，保留用户修改。

也可从构建好的 `.tgz` 安装：

```powershell
npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz
ov-taskflow setup --repo D:/projects/your-project
```

这是预览版。安装验证不代表所有平台和生产场景已验收。详见[首次使用、后端配置和流程图](docs/getting-started.md)、[发布说明](CHANGELOG.md)、[安装方案与同类工具参考](docs/installation.md)以及[验证记录](docs/verification/taskflow-current-architecture.md)。

## 代码入口

| 位置 | 职责 |
| --- | --- |
| `service/` | 独立 CLI、工作流服务、MCP、只读网页与正式 Skill 的主实现 |
| `service/src/cli/` | 命令行、setup 安装器与客户端 |
| `service/skills/taskflow/` | 用户使用的统一 Skill 入口 |
| `service/skills/taskflow-{coordinator,design,implement,review}/` | 角色指令和工具 schema |
| `adapters/dsh/` | DSH 宿主适配，不是独立 CLI 的运行依赖 |
| 根目录 `lib/`、`client.js`、`cordis.patch.yml`、`skills/` | 旧 DSH 插件及兼容代码，见[旧版说明](docs/legacy-dsh.md) |
| `docs/verification/` | 架构、验证范围、未完成项与证据索引 |

独立包文档见 [service/README.md](service/README.md)。根目录的旧 `package.json` 是 DSH 包描述；打包独立 CLI 使用 `service/package.json`。不要从根目录直接 `npm pack` 来发行独立版。
