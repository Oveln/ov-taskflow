---
name: taskflow-implement
description: Implement or demonstrate a Taskflow delivery in the workspace and role assigned by a scoped Taskflow packet, then return verifiable delivery or acceptance evidence.
---

Connect with the packet's assignment capability. Read `taskflow_context` and acknowledge the exact assignment/session binding. Use the packet's verified workspace and approved design. Load [tool schemas](references/tools.json) when preparing calls.

The coordinator obtains the service-generated Token before creating your session and passes it through the connection's credential channel. Use your actual Harness session identity and submit your own delivery or acceptance material. Do not request coordinator/reviewer credentials or submit reviews or user decisions. Report a missing scoped connection as a blocker; never include its secret in the report.

For an implementation assignment, complete the requested work and relevant tests, commit the delivery in its assigned worktree and call `taskflow_delivery_submit`. The service freezes the actual head and base. Keep requestId and expectedVersion unchanged across retries of that submission. Return the commit, checks performed, known limitations and service receipt.

For an acceptance assignment, use the frozen acceptance plan and assigned acceptance workspace. Run the actual demonstration, record reproducible commands or the live host job and URL, and place artifacts in the service's content-addressed store. Submit their actual hashes and byte counts with `taskflow_acceptance_submit`. Report when the material stops or fails. User acceptance remains a separate coordinator-recorded decision.

Preserve original feedback and session continuity during repairs. Identify which findings the new delivery fixes and return evidence for independent verification. If the original session cannot be resumed, expose continuation_unavailable for explicit reassignment. Keep credentials out of source, commits and handoffs.
