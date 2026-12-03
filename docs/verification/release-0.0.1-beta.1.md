# 0.0.1-beta.1 发布验证

发布日期：2026-12-03。服务包、CLI 和 MCP 版本统一为 `0.0.1-beta.1`；Git 标签为 `v0.0.1-beta.1`。

## 发布检查

初次全量回归对应提交 `fbddd83570a112980e5f76ca778c637d5eeff54a`。云端最低 Git 任务发现深层 Windows 工作区创建缺少长路径配置，修复提交为 `5cbde4c73f7c4ef80349f97fa16839bc543eea8c`；最终服务目录 Git tree 为 `d3b7915accc3f38aa434e1a2a0f3789b2e349693`。后续发布记录更新只涉及仓库文档，不改动已验证的服务目录。

| 环境 / 检查 | 结果 |
| --- | --- |
| Windows Node 24.23.0 类型检查与构建 | 通过 |
| Windows Node 24.23.0 初次全量服务测试（41 文件） | 308 项：307 通过、1 项因文件系统大小写跳过、0 失败 |
| Windows Node 26.14.0 类型检查、CLI / setup / dispatch | 17/17 通过 |
| Windows Node 26.14.0 只读 Chromium 测试 | 7/7 通过 |
| Windows Node 26.14.0 旧插件兼容回归、显式远端目标守卫 | 分别 95/95、3/3 通过 |
| 最终快照 Windows Node 24.23.0 / Git 2.31.0 | 类型检查通过；checks / workspaces 完整套件 48/48 通过，包含关闭用户 longpaths 配置时的深层目录创建与原工作区重开 |
| 最终快照 Windows Node 26.14.0 生产依赖验包 | 通过：202 文件、五个 Skill、setup、HTTP、stdio、只读网页与浏览器写入拒绝 |
| 实际 beta tarball 的纯安装交接验证 | 最终制品通过：缺失提交、缺失制品、损坏制品均拒绝；接收方正常写入 |

发布不包含本地运行资料、Token、测试临时目录和 `.superpowers` 过程记录。历史 Harness 验证与本次固定服务快照的回归分开记录，不能互相替代。

## 制品

- 文件：`ov-taskflow-service-0.0.1-beta.1.tgz`
- SHA-256：`fa530791f99d17354bfce48a8b34ce5153d0939aa8660adb66f83658d47247e4`
- 依赖：随源码提交的 pnpm lockfile；生产包不包含源码、测试、node_modules 或 DSH 运行依赖。
- 安装命令与后端设置见 [首次使用](../getting-started.md)。

## CI / CD

[Taskflow service 工作流](../../.github/workflows/taskflow-service.yml) 在服务代码与工作流发生 push / pull_request 变更时触发，也支持手动运行。

- Ubuntu、Windows、macOS × Node 24 / 26：锁定依赖安装、类型检查、构建、完整服务测试、显式远端目标守卫、纯生产依赖验包、已安装包交接、Chromium 只读测试。
- Windows / Git 2.31.0：验证最低 Git 版本上的存储、工作区、检查、交接与发布包。
- CI 使用只读仓库权限，不携带远端故障测试凭据，不自动写入测试 Issue / PR。
- 当前 CD 通过维护者核对版本与测试后，手动上传标签和 GitHub prerelease；尚未接入 npm 自动发布或自动部署服务。

GitHub Actions 是独立的云端验证，不能用本地 Windows 结果代替其运行结果。云端记录见 [Actions](https://github.com/Oveln/ov-taskflow/actions)。

首次运行 [47093157084](https://github.com/Oveln/ov-taskflow/actions/runs/47093157084) 揭示 Git 2.31 长路径创建问题。修复后使用 [47094930992](https://github.com/Oveln/ov-taskflow/actions/runs/47094930992) 对最终服务快照重新执行完整矩阵。

截至 2026-12-03 19:29（Asia/Shanghai）发布核对：Ubuntu / Node 24、26，macOS / Node 24、26，以及 Windows / Git 2.31.0 五项任务全部通过；Windows / Node 24、26 的完整云端回归仍在运行，尚无终态。本 beta 依照上述已验证范围发布，不宣称云端矩阵全绿；后续结果以该运行链接为准。最终标签提交仅补充文档，并使用 `[skip ci]` 避免同一服务 tree 因文档与标签重复执行矩阵。

## 边界

预览版仍需独立 B3 复审、Linux/macOS 真实安装验收、真实远端故障注入、生产 CI 签名部署与长期运行验证。云端测试矩阵即使通过，也不等于真实宿主和生产部署验收。
