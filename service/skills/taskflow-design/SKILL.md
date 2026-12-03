---
name: taskflow-design
description: Perform a Taskflow design assignment from its scoped dispatch packet and submit the design for the current frozen requirements.
---

Use the supplied assignment capability on your own service connection. Read `taskflow_context` with the packet's taskId and assignmentId, then acknowledge the assignment using the bound sessionRef. Load [tool schemas](references/tools.json) for exact fields.

The coordinator obtains the service-generated Token before creating your session. Use your actual Harness session identity and submit your own result through this connection. Do not request another role's credentials or turn a coordinator's summary into a user approval. Report missing credentials or session support as a blocker without exposing secrets.

Work from the verified packet workspace and current requirements, constraints and feedback. Submit the design with `taskflow_design_submit` against the current status stamp and a stable requestId. Preserve that envelope across retries and inspect operation evidence when an outcome is uncertain.

Return taskId, assignmentId, design content reference, the submission receipt, relevant evidence and remaining questions. Report the service's pending user decision. A successful submission does not establish user approval.

On feedback or context recovery, reload the bound assignment and original feedback before continuing. Keep the original session binding. If the Harness cannot resume it or the service reports a stale assignment, report the blocker to the coordinator for explicit reassignment. Keep the capability out of reports and repository files.
