# Delegation and credential handling

The coordinator is trusted to arrange actual subagents and handle their scoped bearer credentials. The Skill constrains this authority; bearer possession does not technically prevent coordinator impersonation. Do not describe this mode as a sandbox against a malicious local coordinator.

## Prepare before creating a subagent

1. Read status, allowed actions and blockers. Select the role and, for review, its configured reviewer line. Use the current stamp and a stable requestId with `taskflow_assignment_transition` action `prepare`; load its schema for required fields. The service generates the random Token and persists its scope, assignment and verified worktree before the subagent is created. Do not invent Tokens or edit capability records.
2. Inspect both the command result and `data.packet`. A successful preparation can contain `packet: null` with `dispatchError`; this is a dispatch blocker, not a running role. Confirm the packet's task, role, reviewer line, stamp and workspacePath.
3. Create the actual Harness session in that workspace. Give it acceptance criteria, relevant design/feedback, its assignment identity and role Skill. Configure its own MCP connection using `OV_TASKFLOW_CAPABILITY` or the host's supported credential channel. Do not place the secret in the prompt. Do not change the coordinator's own MCP credential or share one role's credential with another role.
4. For a new session, prepare with `sessionRef: null`. After the Harness returns the actual identity, use `assignment_transition` action `bind_session` on the coordinator connection, with the same assignmentId, role, current stamp and actual sessionRef. This records an operator-attested routing identity and keeps the original Token; it does not acknowledge the role. A different session cannot replace an existing binding. If prepare already specifies a sessionRef, it must be a real existing session that the host can resume; do not fabricate a future session ID.
5. The subagent reads `taskflow_context` and acknowledges its own assignment with the bound Harness sessionRef through its scoped connection. Confirm the persisted acceptance receipt before reporting that the role has accepted work. Preparation, session binding and a `start` intent do not prove a process started.

## Failures, retries and continuation

- The raw Token is returned on first issuance only. A repeated prepare normally returns the same assignment with `capability: null`. If the original connection still has the credential, reuse that connection. A null capability is not permission to mint or guess a replacement.
- If preparation or creation has an uncertain outcome, inspect `taskflow_operation`, status and the Harness session first. Preserve the original requestId and input on replay. Do not start duplicate sessions or issue new identities merely to escape an uncertain result.
- If creation is confirmed to have failed, cancel the assignment with `assignment_transition` action `cancel`, its assignmentId, the current stamp and the actual failure reason. Stop any known associated host process as needed. Cancellation stops service access; it does not terminate a host process. A genuinely new attempt uses a new prepare request and the service-generated replacement identity.
- If the one-time credential is lost and no live connection can use it, cancel the orphaned assignment before a replacement. Never recover secrets from logs or alter capability files. Preserve existing work and recorded receipts.
- Feedback continues the original role session using the service's continuation packet. Do not cancel a healthy session just to create a convenient replacement. An unavailable original session is reported as a blocker; follow the explicit reassignment decision and fresh binding path.
- Keep the secret within the intended connection lifetime. Remove any transient credential files using the host's supported cleanup mechanism. Never include credentials in Git, task text, artifacts, terminal transcripts or handoff reports.

## Result and decision boundaries

The role submits its own result using its assigned connection and stable requestId. The coordinator reads the service receipt and arranges the next allowed action. If a role only returns prose, have that role submit through its connection; do not impersonate it to fill the gap.

Each review line examines the frozen delivery in a separate actual session. A new revision requires current review evidence; a previous approval cannot be relabeled as approval of new code. Repaired findings return to the responsible reviewer line for verification.

For design, acceptance and merge decisions, include the user's relevant original words and actual available source reference, the requested action and current version in `decision_record` evidence. If the host supplies no message ID, state that limitation and use an available conversation reference; do not invent an ID. Keep evidence `operator-attested` unless independently verified by a trusted host adapter. Retain prior authorization only within the content and target it actually covers.

Report taskId, assignmentId, actual host session reference, current revision, role submission receipt, validation coverage and remaining blockers. Report host dispatch and scoped submission as separate facts.
