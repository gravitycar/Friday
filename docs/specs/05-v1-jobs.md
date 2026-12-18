# Friday Specification: Version 1 Jobs

## Document Metadata
- **Version**: 0.1.4
- **Author**: Mike Andersen
- **Created**: 2026-12-13
- **Status**: Draft
- **Related Specs**: [02-tasks-and-engine.md](02-tasks-and-engine.md), [03-safety.md](03-safety.md)

## Executive Summary
Friday v1 has four jobs: Reviews, MR Comments, Pipelines, and Rebases. Each one covers MRs in `metarouter/ion` and `metarouter/roost`. Each job starts in `dry-run` mode, and Mike switches it to `live` in Settings when he trusts its results.

## Common Rules
- **FR-1**: Every job starts in `dry-run`.
- **FR-2**: Each job ships as a job folder ([06-configuration.md](06-configuration.md)). Its default schedule runs on weekdays only, inside 07:00 to 18:00 Pacific.
- **FR-3**: Mike's own MRs are the open MRs that Mike authored. Draft MRs count.
- **FR-4**: The starting values below are defaults. Mike changes them in the job files or in Settings.

| Job | Schedule (cron, Pacific) | Host | Model | Budget per run |
|---|---|---|---|---|
| Reviews | `*/30 7-17 * * 1-5` | Mac | `opus` | $5 |
| MR Comments | `0 7-17 * * 1-5` | Mac, fixes on Bartleby | `opus` | $5 |
| Pipelines | `*/10 7-17 * * 1-5` | Mac | `sonnet` | $2 |
| Rebases | `0 8 * * 1-5` | Engine, with conflicts on Bartleby | `sonnet` for conflicts | $5 |

## Reviews
Friday reviews MRs where Mike is an assigned reviewer, and posts the review in Mike's name.

- **FR-5**: The precheck finds open, non-draft MRs where Mike is a reviewer and is not the author, and whose head commit Friday has not reviewed. Each one becomes a task.
- **FR-6**: Every review uses two reviewers, for a broader view. The agent works in a read-only worktree at the MR head, with the `mac-reader` profile and the exact command lines the skills need (03 FR-7):
  - The `code-reviewer-metarouter` skill, with its Codex backend. Codex is optional: when its usage is used up or it errors, the review proceeds with `/code-review` alone and the summary says Codex was skipped (D-43). When the summary is LGTM only (FR-8), the finish notes say it instead.
  - Claude Code's `/code-review` skill, at the effort set in the job's settings (default `high`).

  The agent merges the two sets of findings, removes duplicates, and checks each finding against the code before it posts it. When one reviewer fails, the agent posts the other's review and says which one failed in the summary (in the finish notes when the summary is LGTM only).
- **FR-7**: When a review is not the first one on an MR, it covers the commits since Friday's last review, and it reads earlier threads so it does not repeat settled points.
- **FR-7a**: Before posting, every review reads all existing comments on the MR, by anyone. It never posts a finding that someone has already raised, even in other words or on a nearby line; it may add to such a point only in its summary, which counts the findings it dropped for this reason. When the summary is LGTM only (FR-8), the count and the addition go in the finish notes.
- **FR-8**: The agent posts each finding with `post_review_note` on its diff line, and one summary with `post_mr_comment`. When the review has no findings to post (no inline notes and no off-diff findings, after the checks and the duplicate drop), the summary is exactly `LGTM`, whatever the verdict (ready for approval, or waiting on other reviewers' comments). Everything else a summary would say (Codex skipped, dropped-finding count, unaddressed-thread count) goes in the finish notes, which Mike sees in the app (D-45). Comments-only runs post nothing.
- **FR-8a**: A review recommends approval only when it finds nothing blocking and every thread started by someone other than the MR author is addressed (D-44). These threads come from colleagues, bots and Mike's own manual comments; pure praise, FYI threads that need no answer, and Friday's own notes are left out. A thread is addressed when the MR author, or another reviewer who settles it, gave a real answer (an explanation, a reasoned disagreement, or an agreed follow-up such as a linked story), or when a later commit changed the commented code in a way that deals with the point. A bare acknowledgement with no change does not count. GitLab's resolved flag is ignored. The review ends with one of four verdicts. "Changes needed" wins over everything. When nothing blocks but a thread is not addressed, the verdict is "waiting on other reviewers' comments": the engine raises no approval item, the verdict note lists each unaddressed thread, and the summary says how many there are (the finish notes say it when the summary is LGTM only). "Ready for approval" needs every thread addressed.
- **FR-8b**: Friday rechecks the comments, not the code. For an MR at the same head that is waiting, or that has an open approval item, the precheck compares the MR's discussions (the notes that are not system notes or Friday's own) with the ones the last run judged. When they changed, it starts a comments-only run: the agent runs no reviewer, posts nothing on the MR, and only re-judges the threads. It ends with "ready for approval" (the engine raises the item) or "waiting on other reviewers' comments" (the engine cancels any open approval item, with a note that the new comments need answers first). A comments-only run uses `sonnet` with a $1 budget. A new head always gets a full review, which clears the waiting state.
- **FR-9**: When the review finds no blocking issue and every other reviewer's thread is addressed (FR-8a), the task closes as `done-auto`, and a new item "Ready for your approval: <MR>" enters "Friday Needs Me". Friday never approves.
- **FR-10**: When the review judges the MR fundamentally flawed, or has too many problems to fix, the agent posts nothing. It escalates with its findings, and Mike decides what to post.

## MR Comments
Friday answers review comments on Mike's own MRs.

- **FR-11**: The precheck finds unresolved threads on Mike's MRs with a note from someone other than Mike, newer than Friday's last reply in that thread. All such threads on one MR become one task.
- **FR-12**: The agent sorts each thread:
  - **Praise or LGTM**: adds a 👍 award and resolves the thread.
  - **Bug, suggestion, or nit**: decides to fix it, answer it another way, or decline it.
  - **Red flag or disapproval**, such as "I won't approve this": escalates. Friday does not close the MR.
- **FR-13**: The agent fixes a thread on its own only when all four hold:
  1. The problem and the suggested change make sense.
  2. The change improves the MR's code.
  3. The implementation details are obvious.
  4. Automated tests can test the change.

  Otherwise it escalates the thread.
- **FR-14**: Fixes run as one child task on Bartleby with `bartleby-builder`. The child makes the fixes, runs the affected tests, commits, and hands back a bundle. The engine pushes it. When the child closes, the parent replies to each fixed thread with what changed and resolves it.
- **FR-15**: A declined suggestion gets a reply with the reason, and the thread is resolved.
- **FR-16**: Escalated threads stay open, with no reply, until Mike acts.

## Pipelines
Friday watches the pipelines of Mike's own MRs.

- **FR-17**: The precheck finds Mike's MRs whose latest pipeline on the head commit failed, and that Friday has not handled for that commit. Each one becomes a task.
- **FR-18**: The agent reads the failed jobs' logs with `gitlab_read`, and classifies each failure with the repo's CI playbook from the POC.
- **FR-19**: For an infrastructure failure, the agent retries the job with `retry_job`. Friday retries one job at most 2 times for one commit.
- **FR-20**: The task escalates when a failure is in the code, or when the retries do not fix it. The note names the job, the cause, and the evidence from the log.

## Rebases
Friday keeps Mike's MRs current with their target branches.

- **FR-21**: Each day at 08:00 Pacific, the precheck finds Mike's MRs that GitLab reports as conflicting with their target branch. Friday does not rebase an MR that is only behind. An MR with approvals is rebased like any other. An MR whose target is another of Mike's MR branches is rebased after that parent MR.
- **FR-22**: The engine first tries `rebase_mr`, with no agent. When the GitLab rebase succeeds, the task closes as `done-auto`. When it fails, FR-23 applies.
- **FR-23**: When GitLab reports a conflict, a child task on Bartleby resolves it with `bartleby-builder`. It rebases the branch in its clone, resolves the conflict, runs the affected tests, and hands back a bundle. The engine pushes it with `force_push_branch`.
- **FR-24**: The task escalates when the agent cannot resolve a conflict with confidence, or when the tests fail after the rebase.

## Test Project
- **FR-25**: Live tests run in `mike.andersen/friday-tests`, a private project where Mike is the only member. Friday's config lists it as a third repo, marked test-only, with default branch `main`.
- **FR-26**: The test project holds a small synthetic Node and TypeScript project with Jest tests. It holds no code copied from Ion or Roost.
- **FR-27**: In a test-only repo, the MR Comments job treats Mike's comments that start with `[friday-test]` as comments from a reviewer. In any other repo, this rule has no effect.

## Acceptance Criteria
1. **AC-1 — Review posted on lines**: In `live`, a review of a test MR posts its findings on their lines, plus one summary, each with the generated note. **Owner:** MAPS
2. **AC-2 — Ready for approval**: A review with no blocking issue closes its task and raises one "Ready for your approval" item, and makes no approval call. **Owner:** MAPS
3. **AC-3 — Flawed MR held back**: A review that judges the MR fundamentally flawed posts nothing and escalates. **Owner:** MAPS
4. **AC-4 — Comment sorting**: On a test MR with a praise thread, a simple fixable nit, and a disapproval thread, Friday resolves the praise, fixes and resolves the nit, and escalates the disapproval. **Owner:** MAPS
5. **AC-5 — Fix pushed from Bartleby**: The nit's fix arrives on the MR branch as a new commit through a bundle, and the parent replies after the child closes. **Owner:** MAPS
6. **AC-6 — Infrastructure retry**: A failed job that the playbook classes as infrastructure is retried, at most twice for one commit. **Owner:** MAPS
7. **AC-7 — Code failure escalated**: A failed job that the playbook classes as code is not retried, and its task escalates with the cause. **Owner:** MAPS
8. **AC-8 — Conflicts only**: An MR that is behind its target with no conflict gets no rebase. An MR with a conflict that the GitLab rebase resolves closes as `done-auto`. **Owner:** MAPS
9. **AC-9 — Conflict rebase**: An MR with a conflict is rebased on Bartleby and pushed with a lease, or escalated when the agent cannot resolve it. **Owner:** MAPS
10. **AC-10 — Jobs start in dry-run**: A fresh install has all four jobs in `dry-run`. **Owner:** MAPS
11. **AC-11 — Test switch limited to test repos**: A `[friday-test]` comment by Mike is handled as a reviewer's comment in the test project and ignored in Ion. **Owner:** MAPS

## Acceptance Tests
1. **AT-1 — Review posting** — **Verifies**: AC-1 — **Method**: automated test with a fake GitLab, then one live run on a test MR — **Expected**: the posts match FR-8 here and 03 FR-12.
2. **AT-2 — Ready for approval** — **Verifies**: AC-2 — **Method**: automated test — **Expected**: one item, and no approve call.
3. **AT-3 — Flawed MR** — **Verifies**: AC-3 — **Method**: automated test with a scripted agent result — **Expected**: zero posts and one escalation.
4. **AT-4 — Comment sorting** — **Verifies**: AC-4 — **Method**: live run on a test MR in the test project — **Expected**: the three outcomes.
5. **AT-5 — Fix through Bartleby** — **Verifies**: AC-5 — **Method**: live run on a test MR in the test project — **Expected**: a new commit on the branch and the reply after it.
6. **AT-6 — Infrastructure retry** — **Verifies**: AC-6 — **Method**: automated test with fake job logs — **Expected**: at most two retries.
7. **AT-7 — Code failure** — **Verifies**: AC-7 — **Method**: automated test with fake job logs — **Expected**: no retry, one escalation.
8. **AT-8 — Conflicts only** — **Verifies**: AC-8 — **Method**: automated test with a fake GitLab — **Expected**: no rebase call for the behind MR, and one call and `done-auto` for the conflicting one.
9. **AT-9 — Conflict rebase** — **Verifies**: AC-9 — **Method**: live run on a test MR in the test project, with a planted conflict — **Expected**: a leased force push, or an escalation.
10. **AT-10 — Dry-run default** — **Verifies**: AC-10 — **Method**: inspection of a fresh store — **Expected**: four jobs in `dry-run`.
11. **AT-11 — Test switch** — **Verifies**: AC-11 — **Method**: automated test with a fake GitLab — **Expected**: one task for the test project, none for Ion.

## Open Questions
1. **OQ-1 — Codex backend for reviews**: RESOLVED 2026-12-13. Use both Codex and `/code-review` (D-20). Codex is optional, and the review goes on without it when it is unavailable (D-43).
2. **OQ-2 — When an MR counts as behind**: RESOLVED 2026-12-13. Rebase on a conflict only (D-21).
3. **OQ-3 — Approved MRs and rebases**: RESOLVED 2026-12-13. Rebase approved MRs too (D-21).
4. **OQ-4 — Test MRs**: RESOLVED 2026-12-13. Live tests run in the private project `mike.andersen/friday-tests` (D-22).

## Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1.0 | 2026-12-13 | Mike Andersen | Initial draft |
| 0.1.1 | 2026-12-17 | Mike Andersen | Codex is optional in Reviews (D-43) |
| 0.1.2 | 2026-12-17 | Mike Andersen | Reviews read every existing comment before posting (FR-7a) |
| 0.1.3 | 2026-12-18 | Mike Andersen | Reviews recommend approval only when other reviewers' comments are addressed, with a comments-only recheck (D-44) |
| 0.1.4 | 2026-12-18 | Mike Andersen | A review with no findings posts only `LGTM`; the rest goes in the finish notes (D-45) |
