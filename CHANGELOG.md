# 发布记录

## 0.0.1-beta.1 — 2026-12-03

首次 GitHub beta 分发：独立 CLI + 五个同版本 Skill，通过 MCP 连接本地服务。

- CLI 包 `ov-taskflow-service`，命令 `ov-taskflow`；支持源码安装入口和预构建 tarball。
- Git 数据分支持久化、幂等请求、操作回执、独占写入与显式所有权交接。
- 设计、实施、审核、检查、验收与精确目标合并；反馈续接与版本变化失效处理。
- local、GitHub、Forgejo 后端；原生 Issue / PR 绑定、交付发布、CI 观察与签名 checkout 证据。
- HTTP / stdio MCP、只读网页；受信任协调者模式及派发前 Token、真实会话绑定、取消/失败后的持久拒绝访问。

### 验证与限制

Windows Node 24.23.0 / 26.14.0 上已完成安装、setup、类型检查及角色派发针对性测试；纯生产依赖安装的包已验证 CLI、五个 Skill、HTTP、stdio 和只读网页。真实 Codex 在本地合成夹具中完成设计重新批准、同会话修复、独立审核、验收、合并与重启回放。具体历史范围见 [验证索引](docs/verification/taskflow-current-architecture.md)。最终发布快照的检查结果见 [发布验证记录](docs/verification/release-0.0.1-beta.1.md)。

这是预览版：Linux/macOS 验收、独立 B3 复审、真实远端故障注入、生产 CI 签名部署与长期运行验证仍待完成。GitHub Actions 配置提供后续平台矩阵验证，不应将尚未执行的 CI 当作通过证据。协调者持有角色 Token，角色隔离依赖 Skill 约束；用户决定仍为 operator-attested。旧账本自动迁移、npm registry 发布、系统服务安装与自动宿主配置尚未提供。

### 安装

下载本 Release 的 `.tgz` 和 `SHA256SUMS.txt`，校验后：

```text
npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz
ov-taskflow setup --repo /absolute/path/to/project
```

后端初始化、MCP 连接与流程图见 [首次使用](docs/getting-started.md)。
