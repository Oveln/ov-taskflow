# Ledger

## 存储

孤儿分支 `refs/heads/taskflow-ledger`，单文件 `ledger.json`。

选孤儿分支而不是工作区文件：每个 worktree 都是仓库的一份检出，放工作区就有 N 份副本互相冲突。孤儿分支只有一份，所有 worktree 共用同一个 common gitdir，任一 worktree 写的 ref 其他立即可见。

选 `refs/heads/` 而不是自定义命名空间：`git clone` 自动带、push/fetch 零配置。代价是 `git branch` 里多一行。

## 写入协议

每次写 = 一次 commit，走 plumbing，全程不碰工作区：

```
blob   = git hash-object -w --stdin          # 内容从 stdin，不落盘
tree   = GIT_INDEX_FILE=<.git 内临时文件> git read-tree --empty
         git update-index --add --cacheinfo 100644,<blob>,ledger.json
         git write-tree
commit = git commit-tree <tree> [-p <old>] -m "<message>"
ref    = git update-ref refs/heads/taskflow-ledger <new> <old>
```

`update-ref` 带 old 值是 CAS：并发第二写者退出码 128 被拒。脚本重读、重放、重试，最多 5 次。

协调者是 ledger 的唯一写者。子 agent 不写 ledger，它们通过返回消息汇报，由协调者落账。

## 格式

```json
{
  "version": 1,
  "repo": "/abs/path/to/base",
  "backend": "local",
  "created": "2026-11-23T21:20:00.000Z",
  "updated": "2026-11-23T21:20:00.000Z",
  "tasks": [
    {
      "id": 1,
      "title": "登录重试",
      "status": "review",
      "round": 1,
      "design_round": 0,
      "worktree": "/abs/.../wt/task-1",
      "branch": "agent/task-1-login-retry",
      "base": "3f2a1c9",
      "head": "8b41d02",
      "issue": null,
      "pr": null,
      "design": "/abs/.../design/task-1.md",
      "agent": "implementer-1",
      "review": [
        { "name": "reviewer-a", "verdict": "REQUEST_CHANGES", "findings": 2 },
        { "name": "reviewer-b", "verdict": "APPROVE", "findings": 0 }
      ],
      "ci": "n/a",
      "instance": null,
      "depends_on": []
    }
  ],
  "journal": [
    { "at": "2026-11-23T20:40:00.000Z", "task": 1, "note": "打回——重试次数硬编码" }
  ]
}
```

字段说明：

| 字段 | 含义 |
|---|---|
| `status` | 状态机当前状态 |
| `round` | 修复轮次，从 `review`/`ci`/`ready` 退回 `implement` 时自增 |
| `design_round` | 设计轮次，从 `design-review` 退回 `design` 时自增 |
| `base` | 分支基点（merge-base 短 SHA） |
| `head` | 当前分支头（7 位短 SHA），每轮修复后更新 |
| `issue` / `pr` | forgejo/github 模式下的远端编号，local 模式为 null |
| `ci` | `n/a`（local） / `pending` / `pass` / `fail` |
| `instance` | 合入前实例的访问地址 |

`review` 数组用 `taskflow review` 维护，不要手改：

```bash
taskflow review 1 --name reviewer-a --verdict REQUEST_CHANGES --findings 2
taskflow review 1 --name reviewer-b --verdict APPROVE --findings 0
```

同名会覆盖，所以修复轮重审时直接再调一次即可。

## 状态机

```
todo          → design | blocked
design        → design-review | blocked
design-review → implement | design | blocked
implement     → review | blocked
review        → ci | ready | implement | blocked
ci            → ready | implement | blocked
ready         → done | implement | blocked
done          → （终态）
blocked       → 任意
```

`taskflow task set` 强制校验。非法转移退出码 1 并说明允许的目标。

`backend=local` 时没有 `ci` 阶段：`review` 直接转 `ready`，转 `ci` 会被拒。

## 恢复

上下文被压缩后：

```bash
taskflow task list
taskflow doctor
```

`doctor` 检查：git 可用、在仓库内、ledger ref 存在、ledger 可解析、状态合法、worktree 路径存在。

以 ledger 为准重建在途状态。**不要凭记忆重派**——会造成同写域双 agent 冲突。

`doctor` 报 worktree 缺失时，先确认该任务是否真的在途（`status` 不是 `done`），再决定重建还是标记 `blocked`。

## 并发

正常单写者场景不该出现 CAS 失败。连续失败 5 次说明有第二个写者——停止，报用户。

可能的原因：两个协调者会话同时操作同一仓库；某个子 agent 被误授权跑 `taskflow` 命令。

## 清理

任务 `done` 后：

```bash
git -C <repo> worktree remove <repo>-agents/wt/task-<N>
git -C <repo> branch -d agent/task-<N>-<slug>
```

ledger 里的任务记录保留，作为历史。需要归档时手工编辑 `tasks` 数组——但那是唯一允许手改的场景，且必须在 `journal` 里记一笔。
