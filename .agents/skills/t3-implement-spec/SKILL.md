---
name: t3-implement-spec
description: Coordinate a GitHub spec when the user requests a separate T3 Code thread for each ticket, sequentially on one shared branch.
---

# Implement a spec in T3 Code

**Skill #001 by [Daniel Lauzon (@daneroo)](https://github.com/daneroo)**

Inspired by Matt Pocock’s `implement-spec`. I wanted to watch each ticket
unfold in its own T3 Code thread, one at a time, on a single branch.

## Thread titles

Use the [glossary roles](../../../GLOSSARY.md#tickets-and-t3-code) in thread titles for spec #P and ticket #N.

- `#P · Coordinator · spec title` for this thread. Use `t3_thread_update` to
  rename an auto-titled thread. Keep a title the owner chose.
- `#P · Implementer #N · ticket title` for each fresh top-level ticket thread.

Only one implementer may work on the shared spec branch (Matt’s integration
branch) at a time. No worktrees, per-ticket branches or implementation
subagents. Read-only reviewers may run in parallel.

## Prepare once

- Read the spec, tickets, comments and blockers. Use the project's ticket and
  quality rules. Verify the root checkout and starting commit. Preserve
  unrelated edits. Resolve any competing use of the checkout before switching.
- Reuse the spec branch or choose a short name and create it from the agreed
  base. State the branch, ticket order, blockers and review plan up front.
  Proceed unless you need a decision only the owner can make.
- For the implementer and optional second reviewer, state the model and
  reasoning effort or say “inherited”. Inherit by default. Honour the owner's
  choices for each role. If unavailable, ask before substituting. Keep model
  choices in the plan. Ticket estimates are hints for planning only.
- On resume, check GitHub, Git and existing implementer threads. Rejoin unfinished
  work. A closed issue alone does not prove its changes reached this branch.

## One ticket at a time

1. Pick one open, unblocked ticket. Note the current commit for review. If
   none can start, explain what is blocking the spec.
2. Use `t3_thread_launch` in this project with `workspaceStrategy: { type: "root" }`.
   Use the implementer title above. Reuse the same `clientRequestId` on retry.
   Share the returned `link` verbatim so the owner can observe.
   If T3 threads are unavailable, stop before assigning work.
3. Include this handoff in the launch message, filling in the actual values.

   ```text
   /implement #N under spec #P. You are the implementer.
   Read both issues and their comments.
   Check the root checkout is on BRANCH at SHA before editing. Stop on mismatch.
   Implement this ticket only. Stay on this branch. No worktrees or other writers.
   Follow AGENTS.md for checks and ticket completion. Commit after checks pass
   so /code-review can compare SHA...HEAD against #N. Resolve findings and
   recheck any fixes before pushing. Parallel read-only reviewers are fine.
   Update #N's original acceptance checklist and report any unchecked items.
   The coordinator reads your final reply here. Do not send a separate message.
   Start with "#N · done" or "#N · blocked". Give the commit, checks, acceptance
   evidence, review findings and any human step. If you need a decision, end
   the turn with the exact question so the coordinator can ask the owner.
   ```

4. Leave the checkout to the implementer. Use the returned `threadId` and
   `runId` (when present) with `t3_thread_wait` and
   `untilDelegatedWorkSettled: true`. On timeout follow `next` if present,
   otherwise wait again. Read the final reply with `t3_thread_read`.
5. Review the committed diff yourself against #N. Check the branch and tests.
   Re-read #N and compare its checkboxes with the evidence. Correct mismatches.
   If a specific doubt remains, give a second reviewer that question and the
   diff. Report the result here with the implementer’s `link`. On failure,
   missing work or a pending decision, pause the sequence. Relay answers or
   fixes with `t3_thread_send` to the same implementer and repeat step 4 for
   the new T3 run. Refresh dependencies before picking the next ticket.

## Finish

Review the complete change against the parent with `/code-review` from the
spec's base. Handle fixes sequentially in the responsible implementer threads.

Before closing the spec, reconcile pending checks on each ticket, even closed
ones. Record the owner's assessment on the ticket or link to it there. Tick
criteria now verified. Leave unmet criteria unticked and record any explicit
owner acceptance of the exception. Keep the spec open for unresolved checks.

## Delivery

The coordinator handles the PR and merge. Follow the project's rules and
honour decisions already made. If delivery is undecided, ask the owner once
whether to leave the branch pushed, open a PR for review, or open and merge
after checks pass. Permission to open a PR alone leaves merging to the owner.

Verify and report the branch, pushed commits, ticket links, checks, PR link
and status (or no PR), and whether the change reached the target branch.
Name who takes any remaining step.
