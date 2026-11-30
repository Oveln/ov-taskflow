# ov-taskflow-service

The standalone, cross-platform Taskflow service. One local service owns the coordination ledger
(Git data branch `refs/heads/ov-taskflow`), the version-bound workflow gates, the MCP surface and a
read-only web UI. It does not depend on DSH, Electron or a TypeScript runtime at run time.

## Status

This package currently delivers tasks A1–A5:

- the typed contracts: configuration, project/domain model, commands and results, and the
  `TaskBackend` / `GitProjectStore` protocols (`src/contracts/`);
- transactional Git storage, repository/common-dir identity, local task plans, atomic task creation
  and read-only status/diff projections (A1–A2);
- pure workflow, review and decision gates (A3);
- the persistent operation journal with claim, receipt and uncertain-result recovery (A4);
- final-ledger handover: manifest export/accept, complete-chain and tree validation, owner CAS,
  read-only stale clones and guarded rollback (A5);
- the CLI (`src/cli/main.ts`) with `doctor`, `init`, `task create`, `status`,
  `transfer --export`, `transfer --accept` and `recover`. `migrate` explicitly reports that
  legacy migration is unsupported in this Beta; `serve` and `mcp` still fail explicitly.

Later tasks add the local service and web UI (B1–B8) and remote backends (C1–C7).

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
has `refs/heads/ov-taskflow` checked out, writes fail with `metadata_branch_checked_out`; detach
HEAD before mutating. `refs/heads/taskflow-ledger` is ignored in this Beta: `migrate` reports
`legacy_migration_unsupported` and never converts or modifies the old ref. Reuse the same request
id and input to recover a create result without duplicating the task.

The writer identity stays under the Git common-dir; a copied ledger without that local owner is
read-only until explicit handover. Local status does not create assignments, dispatch agents or run
checks.

## Final-ledger handover

The old writer must stop, then export the authoritative final tip:

```text
ov-taskflow transfer --export --out handover.json [--repo <dir>]
```

The receiver must already have the complete final ledger at `refs/heads/ov-taskflow` and at the
exact `finalTip` recorded in the manifest (for example by fetching that ref or cloning with
`-b ov-taskflow`), then detach HEAD with `git switch --detach` so the metadata branch is not
checked out. Then:

```text
ov-taskflow transfer --accept handover.json --repo <dir>
```

Acceptance validates the complete commit chain, every artifact hash and byte count, the authoritative
ref, the final-tip owner marker and the exact operation / non-terminal set. It then publishes one
owner-change commit with an old-OID compare-and-swap and only afterwards writes the local owner
identity. A clone without the final tip, a shallow clone, or a manifest with a missing, duplicated or
unknown artifact/operation gets `final_ledger_required` and stays read-only; there is no force
takeover.

Acceptance is crash-recoverable. A pending record is written before the ref CAS and replaced with the
accepted record after the owner identity is written. If the process stops between those steps,
`recover` reports `handover_pending` with `finalTip` and `handoverTip`; re-running
`transfer --accept` with the same manifest resumes the ownership claim instead of refusing it.
`recover` is read-only and reports `ready`, `final_ledger_required`, `needs_reconciliation` or
`handover_pending`.

Handover currently transports metadata only (`refs/heads/ov-taskflow`). Before the receiver writes,
also transport the protected code refs under `refs/ov-taskflow/**` and their reachable objects from
the source repository. A successful metadata handover receipt does not prove those code objects
are available; missing objects prevent later publication.

Rollback after an external platform effect reports `needs_reconciliation` and never claims that
effect was undone. Only a ledger with no observed external effect can release local ownership back to
the frozen `finalTip`.

## Development

Install the exact pinned dependencies and the committed lockfile:

```text
pnpm --dir service install
```

Run one or more suites (no Bash globs, no runner pipes):

```text
pnpm --dir service test contracts
pnpm --dir service test storage local-backend contracts cli
pnpm --dir service test handover cli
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
| `src/cli/main.ts` | Local operator CLI, doctor checks and handover commands |
| `src/infrastructure/git/` | Bounded argv runner, repository identity, atomic metadata store |
| `src/backends/local/` | Pure local entity plans and same-commit task create |
| `src/application/query.ts` | Read-only status projection and bounded fixed-commit diff |
| `src/migration/handover.ts` | Final-ledger manifest, validation, owner CAS and crash recovery |
| `test/` | Public test fixtures (`repoFixture`, `unwrap`) and suites |

The development package manager is `pnpm@11.28.5`, declared through the `packageManager` field and
locked by `pnpm-lock.yaml`. A1 installs only the runtime `zod` dependency plus the development
`typescript` and `@types/node` packages; the MCP SDKs, Playwright and esbuild are added by the
tasks (B6 / B7) whose deliverables require them.
