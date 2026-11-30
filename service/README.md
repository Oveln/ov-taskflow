# ov-taskflow-service

The standalone, cross-platform Taskflow service. One local service owns the coordination ledger
(Git data branch `refs/heads/ov-taskflow`), the version-bound workflow gates, the MCP surface and a
read-only web UI. It does not depend on DSH, Electron or a TypeScript runtime at run time.

## Status

This package currently contains task A1 only:

- the typed contracts: configuration, project/domain model, commands and results, and the
  `TaskBackend` / `GitProjectStore` protocols (`src/contracts/`);
- the CLI skeleton (`src/cli/main.ts`) with `doctor` and explicit "not implemented" failures for
  `init`, `serve`, `mcp`, `status` and `migrate`;
- the repeatable test entry point and build pipeline.

Later tasks add repository transactions (A2), workflow rules (A3), operations (A4), migration (A5),
the local service and web UI (B1–B8) and remote backends (C1–C7).

## Requirements

- Node 24 or 26 (minimum 24.0.0). Node 25 is not claimed as tested and is rejected by `doctor`.
- Git >= 2.31.

Check both with:

```text
ov-taskflow doctor
```

## Development

Install the exact pinned dependencies and the committed lockfile:

```text
pnpm --dir service install
```

Run one or more suites (no Bash globs, no runner pipes):

```text
pnpm --dir service test contracts
pnpm --dir service test contracts cli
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
| `src/cli/main.ts` | `main(argv, io)` entry point and `doctor` checks |
| `test/` | Public test fixtures (`repoFixture`, `unwrap`) and suites |

The development package manager is `pnpm@11.28.5`, declared through the `packageManager` field and
locked by `pnpm-lock.yaml`. A1 installs only the runtime `zod` dependency plus the development
`typescript` and `@types/node` packages; the MCP SDKs, Playwright and esbuild are added by the
tasks (B6 / B7) whose deliverables require them.
