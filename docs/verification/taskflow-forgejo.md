# Taskflow 远端平台验收

GitHub 和 Forgejo 使用独立适配器。受控测试仓库曾实际完成 Issue 创建和更新、分支及 PR 发布、CI 观察、签名检出证明、审批合并和 Issue 关闭。以下矩阵区分真实平台观察、模拟故障和待验收行为。原始演练范围见[续接记录](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/continuation-2026-12-02.md)。

| 场景 | GitHub | Forgejo |
| --- | --- | --- |
| 原生 Issue、PR 和 CI | 真实测试仓库验证 | 真实测试实例验证 |
| 已批准来源的 CI 检出证明 | 真实运行和夹具 Ed25519 签名 | 真实运行和夹具 Ed25519 签名 |
| 推送或请求成功、回执丢失后恢复 | 本地 Git 或 HTTP 夹具覆盖，需补真实故障注入 | 本地 Git 或 HTTP 夹具覆盖，需补真实故障注入 |
| 目标条件写 | 适配器不声明原子目标门禁 | 适配器不声明原子目标门禁 |
| 队列与分支保护 | 仍需实例验收 | 仍需实例验收 |
| 实例契约 | GitHub.com 适配器 | 已观察到实例版本 `16.0.6+gitea-1.22.0`，观察脚本另记录运行时 OpenAPI 摘要 |

2026 年 12 月 3 日，隔离候选的观察入口在两个真实专用仓库分别核对了 Issue #3 与 PR #4。两处对象当时均为 open。这批只读回执记录本次观察的对象和 OID，早前的合并和关闭回执覆盖专用仓库内的其他对象。见 [GitHub 观察](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/c5-observe-20261203-084811/github-observation.json) 与 [Forgejo 观察及契约摘要](../../.superpowers/sdd/2026-11-30-taskflow-service-implementation/c5-observe-20261203-084811/forgejo-observation.json)。

同日，显式目标入口应用到当前集成工作树后，Windows Node 24.23 和 Node 26.14 分别再次访问这两个固定专用仓库，只做读取和身份 / 状态 / OID 核对。两次运行都观测到 Issue #3 和 PR #4 为 open。四份新增回执为 `integration-github-node24-20261203.json`、`integration-forgejo-node24-20261203.json`、`integration-github-node26-20261203.json`、`integration-forgejo-node26-20261203.json`，均位于同一验收目录。

当前集成工作树中的 C5 观察入口尚未提交，命令为 `pnpm --dir service run test:integration -- forgejo` 或 `github`。它需要显式设置 `OV_TASKFLOW_INTEGRATION_TARGET` 指向一次性测试目标的 JSON 文件。缺少目标时会输出 `not-run` 和 `test_target_required`，以退出码 2 结束。不会从默认 origin、已登录账号或环境中的仓库名选择目标。

```json
{
  "purpose": "dedicated-taskflow-test",
  "provider": "forgejo",
  "baseUrl": "https://forgejo.example.invalid",
  "owner": "fixture-owner",
  "repository": "fixture-repo",
  "credentialRef": "git-credential",
  "issue": { "id": "1001", "number": 1, "state": "closed" },
  "pullRequest": {
    "id": "1002",
    "number": 2,
    "state": "merged",
    "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "base": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }
}
```

将示例值替换为已授权的专用仓库和已知对象。GitHub 省略 `baseUrl`，使用 `gh` 或 `git-credential`；Forgejo 只接受配置好的 HTTPS 地址和 `git-credential`。不要在 JSON 中填写令牌。可将 `OV_TASKFLOW_INTEGRATION_RECEIPT` 指向新的回执文件。当前入口只读取原生对象并核对状态、身份和 OID。回执保留契约与能力，不保存 Issue 正文、PR 标题或凭据。真实故障注入、实例保护和队列验收仍是单独的交付门。
