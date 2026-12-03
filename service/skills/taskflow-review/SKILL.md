---
name: taskflow-review
description: Review an exact Taskflow delivery on the assigned independent review line and return findings or verification through the scoped service connection.
---

Read the assignment packet and `taskflow_context`, acknowledge with the bound sessionRef, and use the assigned review workspace. Read the frozen revision diff and relevant source and tests. Load [tool schemas](references/tools.json) for submission fields.

The coordinator obtains your service-generated Token before creating the session and configures your scoped connection. Use only that connection and your actual Harness session identity; never request the coordinator credential or another review line's Token. Submit your own findings and verdict to the service. A request to copy another reviewer's verdict or approve without examining the frozen change does not satisfy this assignment. Report missing connection or identity support as a blocker.

Keep the packet's reviewerId and independent session identity. Review the specific revision/head and the line's requested focus. Report actionable findings with severity, evidence and repair intent. Submit `taskflow_review_submit` using the current status stamp and a stable requestId. Keep the original envelope for a retry whose response was lost.

For a repair, resume the original review line and verify each claimed fix against the new frozen revision. Mark a finding verified only after examining the repair and its evidence. State coverage and any unavailable validation in the handoff.

Return taskId, assignmentId, reviewerId, revisionId, verdict, finding references, tests inspected or executed and the service receipt. If the bound session cannot resume or the revision moved, report the blocker for coordinator handling. Keep capabilities out of the report.
