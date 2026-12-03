# Codex CLI 接入 Taskflow

使用已安装、已登录的 Codex CLI。先在一次性测试仓库用已安装的 `ov-taskflow` 初始化项目并启动服务。

```text
ov-taskflow init --backend local --repo <repo>
ov-taskflow serve --repo <repo>
```

协调者可通过 stdio MCP 查询项目。以下配置将仓库固定到本地测试仓库，可作为一次性 CLI 启动参数使用。

```text
codex -c 'mcp_servers.taskflow.command="ov-taskflow"' -c 'mcp_servers.taskflow.args=["mcp","--repo","<repo>"]'
```

角色会话从协调者取得经服务验证的工作区、绑定的会话和任务范围凭据。角色用 HTTP MCP 连接，宿主把令牌交给 `OV_TASKFLOW_CAPABILITY`，并将该变量从角色的 shell 环境排除。将 `<origin>` 替换为该服务实例的 loopback 地址。

```toml
[mcp_servers.taskflow]
url = "<origin>/mcp"
bearer_token_env_var = "OV_TASKFLOW_CAPABILITY"
required = true

[shell_environment_policy]
exclude = ["OV_TASKFLOW_CAPABILITY"]
```

从角色的已验证工作区启动会话。续接时使用 `codex exec resume <session-id>`，由角色调用 `taskflow_assignment_transition` 确认派发并调用 `taskflow_context` 读取当前上下文。使用派发包中的凭据，保留原 `requestId` 和 `expectedVersion` 重放同一请求。角色技能位于发布包的 `skills/`，按岗位选择 `taskflow-design`、`taskflow-implement` 或 `taskflow-review`。

从服务源码构建后可运行 `node scripts/verify-codex-harness.mjs <receipt.json>`。该脚本用合成任务验证启动、同一会话续接、MCP 确认、上下文读取和设计回交。
