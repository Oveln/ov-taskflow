# 角色与派单模板

## 角色表

| preset | 角色 | 工具 | 工作目录 | 写权限 |
|---|---|---|---|---|
| `taskflow-lead` | 协调 | fs 读、search、pwsh、skill、subagent×N、subagent-control、todo | 基础仓 | 无 |
| `taskflow-design` | 设计 | fs 读+写、search | detached worktree @ base | 只有 `.taskflow/design.md` |
| `taskflow-implement` | 实施 | fs 读+写+edit、search、pwsh、todo | 任务 worktree（自有分支） | 全量 |
| `taskflow-review` | 审核 | fs 读、search、pwsh | detached worktree @ head | 无 |

设计和审核跑在 detached 检出上：写下的东西在 worktree 删除时一并丢弃，结构上不可能把未审代码塞进分支。

## 派单模板

### 设计

```
你是设计者。任务：<标题>

验收标准：
<逐条>

涉及文件（预估）：
<列表>

工作目录：<detached worktree 路径>
设计文档写到：<该目录>/.taskflow/design.md

要求：
- 先读相关代码，确认现状，不要凭猜测设计
- 设计文档必须包含：目标与验收标准、改动范围（具体文件）、接口与数据流变化、
  边界情况与失败模式、测试点清单、待用户拍板项
- 不写实现代码，不修改任何源码
- 完成后回复：设计文档路径 + 关键决策清单 + 待拍板项
```

### 实施

```
你是实施者。任务：<标题>

设计文档：
<全文或路径>

验收标准：
<逐条>

工作目录：<任务 worktree 路径>
分支：<branch>

构建缓存策略：
<见下方「缓存共享」>

要求：
- 按设计实现，不擅自扩大范围
- 设计有疑问就停下来报告，不要猜
- 完成后提交到当前分支
- 回复格式：
  STATUS: DONE | BLOCKED
  COMMITS: <sha7 列表>
  TESTS: <实际跑过的命令和结果，没跑写 none>
  CONCERNS: <需要协调者知道的事，没有写 none>

被打回时：按 findings 逐条改，改完重新提交并重发报告。
```

### 审核

```
你是审核者。任务：<标题>

验收标准：
<逐条>

设计文档：
<全文>

diff：
<git diff base...head 的输出>

工作目录：<detached worktree 路径>
head: <sha7>

要求：
- 首行必须是 VERDICT: APPROVE 或 VERDICT: REQUEST_CHANGES
- 之后每条问题一行，以 - [Critical] / - [Important] / - [Minor] 开头，
  写明文件、行号、问题、建议
- 审查维度：规格符合性（对照验收标准逐条）、代码质量、设计符合性
  （逐节对照设计文档）、测试是否真的覆盖了声称的行为
- 范围外的改进建议单独放在「备注」节，不要用 findings 格式
- 不改代码。你运行在 detached 检出上，任何写入都会丢弃
```

## 缓存共享

worktree 之间不共享构建缓存——每个检出是独立目录，`node_modules`、`target/`、`.venv`、`__pycache__`、`.gradle` 各自一份。并行 N 个任务就有 N 份依赖。

**协调者必须在派发实施前判断技术栈并写进任务书。**

| 技术栈 | 判断依据 | 做法 |
|---|---|---|
| Node / pnpm | `pnpm-lock.yaml` | `pnpm config set store-dir <共享路径>`；`node_modules` 仍独立但硬链接到同一 store |
| Node / npm | `package-lock.json` | `npm config set cache <共享路径>`；`node_modules` 无法共享 |
| Node / yarn | `yarn.lock` | `yarn config set cache-folder <共享路径>` |
| Python / uv | `uv.lock` | `UV_CACHE_DIR=<共享路径>`；`.venv` 不能共享 |
| Python / pip | `requirements.txt` | `PIP_CACHE_DIR=<共享路径>` |
| Rust | `Cargo.toml` | `CARGO_TARGET_DIR=<共享路径>`，可跨 worktree 复用编译产物 |
| Go | `go.mod` | `GOMODCACHE`、`GOCACHE` 默认已在用户目录，天然共享 |
| Java / Gradle | `build.gradle` | `GRADLE_USER_HOME=<共享路径>` |
| Java / Maven | `pom.xml` | `-Dmaven.repo.local=<共享路径>` |
| .NET | `*.csproj` | `NUGET_PACKAGES=<共享路径>` |

共享路径建议放 `<repo>-agents/cache/<类型>/`，与 worktree 同级，清理时一起删。

**注意**：`CARGO_TARGET_DIR` 共享会让并行构建争锁，Rust 项目建议每个 worktree 独立 target，或串行构建。

## 并行上限

默认 4 个任务同时推进。用户可调。

派发时在同一条消息里发多个 subagent 调用，不要串行等待。等待期间不插入其他操作。

## 依赖

`depends_on` 指向的任务未达 `done` 时不派发。依赖完成后自动补位。

涉及文件大面积重叠的任务应合并成一个，或声明依赖串行——不靠冲突循环兜底。
