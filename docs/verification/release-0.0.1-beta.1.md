# 0.0.1-beta.1 发布验证

发布日期：2026-12-03。服务包、CLI 和 MCP 版本统一为 `0.0.1-beta.1`；Git 标签为 `v0.0.1-beta.1`。

## 发布检查

本地最终快照回归正在运行，终态结果将在打标签前写入本文。发布不包含本地运行资料、Token、测试临时目录和 `.superpowers` 过程记录。

## CI / CD

[Taskflow service 工作流](../../.github/workflows/taskflow-service.yml) 在服务代码与工作流发生 push / pull_request 变更时触发，也支持手动运行。

- Ubuntu、Windows、macOS × Node 24 / 26：锁定依赖安装、类型检查、构建、完整服务测试、显式远端目标守卫、纯生产依赖验包、已安装包交接、Chromium 只读测试。
- Windows / Git 2.31.0：验证最低 Git 版本上的存储、工作区、检查、交接与发布包。
- CI 使用只读仓库权限，不携带远端故障测试凭据，不自动写入测试 Issue / PR。
- 当前 CD 通过维护者核对版本与测试后，手动上传标签和 GitHub prerelease；尚未接入 npm 自动发布或自动部署服务。

GitHub Actions 是独立的云端验证，不能用本地 Windows 结果代替其运行结果。云端记录见 [Actions](https://github.com/Oveln/ov-taskflow/actions)。

## 边界

预览版仍需独立 B3 复审、Linux/macOS 真实安装验收、真实远端故障注入、生产 CI 签名部署与长期运行验证。云端测试矩阵即使通过，也不等于真实宿主和生产部署验收。
