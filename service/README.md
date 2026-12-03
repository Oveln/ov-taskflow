# ov-taskflow-service

The standalone, cross-platform Taskflow service. One local service owns the coordination ledger
(Git data branch `refs/heads/ov-taskflow`), the version-bound workflow gates, the MCP surface and a
read-only web UI. It does not depend on DSH, Electron or a TypeScript runtime at run time.

## Install and connect

Version **0.0.1-beta.1** is distributed through [GitHub Releases](https://github.com/Oveln/ov-taskflow/releases/tag/v0.0.1-beta.1), not the npm registry. Download the `.tgz` asset and install it with the command below. From a source checkout root, you can also run:

```text
node scripts/install-service.mjs --repo /absolute/path/to/project
```

The source installer builds and installs the CLI, then runs `ov-taskflow setup`. A prebuilt
tarball can instead be installed with `npm install --global ./ov-taskflow-service-0.0.1-beta.1.tgz`.
Then run `ov-taskflow setup --repo /absolute/path/to/project`.

`setup` checks Node/Git, copies the `taskflow` entry skill and four companion role skills into
`<project>/.agents/skills/`, and prints MCP connection configuration. Use `--skills-dir` for
another host's skill directory. Identical files are left unchanged; conflicting files are
preserved and cause installation to stop. No host configuration or project ledger is modified.

In the target Git project, run `ov-taskflow init`, then keep `ov-taskflow serve` running in a
separate terminal. Register the printed MCP connection using the host's configuration format
and invoke the `taskflow` skill. MCP connects to the running service; the host Harness must
supply actual agent dispatch/continuation. See the [getting started guide](https://github.com/Oveln/ov-taskflow/blob/v0.0.1-beta.1/docs/getting-started.md) and [installation and code map](https://github.com/Oveln/ov-taskflow/blob/v0.0.1-beta.1/docs/installation.md).

## Status

The implementation includes the following components. Full product acceptance remains open while
remote mutation workflows and real Harness verification are completed.

- the typed contracts: configuration, project/domain model, commands and results, and the
  `TaskBackend` / `GitProjectStore` protocols (`src/contracts/`);
- transactional Git storage, repository/common-dir identity, local task plans, atomic task creation
  and read-only status/diff projections (A1–A2);
- pure workflow, review and decision gates (A3);
- the persistent operation journal with claim, receipt and uncertain-result recovery (A4);
- final-ledger handover: manifest export/accept, complete-chain and tree validation, owner CAS,
  read-only stale clones and guarded rollback (A5);
- persistent role workspaces, scoped assignment credentials, feedback continuation, actual local
  process checks, artifact-bound acceptance and exact-target approved local merges
- a loopback service shared by linked worktrees, HTTP and stdio MCP transports, a read-only web
  board, and packaged coordinator/design/implementation/review skills
- the CLI (`src/cli/main.ts`) with `setup`, `doctor`, `init`, `task create`, `status`, `serve`, `web`, `mcp`,
  `transfer --export`, `transfer --accept`, `recover` and `recover --service`
- GitHub and Forgejo discovery, managed Issue creation and explicit adoption through the service. Native IDs and display
  numbers are distinct, and PR observations preserve fork repository/ref/OID identity. The ledger
  stores managed bindings; the provider owns Issue and PR state. Taskflow publishes the frozen
  delivery branch and PR, and reads native check executions at the exact published revision.

Local fixtures exercise the complete design-to-merge path. Real Codex and DeepSeek Harness
sessions have submitted designs, and a real DeepSeek Harness implementation session has resumed
for feedback. Dedicated GitHub and Forgejo repositories have completed synthetic Taskflow
Issue/PR/CI loops. Real Codex sessions have also completed a synthetic local design/reapproval,
same-session repair, independent review, acceptance and merge/restart fixture. These fixtures do
not establish production readiness. Production CI signing deployment, remote fault injection,
independent B3 review and Linux/macOS acceptance remain open. `migrate` is unavailable in this Beta.

## Coordinator trust and role credentials

Taskflow trusts the coordinator to arrange real subagents and distribute service-generated
role Tokens. The coordinator Skill governs this authority: use the coordinator connection
for coordination, let each role acknowledge and submit its own work, and record user decisions
from actual authorization with source evidence. This mode does not cryptographically prevent
the coordinator from using a role Token it possesses.

For a new subagent, prepare the assignment with `sessionRef: null` before creating it. The
service returns the one-time Token and verified workspace. Create the actual Harness session,
then call `taskflow_assignment_transition` with `action: "bind_session"` on the coordinator
connection using the actual session reference. The binding is immutable, coordinator-attested,
and does not acknowledge the assignment or upgrade provenance. The role uses its dedicated
connection to acknowledge and submit. Existing sessions may be specified at preparation.

If creation fails or a one-time Token is lost without a usable connection, cancel the orphaned
assignment with its real reason before preparing a replacement. Cancelled/failed assignments
are denied authentication, including read access, based on the durable ledger; their credentials
are revoked when presented. This remains effective after daemon restart. Cancellation does not
kill host processes. See the packaged coordinator Skill's delegation reference for recovery.

## Requirements

- Node 24 or 26 (minimum 24.0.0). Node 25 is not claimed as tested and is rejected by `doctor`.
- Git >= 2.31.

Check both with:

```text
ov-taskflow doctor
```

## Remote Issue creation, discovery and adoption

Initialize an existing local Git repository for a specific remote test repository:

```text
ov-taskflow init --backend github --owner OWNER --repository REPOSITORY --target main
ov-taskflow init --backend forgejo --base-url https://forgejo.example --owner OWNER --repository REPOSITORY --target main
```

GitHub defaults to the local `gh` login. Forgejo uses the local Git credential helper for the
configured HTTPS host. GitHub also accepts `--credential-ref git-credential`. Authenticate the
local helper before use. The project ledger stores the helper reference.

`taskflow_task_create` and `ov-taskflow task create` create an Issue in the configured
remote repository. Use a stable request ID. The service records the intent before sending the
request. It verifies the Issue identity and marker before registering the managed task. If the
result has status `uncertain`, repeat the original request with the same ID and inputs to
inspect the provider without sending a second create.

`taskflow_task_update` edits the title or body of a managed native Issue. Pass the current
task stamp and include the fields to change. GitHub and Forgejo use a fresh provider revision
check before PATCH. Their adapters report the guard as `refresh-only` because the provider can
accept another edit between the read and the PATCH. If the result is uncertain, replay the
same request to verify the desired title and body. A confirmed change advances the
requirements version and invalidates the affected workflow evidence.

Use `taskflow_discover` with coordinator project scope to obtain the exact native Issue identity,
then send it to `taskflow_task_adopt` with a stable request ID. An optional PR binding requires the
exact PR identity and the same configured target branch and base. A repeated request uses the
original ledger receipt. `taskflow_tasks` lists managed bindings with cached native observations
when available, and `taskflow_status` refreshes an individual Issue. Offline observations are
marked stale. Use the returned operation ID with `taskflow_operation` to inspect its persisted
receipt and history, including when the provider is unreachable. `taskflow_delivery_publish`
accepts the current stamp of a managed task with a frozen delivery, records the operation, and
publishes the captured OID to its managed branch. Replay the same request ID after interruption.

Managed open Issues use the bound-role workflow for design submission and approval, implementation
delivery, and review. Taskflow freezes delivery from the scoped Git worktree. If a native Issue's
title or body changes, run `taskflow_task_sync` against its current ledger stamp before continuing.
Synchronization updates the requirements version and preserves old evidence as history.
Run `taskflow_pull_request_publish` after the push is confirmed. It records an independent
publication intent, then associates the verified native PR in the same transaction as its
receipt. Replay the original ID after an interrupted response.

### Remote merge and Issue closure

Set `workflow.nativeMerge` to a method (`merge` or `squash`) and a `targetGuard`.
For a new project, pass a JSON file containing the workflow policy to `init --workflow-config`.
The current GitHub and Forgejo adapters support `refresh-only`. Taskflow refreshes the
approved target tip immediately before the write and sends an expected source SHA to the
provider. Choose `atomic` to require a provider-enforced target condition. Both current
adapters refuse that policy. With `refresh-only`, an intervening target update can still
affect the provider write. Taskflow then withholds confirmation if the resulting commit
does not match the approved parents.

Use `taskflow_merge_prepare` after review, checks and any required acceptance. Record
explicit user approval with the returned `nativeMergeTargetHash`, then use the updated
stamp and decision request ID with `taskflow_merge_run`. Taskflow rechecks native CI
executions before sending the merge. It verifies the resulting PR and commit, including the
approved parent IDs and the operation marker. Replay the original envelope after an
interruption to inspect the same operation. A separate `taskflow_control` request with
`action: "request_close"` closes the Issue after a verified merge of the current delivery.
An interrupted close request reconciles the Issue state independently of the merge.

### Remote CI evidence

Configure a remote check in `workflow.checks` with `source: "remote"` and a `requirement`
that pins the provider instance, project, job name, trusted source and revision kind.
Set `trigger` to an event such as `pull_request` when the same workflow also runs on pushes.
Use `check-run` with a GitHub App ID and Actions workflow ID, or `actions-job` with a
Forgejo trigger actor ID and workflow filename. The optional `checkoutKey` is the base64url
encoding of an Ed25519 DER SubjectPublicKeyInfo public key. A check without a configured
checkout key can be observed but cannot satisfy the gate.

Call `taskflow_check_sync` with the current version, revision ID, check ID and plan ID to
refresh the provider's observations. Supply `attestation: null` for an observation without
checkout proof. A checkout attestation carries a versioned claim and a base64url Ed25519
signature generated by an independently controlled CI signer. Signing bytes are the UTF-8
prefix `ov-taskflow:checkout:v1\n` followed by JSON in the field order defined by
`checkoutAttestationSchema`, with nested fields in schema order. The claim binds the native
repository and PR IDs, job, execution ID and attempt, actual checkout OID, source head and
target head. Keep the private signing key outside the checkout and unavailable to PR jobs
running repository code.

The synchronization transaction freezes the plan and records the observation. The gate
requires a single matching native execution, a valid attestation, and a fresh successful
provider result for the same execution. Ambiguous results and missing or stale evidence
leave the gate pending. Reuse the plan ID to refresh it, and use a new request ID for each
new observation. A proof cannot be replayed to satisfy a later attempt. GitHub run attempts
and Forgejo job attempts are distinct. The service currently has no merge-group discovery
and no built-in checkout signer.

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

## Service, MCP and web

Start the foreground service in a terminal, then connect clients from another terminal.

```text
ov-taskflow serve --repo <dir>
ov-taskflow mcp --repo <dir>
ov-taskflow web --repo <dir>
```

`serve` requires an initialized project. Linked worktrees discover the same instance through the
Git common-dir. The service listens on `127.0.0.1`. MCP uses the same application and durable
request envelopes as the CLI. Retry a lost response with the original `requestId` and input.
Inspect an uncertain operation before attempting more work.

`web` prints a one-use read-only URL. The browser removes its fragment before exchanging the ticket
for an HttpOnly, SameSite cookie. The browser can query task/evidence/diff pages. Explicit user
decisions and mutations go through authenticated application commands.

After an ungraceful service exit, recover its runtime records explicitly, then start it again.

```text
ov-taskflow recover --service --repo <dir>
ov-taskflow serve --repo <dir>
```

Recovery requires proof that the recorded process exited. A live or reused PID, mismatched records,
or incomplete ownership information blocks recovery. The command preserves the ledger, operations,
workspaces and artifacts. Ordinary `recover` continues to report writer-handover readiness.

Startup and runtime recovery serialize through a temporary OS-owned loopback listener derived from
the canonical Git common-dir, using a port in 20000–59999. It accepts no application requests and
releases on process exit. A port collision waits for at most five seconds and reports
`service_unavailable`. Complete lock/endpoint records are published without replacing an existing
file, preventing readers from observing partial JSON.

Acceptance material currently expires after fifteen minutes. Approval rechecks its version,
workspace, policy and actual artifact hashes. A stopped, failed, expired or changed acceptance run
requires current material and approval before merging.

## Final-ledger handover

The old writer must stop, then export the authoritative final tip:

```text
ov-taskflow transfer --export --out handover.json [--repo <dir>]
```

The receiver must have the complete final ledger at `refs/heads/ov-taskflow` and at the exact
`finalTip` recorded in the manifest. With the metadata branch unchecked out, fetch the ledger and
the protected code refs from the stopped writer, or use an equivalent Git transport:

```text
git fetch <source> refs/heads/ov-taskflow:refs/heads/ov-taskflow "refs/ov-taskflow/*:refs/ov-taskflow/*"
```

Copy the referenced acceptance files from the old Git common directory's
`ov-taskflow/artifacts/` into the same directory under the receiver's Git common directory.
Keep the digest filenames intact. Then:

```text
ov-taskflow transfer --accept handover.json --repo <dir>
```

Acceptance validates the complete commit chain, ledger blobs, protected code refs, local artifact
hashes and byte counts, the final-tip owner marker and the exact operation / non-terminal set. It then publishes one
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

The version 2 manifest lists the protected refs explicitly. Older manifests can still be accepted
after the receiver provides all evidence derived from their final ledger. The manifest contains
references and integrity evidence. The operator transfers the Git data and artifact files separately.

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
