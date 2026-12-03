---
name: taskflow
description: Coordinate development tasks with the installed ov-taskflow CLI and MCP service, from design and implementation through review, checks, acceptance and approved merge. Use when the user requests Taskflow orchestration or recovery.
---

Start with `ov-taskflow doctor`. In a new Git project, use `ov-taskflow init --repo <project>` after confirming the intended backend and workflow policy; the default is local. Run `ov-taskflow serve --repo <project>` in a separate terminal and connect the host to the MCP configuration printed by `ov-taskflow setup --repo <project>`. The MCP bridge connects to an already running service. Installing this skill alone does not register MCP or start agents.

For normal coordination, read the [coordinator instructions](../taskflow-coordinator/SKILL.md). Use its linked tool schemas to construct requests. Specialized sessions use the [design](../taskflow-design/SKILL.md), [implementation](../taskflow-implement/SKILL.md) or [review](../taskflow-review/SKILL.md) instructions for their assigned role. These companion directories are installed together by `setup`.

This mode trusts the coordinator to choose work and distribute service-generated scoped Tokens before creating subagents. The coordinator follows the delegation rules and uses its own connection for coordination; each actual subagent acknowledges and submits through its assigned connection. User decisions are recorded from actual authorization with operator-attested provenance. This is a Skill-constrained workflow, not cryptographic proof against coordinator impersonation.

Recover task state from the service before taking action. Preserve request IDs across uncertain results and honor version-bound design, acceptance and merge decisions. Host dispatch and continuation depend on the actual Harness available in this session; installation does not grant those capabilities. Report a missing connection or Harness as a concrete blocker.
