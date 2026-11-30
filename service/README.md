# ov-taskflow-service

The standalone, cross-platform Taskflow service. One local service owns the coordination ledger
(Git data branch `refs/heads/ov-taskflow`), the version-bound workflow gates, the MCP surface and a
read-only web UI. It does not depend on DSH, Electron or a TypeScript runtime at run time.

## Status

This package currently contains tasks A1 and A2:

- the typed contracts: configuration, project/domain model, commands and results, and the
  `TaskBackend` / `GitProjectStore` protocols (`src/contracts/`);
- transactional Git storage, repository/common-dir identity, local task plans, atomic task creation
  and read-only status/diff projections;
- the CLI (`src/cli/main.ts`) with `doctor`, `init`, `task create` and `status`;
- the repeatable test entry point and build pipeline. `serve`, `mcp` and `migrate` still fail explicitly.

Later tasks add workflow rules (A3), operation recovery (A4), migration (A5),
the local service and web UI (B1–B8) and remote backends (C1–C7).

## Requirements

- Node 24 or 26 (minimum 24.0.0). Node 25 is not claimed as tested and is rejected by `doctor`.
- Git >= 2.31.

Check both with:

```text
ov-taskflow doctor
```

## Local task commands

Run these against a committed local Git repository (or use `--repo <dir>`):

```text
ov-taskflow init --backend local
ov-taskflow task create --title "Example task" --request-id example-1
ov-taskflow status
ov-taskflow status --task 1
```

`init` confirms the valid current branch as the target; detached HEAD requires `--target <branch>`.
The metadata branch is updated through Git objects and CAS without checking it out. If any worktree
has that branch checked out, writes fail. Existing `taskflow-ledger` requires A5 migration. Reuse the
same request id and input to recover a create result without duplicating the task.

The writer identity stays under the Git common-dir; a copied ledger without that local owner
is read-only until explicit handoff. Local status does not create assignments, dispatch agents or run checks.

## Development

Install the exact pinned dependencies and the committed lockfile:

```text
pnpm --dir service install
```

Run one or more suites (no Bash globs, no runner pipes):

```text
pnpm --dir service test contracts
pnpm --dir service test storage local-backend contracts cli
pnpm --dir service test all
pnpm --dir service run typecheck
pnpm --dir service run build
```

`scripts/test.mjs` resolves `test/<suite>.test.ts` by name and runs each file as its own Node
process with inherited stdio, so the run works on hosts whose sandbox denies named-pipe capture by
the default per-file test runner. `scripts/build.mjs` cleans only this package's `dist/` and
compiles `src/` with NodeNext (output: `dist/src/...`, entry point `dist/src/cli/main.js`).

## Source layout

| Path | Responsibility |
| --- | --- |
| `src/contracts/model.ts` | Git object ids, version stamps, entities, operations, transitions |
| `src/contracts/config.ts` | Project configuration schema and `parseConfig` |
| `src/contracts/commands.ts` | `CommandEnvelope`, typed commands, results, queries |
| `src/contracts/backend.ts` | `TaskBackend`, `GitProjectStore`, native DTOs and plans |
| `src/cli/main.ts` | Local operator CLI and `doctor` checks |
| `src/infrastructure/git/` | Bounded argv runner, repository identity, atomic metadata store |
| `src/backends/local/` | Pure local entity plans and same-commit task create |
| `src/application/query.ts` | Read-only status projection and bounded fixed-commit diff |
| `test/` | Public test fixtures (`repoFixture`, `unwrap`) and suites |

The development package manager is `pnpm@11.28.5`, declared through the `packageManager` field and
locked by `pnpm-lock.yaml`. A1 installs only the runtime `zod` dependency plus the development
`typescript` and `@types/node` packages; the MCP SDKs, Playwright and esbuild are added by the
tasks (B6 / B7) whose deliverables require them.
