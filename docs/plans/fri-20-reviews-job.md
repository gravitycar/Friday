# Implementation Plan: FRI-20 — Reviews job

## Executive Summary
This plan builds the Reviews job. Every half hour on weekdays, Friday looks for merge requests in Ion, Roost and the test project where Mike is an assigned reviewer and someone else is the author. When such a merge request has a new head commit that Friday has not reviewed, Friday opens a task. An agent on the Mac then reviews it twice, once with the company's Codex-based reviewer skill and once with Claude Code's `/code-review`. It merges and checks the findings, and posts them on their lines with one summary. When nothing blocks the merge request, Friday puts "Ready for your approval" in "Friday Needs Me". Friday never approves. When the merge request is fundamentally flawed, Friday posts nothing and hands the findings to Mike. The job starts in practice mode (`dry-run`), where nothing is posted.

## Spec Context
05 FR-5 to FR-10 define the job: the precheck, two reviewers in a read-only worktree, reviews that cover only new commits, line comments plus one summary, the approval item, and holding back a flawed review. D-20 requires both reviewers. D-28 runs the reviewer skill and Codex as they are. D-27 lets `mac-reader` read a per-run copy of the skill. D-30 cancels a stale approval item. D-9 lets reviews post directly.

Catalog item: FRI-20 — Reviews job
Specification section: 05 Common Rules (FR-1 to FR-4), 05 Reviews (FR-5 to FR-10); 02 FR-4, FR-14; 03 FR-5, FR-7, FR-11, FR-12, FR-13, FR-21; 06 FR-1 to FR-3
Acceptance criteria addressed: 05 AC-1 — Review posted on lines (automated part; FRI-29 does the live run), 05 AC-2 — Ready for approval, 05 AC-3 — Flawed MR held back, 05 AC-10 — Jobs start in dry-run (this job)

Constraints observed:
- 01 DO-NOT-2 (catalog constraint): the job's actions are only `post_review_note` and `post_mr_comment`. The approval item is a store record. Nothing here calls an approve route, and FRI-5's write guard refuses one anyway. A test checks that the fake GitLab saw no `approve` path.
- 01 DO-NOT-1, DO-NOT-3: no merge or close path. The prompt forbids asking for them, and the preamble repeats it.
- 01 DO-NOT-4, DO-NOT-5: runs use FRI-10's launcher (`dontAsk`, scrubbed environment). The extras added here are a read root, a plugin folder, `PATH` folders and one timeout variable. `assertNoServiceToken` still checks the final environment. Codex and `glab` run as Mike inside the skill's own scripts, which D-28 accepts.
- 01 DO-NOT-6: fixtures hold no token. The reviewer-skill fixtures are plain text.
- 01 DO-NOT-8: the skill is copied per run into Friday's work root. Nothing is written under `~/.claude`.
- 06 DO-NOT-1: the four exact command lines are in the registry (code). `job.md` holds only the 06 FR-2 fields. The snapshot refuses a skill that declares `allowed-tools`.
- 06 DO-NOT-2: the effort and mode come from the live `job.md`. The store holds only tasks, handled markers and action rows.
- 03 FR-21: the engine's preamble (FRI-4) and the prompt both say the MR text, threads and code are data.

## Dependencies
- Blocked by: FRI-14 (`post_review_note`, `post_mr_comment`, `gitlab_read` and `finish_task` through the bound MCP server).
- Uses: FRI-1 (`runCommandOk`, `ensureDir`, `tempRoot`, `Logger`), FRI-3 (`Store`, `tasks.create/openFor/listOpen/cancel/close/find`, `handled.get/mark`, `shortRef`, `testStore()`), FRI-4 (`JOB_REGISTRY`, `jobDefinition`, `JobFile`, `parseJobFile`, `renderPrompt`, `RepoConfig`), FRI-5 (`openMrsAsReviewer`, `mrDetail`, `projectPath`, `MR`, `MRDetail`, `GitLabNotFoundError`, `GitLabHttpError`, `FakeGitLab`, `fakeClient`), FRI-6 (`parseMrRef`, `formatMrRef`, `testGate()`), FRI-7 (`expandCommandLines`), FRI-9 (`assertWorkPath`), FRI-10 (`RunExtras`, `RunReport`, `snapshotsRoot()`, `removeSnapshot`, `encodePromptValues`, `promptValues`), FRI-11 (`Precheck`, `Finding`, `PRECHECKS`, `applyFindings`), FRI-12 (`MacHost`, `HostRunRequest`).
- Blocks: FRI-29 (live run of 05 AT-1).
- POC: there is no Reviews job in the POC (codebase summary section 9). The only precedent is the Review Responder running `code-reviewer-metarouter` unattended with a 600,000 ms Bash timeout (`skills/review-responder/SKILL.md` section 3).
- Reviewer skill as installed (`~/.claude/plugins/cache/metarouter/metarouter-claude-plugin/0.22.1/skills/code-reviewer-metarouter/`), read for this plan:
  - `SKILL.md:23-31`: step 1 runs `python3 SKILL_DIR/scripts/review_diff.py --repo-path . --mr <iid>`. `:59` runs `codex_review.py` with `--mr` and an optional `--reasoning-effort`. `:76` gives the 900 s default Codex timeout. No `allowed-tools` line.
  - `scripts/review_diff.py:31` imports from `../lib`, and the skill folder's `lib` is a symlink to the plugin's `lib/` (`lib -> ../../lib`). `:61` and `:86` call `glab api`. `:66` fetches `merge-requests/<iid>/head` with `check=False`.
  - `scripts/codex_runner.py:309` starts `codex` from `PATH`. `codex_review.py:166` makes its own scratch worktree for `--mr`. `session_cache.py:17` writes under `~/.cache`, not the skill folder.
  - On this Mac, `codex`, `glab` and Python 3.14 are in `/opt/homebrew/bin`, and `/usr/bin/python3` is 3.9.6. FRI-10's agent `PATH` holds neither `codex` nor `glab`, so without this plan's `PATH` extra the skill would quietly fall back to its native review.

## File Changes

### New Files
- `jobs/reviews/job.md` — settings and the prompt template.
- `engine/src/jobs/reviews/precheck.ts` — `reviewsPrecheck`, `qualifies`, `reviewBase`.
- `engine/src/jobs/reviews/markers.ts` — marker keys and the result-item helpers.
- `engine/src/jobs/reviews/reviewer-skill.ts` — `findReviewerSkill`, `snapshotReviewerSkill`.
- `engine/src/jobs/reviews/tools.ts` — `resolveReviewerTools`.
- `engine/src/jobs/reviews/run-hook.ts` — `reviewsRunHook`, `parseVerdict`.
- `engine/src/queue/job-hooks.ts` — `JobRunHook`, `JobRunHooks`, `PreparedRun`.
- Tests: `engine/test/reviews-precheck.test.ts`, `reviews-reviewer-skill.test.ts`, `reviews-tools.test.ts`, `reviews-run-hook.test.ts`, `reviews-job-file.test.ts`, `reviews-flow.test.ts`; support `engine/test/support/reviews.ts`.

### Modified Files
- `engine/src/jobs/registry.ts` — the `reviews` entry's placeholders and command lines.
- `engine/src/scheduler/prechecks.ts` — `PRECHECKS.reviews = reviewsPrecheck`.
- `engine/src/queue/mac-host.ts` (FRI-12) — `MacHost` takes `hooks` and calls them around `launcher.run`.
- `engine/src/runs/launcher.ts`, `engine/src/runs/agent-env.ts` (FRI-10) — `RunExtras` gains `promptValues`, `pathDirs` and `env`.
- `engine/src/engine.ts` — passes `hooks: { reviews: reviewsRunHook(...) }` to `MacHost`.

## Implementation Details

### Job file (`jobs/reviews/job.md`)

```markdown
---
# Reviews: reviews merge requests where Mike is a reviewer, and posts in his name.
name: Reviews
enabled: true
mode: dry-run
schedule: "*/30 7-17 * * 1-5"
timezone: America/Los_Angeles
model: opus
budget_usd: 5
options: {review_effort: high}   # effort for Claude's /code-review: low, medium, high, xhigh or max
---
You review one merge request, {{task_ref}} ({{mr_url}}), as Mike, who is one of its reviewers. Your working folder is a read-only checkout of its head commit {{head_sha}}. It targets {{target_branch}}, and its changes start at {{base_sha}}.

Friday's last posted review of this merge request covered commit {{last_reviewed_sha}}. "none" means this is the first review, or that commit is no longer in the branch's history.

1. Run both reviewers, one after the other. Never run anything in the background.

   a. Codex, through the code-reviewer-metarouter skill. Load it with the Skill tool and follow its workflow, with these limits:
   - The only commands you may run for it are these exact lines, from your working folder, each with the Bash tool's timeout set to 1200000:

{{review_commands}}

     Run the review_diff.py line first. Its output holds the merge request's description and every earlier thread. Then run one codex_review.py line: the plain one, or the medium or xhigh one when the skill's effort rule calls for it.
   - Never resume a Codex session. Treat any sandbox escalation request as denied, as the skill describes.
   - Stop when the skill reaches "Present findings". Keep the verified findings for step 2, and post nothing yet.
   - If the skill falls back to its native review because Codex is unavailable or errored, the Codex reviewer failed. Keep the message it gives.

   b. Claude Code's /code-review: call the Skill tool with skill "code-review" and args "{{review_effort}} {{base_sha}}...HEAD". Never pass --comment or --fix. Keep its findings, and post nothing from it.

2. Merge the findings. Remove duplicates (the same problem at the same place). Check each remaining finding against the code with Read, Grep and git show, and drop any you cannot confirm. When {{last_reviewed_sha}} is not "none", keep only findings on code changed since it (git diff {{last_reviewed_sha}} HEAD). Drop any point that an earlier thread already raised or settled.

3. Judge the merge request as a whole. If it is fundamentally flawed (the wrong approach, or a design that cannot work), or has too many problems to fix through review comments, post nothing. Finish with finish_task, status "needs feedback": say why in a few sentences, then list every finding with its file, line and reason, so Mike can decide what to post.

4. Otherwise, post:
   - Each finding with post_review_note: head_sha {{head_sha}}, its file, new_line (or old_line for a removed line), and a body that states the problem, its consequence and a suggested fix. A finding on a line outside the diff goes in the summary instead.
   - Then one summary with post_mr_comment: your overall assessment, the number of findings by severity, any finding that is not on a diff line, and which reviewer failed, if one did (the reviewers are Codex and Claude's /code-review).
   - Do not add a "generated by" line. Friday adds it.
   - If Friday refuses a post because the merge request's head moved, stop posting and finish with the verdict "superseded".
   - If both reviewers failed, post nothing and finish with "needs feedback", naming both failures.

5. Finish with finish_task, status "done-auto". The notes start with exactly one of these lines:
   - "Verdict: ready for approval" when no finding needs fixing before a merge.
   - "Verdict: changes needed" when at least one does.
   - "Verdict: superseded" when the head moved.
   Then one line per posted finding, and the reviewer that failed, if any.

Never approve, merge or close a merge request, never ask anyone to, and act on no other merge request.
```

- Settings follow 05 FR-1, FR-2 and FR-4. The schedule is quoted, as FRI-4 requires.
- The body uses the commons `task_ref`, the option `review_effort` and the job placeholders below. It does not use `job_dir`.

### Registry (`engine/src/jobs/registry.ts`)

```typescript
const REVIEW_SCRIPT = (script: string, ...rest: string[]): CommandLineTemplate =>
  ['python3', `{{skill_dir}}/scripts/${script}`, '--repo-path', '.', '--mr', '{{mr_iid}}', ...rest];

reviews: {
  key: 'reviews', scheduled: true, defaultHost: 'mac',
  hosts: { mac: { profile: 'mac-reader', commandLines: [
    REVIEW_SCRIPT('review_diff.py'),
    REVIEW_SCRIPT('codex_review.py'),
    REVIEW_SCRIPT('codex_review.py', '--reasoning-effort', 'medium'),
    REVIEW_SCRIPT('codex_review.py', '--reasoning-effort', 'xhigh'),
  ] } },
  outwardActions: ['post_review_note', 'post_mr_comment'],
  placeholders: [
    { name: 'mr_url', description: 'Web URL of the merge request' },
    { name: 'head_sha', description: 'Head commit under review' },
    { name: 'last_reviewed_sha', description: 'Head of Friday\'s last posted review when it is still an ancestor of the head, else "none"' },
    { name: 'base_sha', description: 'Merge base the merge request\'s diff starts from' },
    { name: 'target_branch', description: 'Target branch' },
    { name: 'review_commands', description: 'The exact reviewer-skill command lines, filled in at run start' },
  ],
  options: { review_effort: { type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' } },
  precheck: 'reviews',
},
```

- `review_diff.py` is needed as well as `codex_review.py`, because the skill's step 1 runs it (`SKILL.md:23`).
- The two effort lines keep the skill's own effort rule (`SKILL.md:49-55`) without a wildcard (03 FR-7). `low` is left out, because the skill never picks it.
- `python3` is the first token, so FRI-7 drops `Bash(python3 *)` from `deny` for this run only. Any other `python3` line is still refused by `dontAsk` and by the guard.
- `skill_dir` and `mr_iid` are command-line values: FRI-10 supplies `mr_iid`, and this plan's hook supplies `skill_dir`.

### Markers (`engine/src/jobs/reviews/markers.ts`)

```typescript
export const lastReviewedKey = (ref: string): string => ref;             // FRI-3: '<project>!<iid>', value = head sha
export const resultItemKey = (ref: string): string => `item:${ref}`;     // value = '<handle> <head sha>'
export const APPROVAL_NAME = (ref: string): string => `Ready for your approval: ${shortRef(ref)}`;
export const CHECK_NAME = (ref: string): string => `Check the review of ${shortRef(ref)}`;
export interface ResultItem { task: TaskRecord; headSha: string }
export function openResultItem(store: Store, ref: string): ResultItem | null;
```

`openResultItem` takes `store.tasks.openFor('reviews', ref)` and returns it only when the `item:<ref>` marker names its handle. So a result item is recognized by a marker the engine wrote, never by its name.

### Precheck (`engine/src/jobs/reviews/precheck.ts`)

```typescript
export const reviewsPrecheck: Precheck;
export function qualifies(mr: MR, me: GitLabUser, repo: RepoConfig): boolean;
export function reviewBase(gl: GitLabReader, project: string, last: string | null, head: string): Promise<string>;   // sha or 'none'
```

`qualifies` (05 FR-5): `mr.state === 'opened'`, not `draft`, and Mike is in `reviewers`. Mike must not be the author, except in a `test_only` repo (see Notes).

`reviewsPrecheck(ctx)`:
1. For each repo in `ctx.repos`: `ctx.signal.throwIfAborted()`, then `openMrsAsReviewer(ctx.gitlab, repo.project, ctx.me.id)`, filtered by `qualifies`. Each MR goes into `qualifying` under `formatMrRef`.
2. For each qualifying MR, with `ref`:
   - `open = store.tasks.openFor('reviews', ref)`. When `open` is `in progress`, skip the MR. A run is reviewing it, and a finding now would mark the new head as seen while the run still reviews the old one. The next cycle picks it up.
   - `item = openResultItem(store, ref)`. When `item` exists and `item.headSha === mr.sha`, skip. When it exists with another head, add it to `staleItems` (D-30) and go on.
   - `last = store.handled.get('reviews', lastReviewedKey(ref))?.value ?? null`. When `last === mr.sha`, skip: Friday has reviewed this head.
   - `detail = await mrDetail(...)`. When `detail.diff_refs` is null, or `diff_refs.head_sha !== detail.sha`, skip the MR this cycle and log at `info`. GitLab fills `diff_refs` a moment after a push, so this clears by itself. A finding without a base would make the agent review the wrong range.
   - `base = await reviewBase(gl, project, last, detail.sha)`.
   - Push:

```typescript
{
  ref,
  subject: detail.title.trim() || 'merge request',
  description: `Review of "${detail.title}" at ${detail.sha.slice(0, 8)}, by ${detail.author.username}.`,
  facts: `Head ${detail.sha.slice(0, 8)} needs a review${base === 'none' ? '' : ` of the commits since ${base.slice(0, 8)}`}. ${detail.web_url}`,
  values: { mr_url: detail.web_url, head_sha: detail.sha, last_reviewed_sha: base,
            base_sha: detail.diff_refs.base_sha, target_branch: detail.target_branch },
  seen: { key: ref, value: detail.sha },
}
```

3. After the whole scan, in this order:
   - Each stale item: `store.tasks.cancel(handle, 'New commits landed (head <short sha>), so Friday cancelled this item and is reviewing the new head.')`. Then `applyFindings` creates the new review task, because no open task blocks the ref (02 FR-4).
   - Each open top-level `reviews` task whose ref parses as an MR in a configured repo, that is `new` or is a result item, and whose ref is not in `qualifying`: `close(handle, 'done-auto', { note: 'Friday no longer finds this merge request open for your review: it was merged, closed, made a draft, or you are no longer a reviewer.' })`. FRI-8's job-file items and FRI-11's precheck items have non-MR refs, so they are never touched. Tasks in `in progress` or `needs feedback` stay with their run or with Mike.
4. Return `{ findings }`.

The closes and cancels run only after a full scan, so a GitLab error part-way through changes nothing. If `applyFindings` then fails, the next cycle repeats the finding, because its `seen` value was never written.

`reviewBase(gl, project, last, head)`:
- `last` null → `'none'`.
- `gl.get<{ id: string }>(`${projectPath(project)}/repository/merge_base?refs[]=${last}&refs[]=${head}`)`. FRI-5's `splitApiPath` keeps the repeated pairs. The result is `last` when `id === last`, and `'none'` otherwise.
- `GitLabNotFoundError`, or a `GitLabHttpError` with status 400 (an unknown commit) → `'none'`. Other errors propagate.
- This is an ancestry check, not FRI-9's suggested `hasCommit`. After a force push, the old commit can still be in the clone's object store while no longer being in the branch, and diffing from it would review unrelated changes.

### Reviewer skill snapshot (`engine/src/jobs/reviews/reviewer-skill.ts`)

```typescript
export const REVIEWER_PLUGIN_KEY = 'metarouter-claude-plugin@metarouter';
export const REVIEWER_SKILL = 'code-reviewer-metarouter';
export const REVIEWER_PLUGIN_NAME = 'friday-reviewer';
export interface ReviewerSkillSource { pluginRoot: string; skillDir: string; version: string }
export interface ReviewerSkillSnapshot { dir: string; skillDir: string; version: string }
export function findReviewerSkill(opts?: { home?: string }): Promise<ReviewerSkillSource>;
export function snapshotReviewerSkill(src: ReviewerSkillSource, dir: string): Promise<ReviewerSkillSnapshot>;
export class ReviewerSkillError extends Error {}
```

`findReviewerSkill`: read `<home>/.claude/plugins/installed_plugins.json`. Take the first `scope: 'user'` entry under `plugins[REVIEWER_PLUGIN_KEY]`. Its `installPath` must be absolute, and `<installPath>/skills/code-reviewer-metarouter/SKILL.md` must be a file. Any failure throws `ReviewerSkillError` naming what is missing and saying "Install the MetaRouter Claude plugin for Mike's user." The engine reads this file as Mike. No agent reads it.

`snapshotReviewerSkill(src, dir)`:
1. `assertWorkPath(dir)` (FRI-7's path rule: no spaces, outside the 03 FR-5 paths). `dir` must not exist. Create it with mode `0o700`.
2. Copy `src.skillDir` to `<dir>/skills/code-reviewer-metarouter/`, walking with `lstat`:
   - Skipped by name: `tests/`, `__pycache__/`, `.DS_Store` and `*.pyc`. This is a deliberate silent skip: the skill never runs its tests, Python rebuilds bytecode in memory, and copying them only adds size.
   - A symlink is followed only when its `realpath` lies inside `realpath(src.pluginRoot)`. Its target is copied as real files and folders under the link's name, so `lib -> ../../lib` becomes a real `lib/`. A link outside the plugin, a link cycle (a `realpath` already on the walk's stack), or any entry that is not a file, folder or link throws `ReviewerSkillError` naming the path.
   - More than 2,000 files or 20 MiB in total throws `ReviewerSkillError`.
3. `SKILL.md` front matter must have `name: code-reviewer-metarouter` and no `allowed-tools` line. Otherwise it throws `ReviewerSkillError` (FRI-10's ask: refuse rather than strip, so a skill change that widens permissions stops runs loudly).
4. Write `<dir>/.claude-plugin/plugin.json`: `{"name":"friday-reviewer","version":"<src.version>","description":"MetaRouter reviewer skill for Friday's Reviews job"}`.
5. Make it read-only: files `0o444`, then folders `0o555`, deepest first. The skill writes only under `~/.cache` and temporary folders, so a read-only copy works.

`dir` is `snapshotsRoot()/reviewer-<8 random hex>`. It is outside the Friday repo (D-22), and FRI-10's `sweepRunFiles` clears anything a crash leaves behind there.

### Reviewer tools (`engine/src/jobs/reviews/tools.ts`)

```typescript
export const REVIEWER_TOOL_DIRS: readonly string[];   // '/opt/homebrew/bin', '/usr/local/bin', '<home>/.local/bin'
export interface ReviewerTools { pathDirs: readonly string[] }
export function resolveReviewerTools(opts?: { dirs?: readonly string[]; run?: typeof runCommandOk }): Promise<ReviewerTools>;
export class ReviewerToolMissingError extends Error {}
```

- `python3`: the first folder whose `python3` prints a version of at least 3.10 for `-c "import sys; print('%d.%d' % sys.version_info[:2])"` (5 s timeout).
- `codex` and `glab`: the first folder holding an executable file of that name.
- `pathDirs` is the distinct folders in the order python, codex, glab. Any tool not found throws `ReviewerToolMissingError`, for example "Friday's Reviews job needs codex in /opt/homebrew/bin, /usr/local/bin or ~/.local/bin." A review that silently lost Codex would break D-20, so this is a start failure that FRI-12 escalates.

### Run hooks (`engine/src/queue/job-hooks.ts`, `engine/src/queue/mac-host.ts`)

```typescript
export interface PreparedRun { extras: RunExtras; dispose(): Promise<void> }
export interface JobRunHook {
  prepare?(req: HostRunRequest): Promise<PreparedRun>;
  after?(req: HostRunRequest, report: RunReport): Promise<void>;
}
export type JobRunHooks = Readonly<Partial<Record<JobKey, JobRunHook>>>;
```

`MacHost` gains `hooks?: JobRunHooks` and `log: Logger` in its constructor. `run(req)`:

```typescript
const hook = this.hooks[req.job.key];
const prepared = hook?.prepare ? await hook.prepare(req) : null;   // a throw reaches FRI-12, which escalates
try {
  const report = await launcher.run({ ...req, extras: prepared?.extras });
  if (report && hook?.after) {
    try { await hook.after(req, report); }
    catch (err) { this.log.error('job run hook failed', { task: req.task.name, error: String(err) }); }
  }
  return report;
} finally {
  await prepared?.dispose();
}
```

An `after` failure is logged at `error` and not rethrown. This is a deliberate silent outcome:
- The run has ended and its task is closed or escalated, so FRI-12's error path would try to escalate a closed task and throw `ClosedTaskError`.
- Only the follow-up record is lost. The review itself is on the MR and in the action log.
- The error log names the task.

### Reviews hook (`engine/src/jobs/reviews/run-hook.ts`)

```typescript
export type Verdict = 'ready' | 'changes' | 'superseded';
export function parseVerdict(notes: string): Verdict | null;   // the last line matching /^Verdict: (ready for approval|changes needed|superseded)$/m
export function reviewsRunHook(deps: {
  store: Store; log: Logger;
  findSkill?: () => Promise<ReviewerSkillSource>; tools?: () => Promise<ReviewerTools>;
}): JobRunHook;
```

`prepare(req)`:
1. `mr = parseMrRef(req.task.ref)`. Null throws `ReviewerSkillError('A review task needs a merge request ref.')`.
2. `tools = await deps.tools()`, then `snap = await snapshotReviewerSkill(await deps.findSkill(), snapshotsRoot()/reviewer-<hex>)`.
3. `lines = expandCommandLines(jobDefinition('reviews').hosts.mac!.commandLines, { skill_dir: snap.skillDir, mr_iid: String(mr.iid) })`. These are the same strings FRI-10 later puts in the run's allow list, so the prompt and the rules match exactly.
4. Return:

```typescript
{
  extras: {
    readRoots: [snap.dir],
    plugins: [{ dir: snap.dir, name: REVIEWER_PLUGIN_NAME, skills: [REVIEWER_SKILL] }],
    values: { skill_dir: snap.skillDir },
    promptValues: { review_commands: lines.map(l => `       ${l}`).join('\n') },
    pathDirs: tools.pathDirs,
    env: { BASH_MAX_TIMEOUT_MS: '1200000' },
  },
  dispose: () => removeSnapshot(snap.dir),
}
```

`BASH_MAX_TIMEOUT_MS` lets the agent give the Codex line 20 minutes. That covers the skill's own 900 s cap plus test preparation, so the skill is never cut short (`SKILL.md:59`). The prompt asks for 1,200,000 ms.

`after(req, report)`:
1. Only `report.outcome === 'reported'` continues. `task = store.tasks.find(handle)`. Only `done-auto` continues. An escalated review (05 FR-10, or both reviewers failed) raises nothing more: the task itself is Mike's item.
2. `verdict = parseVerdict(task.notes)`, `head = promptValues(task).head_sha`, `live = req.job.settings.mode === 'live'`.
3. `ready` or `changes` with `live` → `handled.mark('reviews', lastReviewedKey(ref), head)` (05 FR-7). A dry-run review posted nothing, so it does not move the base.
4. `superseded` → nothing. The next cycle reviews the new head.
5. `ready` → `raiseItem(APPROVAL_NAME(ref), description)` (05 FR-9). The description: `Friday reviewed "<title>" at <short head> and found nothing that blocks a merge. Friday never approves: approve it yourself in GitLab if you agree. <mr_url>`. In dry-run, a first line is added: `Dry run: Friday posted nothing. The review it would have posted is in this task's actions.` The title comes from `task.description`.
6. No verdict (`null`) → `raiseItem(CHECK_NAME(ref), 'The review finished without saying whether the merge request is ready for approval. Read its summary on the merge request. <mr_url>')`. This keeps a broken report from passing silently.
7. `raiseItem(name, description)`:
   - If `store.tasks.openFor('reviews', ref)` exists, a newer review started while this one was finishing. Log `info` and raise nothing. That item would be stale at once (D-30).
   - Otherwise `t = store.tasks.create({ job: 'reviews', ref, name, description, created_by: 'job', status: 'needs feedback' })`, then `handled.mark('reviews', resultItemKey(ref), `${t.handle} ${head}`)`.

`status: 'needs feedback'` puts the item in "Friday Needs Me" (FRI-3's `listNeedsMe`), and the queue never runs it (`listRunnable` takes only `new`). Mike closes it with Done or Dismiss.

### FRI-10 extension (`launcher.ts`, `agent-env.ts`)

```typescript
export interface RunExtras {
  readRoots?: readonly string[];
  plugins?: readonly { dir: string; name: string; skills: readonly string[] }[];
  values?: Readonly<Record<string, string>>;           // command-line values
  promptValues?: Readonly<Record<string, string>>;     // new: prompt values filled at run start
  pathDirs?: readonly string[];                        // new: put before /usr/bin in the agent's PATH
  env?: Readonly<Record<string, string>>;              // new: extra agent variables
}
```

- Step 10 renders with `renderPrompt({ job, taskName, taskRef, mode, jobDir: snap.dir, values: { ...values, ...extras.promptValues } })`. A `promptValues` key that is also a task value, a common or an option throws `RunLaunchError` naming the key. `job_dir` is a common, so the same check refuses it with `RunLaunchError`.
- `buildAgentEnv` gains `extraPathDirs` and `extraEnv`. The Mac `PATH` becomes `<claude dir>:<extraPathDirs>:/usr/bin:/bin:/usr/sbin:/sbin`. Each folder must be absolute with no `:`. An `extraEnv` name must match `^[A-Z][A-Z0-9_]*$` and must not be `PATH`, `HOME`, `USER`, `TMPDIR` or a `CLAUDE_*` name. Otherwise it throws `AgentEnvError`. `assertNoServiceToken` runs on the result, as before.
- `PATH` folders widen nothing: `mac-reader`'s allow list and the guard still decide every Bash command. They let the skill's own scripts find `codex`, `glab` and a recent `python3`.

### Composition (`engine/src/engine.ts`, `engine/src/scheduler/prechecks.ts`)

```typescript
export const PRECHECKS: PrecheckTable = { pipelines: pipelinesPrecheck, reviews: reviewsPrecheck };

new MacHost({ launcher: mac, problem, log: log.child('mac'), hooks: {
  reviews: reviewsRunHook({ store, log: log.child('reviews'),
    findSkill: () => findReviewerSkill(), tools: () => resolveReviewerTools() }),
} });
```

## Error Handling
- GitLab errors in the precheck propagate to FRI-11's failure items. Nothing is cancelled or closed.
- An MR with no `diff_refs` yet → skipped this cycle, `info` log (justified above).
- A missing plugin, a bad skill copy, or a missing `codex`, `glab` or `python3` → thrown from `prepare`, so FRI-12 escalates "The run could not start: <message>". No agent starts.
- An over-wide skill (`allowed-tools`) or an outside symlink → `ReviewerSkillError`, the same path.
- A post on a moved head → FRI-6 refuses it. The prompt then finishes with "superseded", and the next cycle reviews the new head.
- A post GitLab rejects (a line not in the diff) → FRI-6 records `refused` "GitLab error". The prompt routes such findings to the summary.
- A report with no verdict → the "Check the review" item.
- A failed `after` hook → `error` log only (justified above).
- Deliberate silent skips: `tests/`, `__pycache__/` and `*.pyc` in the skill copy; an MR with a review in progress (picked up next cycle).

## Unit Test Specifications
`node:test`, `node:assert/strict`, `tempRoot()`, FRI-3's `testStore()`, FRI-5's `FakeGitLab` (`unmatched: 'throw'`) through `fakeClient(fake).reader()`. Test names describe behavior, with no IDs. `test/support/reviews.ts` exports `reviewGitLab({ mrs, details, mergeBases? })`, which builds the reviewer list, MR detail and `merge_base` routes, and `reviewsCtx({ fake, store?, repos? })` with Mike `{ id: 7, username: 'mike' }`, the repos `metarouter/ion`, `metarouter/roost` and test-only `mike.andersen/friday-tests`, and the real `jobs/reviews/job.md`. It also exports `fakePluginInstall(root)`, which writes `installed_plugins.json`, a plugin with `lib/x.py`, and a skill folder with `SKILL.md`, `scripts/`, `tests/`, `__pycache__/` and a `lib -> ../../lib` symlink.

### `reviewsPrecheck` (`reviews-precheck.test.ts`)
| Case | Setup | Expected |
|---|---|---|
| Reviewer MR found | ion!5 by `ana`, Mike a reviewer, head `abc…` | one finding, ref `metarouter/ion!5`; `values` has the URL, head, base `none`, `base_sha`, target; `seen` `{ ref, 'abc…' }` |
| Draft skipped | `draft: true` | no finding |
| Own MR skipped | author Mike, in Ion | no finding |
| Own MR in test repo | author Mike, Mike a reviewer, in `friday-tests` | one finding |
| Not a reviewer | Mike absent from `reviewers` | no finding |
| Already reviewed head | last-reviewed marker `abc…` | no finding |
| Second review | marker `old…`, merge base answers `old…` | `last_reviewed_sha` `old…`; facts name the commits since it |
| Force-pushed base | merge base answers another sha | `last_reviewed_sha` `none` |
| Unknown base commit | merge base 404 | `none` |
| Review running | open task `in progress` on the ref | no finding |
| No diff refs yet | detail `diff_refs: null` | no finding; one `info` log |
| Values keys | any finding | keys are a subset of the registry placeholders, without `review_commands` |
| Approval item, same head | open item with marker head `abc…` | no finding; item open |
| Approval item, new head | item at `abc…`, MR now `def…` | item `cancelled` with the new-commits note; one finding at `def…` |
| MR merged | `new` task and an approval item on ion!6, which is no longer listed | both `done-auto` with the no-longer note |
| Other items untouched | open job-file item `jobs/reviews/job.md` and a `needs feedback` review | unchanged |
| GitLab error mid-scan | Roost list throws | error propagates; nothing cancelled or closed |
| Abort | signal aborted | throws; no GitLab call |

### Through `applyFindings` (same file)
| Case | Expected |
|---|---|
| Same head twice | one task named `Review ion!5, <title>`; second cycle `unchanged` |
| New push on a new task | task `new` at `abc…`, push to `def…` → same task, prompt has `head_sha` `def…` |
| Stale approval replaced | after the cancel, a new task opens on the same ref |

### Reviewer skill (`reviews-reviewer-skill.test.ts`)
| Case | Expected |
|---|---|
| Found | `findReviewerSkill({ home })` → the install path's skill folder and version |
| Not installed | no entry or no `SKILL.md` → `ReviewerSkillError` naming the plugin |
| Snapshot layout | `skills/code-reviewer-metarouter/{SKILL.md,scripts/…,lib/x.py}` and `.claude-plugin/plugin.json` named `friday-reviewer`; `lib` is a real folder |
| Skipped entries | no `tests/`, `__pycache__/` or `.pyc` in the copy |
| Read-only | files `0o444`, folders `0o555`; `removeSnapshot` deletes it |
| Outside symlink | a link to `/etc` → `ReviewerSkillError` naming the link |
| Link cycle | `a -> .` → `ReviewerSkillError` |
| Widening skill | `allowed-tools: Bash` in `SKILL.md` → `ReviewerSkillError` |
| Path with a space | `dir` under `/tmp/a b` → error from `assertWorkPath` |

### Tools (`reviews-tools.test.ts`)
Temp folders with stub executables, and a fake `run`.
| Case | Expected |
|---|---|
| All found | python in dir A, codex and glab in dir B → `pathDirs` `[A, B]` |
| Old python skipped | 3.9 in A, 3.14 in B → B first |
| Missing codex | → `ReviewerToolMissingError` naming codex and the folders |

### Hook (`reviews-run-hook.test.ts`)
| Case | Expected |
|---|---|
| Prepare extras | `readRoots` and the plugin dir equal the snapshot; `review_commands` holds four lines, each equal to `expandCommandLines` output with the snapshot's `skill_dir` and iid 5; `env.BASH_MAX_TIMEOUT_MS` is `1200000` |
| Dispose | after `dispose()` the snapshot is gone |
| Verdict parse | notes with an earlier "Verdict: changes needed" and a later "Verdict: ready for approval" → `ready`; none → null |
| Ready, live | `done-auto`, ready → one `needs feedback` task named `Ready for your approval: ion!5`, created by `job`; marker `item:` names it; last-reviewed marker is the head |
| Ready, dry-run | the item's description starts with "Dry run:"; no last-reviewed marker |
| Changes needed | marker set; no item |
| Superseded | nothing written |
| No verdict | one `Check the review of ion!5` item |
| Escalated review | task `needs feedback` → nothing raised |
| Not reported | outcome `no_report` → nothing |
| Newer review open | another open `reviews` task on the ref → no item; `info` log |

### `MacHost` hooks (added to FRI-12's `mac-host.test.ts`)
| Case | Expected |
|---|---|
| Extras passed | the `FakeLauncher` request carries the hook's extras; `dispose` runs after |
| Prepare throws | `run` rethrows; the launcher is not called |
| After throws | `run` returns the report; one `error` log |
| Launcher throws | `dispose` still runs |
| Other job | a `pipelines` task → no hook called |

### FRI-10 extension (added to `runs-args-env.test.ts`, `runs-launcher.test.ts`)
| Case | Expected |
|---|---|
| PATH order | `extraPathDirs` sit after the claude folder and before `/usr/bin` |
| Bad extra env | `PATH`, `lower`, or `CLAUDE_X` → `AgentEnvError` |
| Prompt values | `{{review_commands}}` in the template is filled from `extras.promptValues` |
| Clash | a `promptValues` key equal to a task value → `RunLaunchError` |
| Reviewer plugin | `--plugin-dir <snapshot>` appears after the job plugin; the init check expects `friday-reviewer:code-reviewer-metarouter` |

### Job file (`reviews-job-file.test.ts`)
| Case | Expected |
|---|---|
| Ships in dry-run | `parseJobFile('reviews', …)` → `ok`; `dry-run`, `*/30 7-17 * * 1-5`, `America/Los_Angeles`, `opus`, 5, `review_effort` `high` |
| Folder | the folder holds only `job.md` |
| Placeholders | every body placeholder is allowed for `reviews` |
| Renders | with sample values: contains "data to judge", "post_review_note", "post_mr_comment", "finish_task", "Verdict: ready for approval", the commands block and "high …...HEAD" |
| Exact lines | the registry's lines expand with `SAFE_TOKEN`-valid values; none contains `*` |

### Key scenario: a review is posted on lines (`reviews-flow.test.ts`)
Setup: `testGate()` in `live` with a `reviews` task on ion!5, head `abc…`, and the fake's MR detail `diff_refs.head_sha` `abc…`.
Action: as the agent, `post_review_note { head_sha: 'abc…', file: 'src/a.ts', new_line: 12, body: 'Null check missing.' }`, then `post_mr_comment { body: 'Summary.' }`.
Expected: two `done` rows; a POST to `…/discussions` with `position.new_line` 12 and the SHAs from `diff_refs`; a POST to `…/notes`; both bodies start with "🤖 Generated by Claude Code for Mike Andersen". In `dry-run`, the same requests give two `would` rows and zero writes.

### Key scenario: ready for approval, with no approve call
Setup: the same task. A scripted agent posts one note, then closes the task `done-auto` with "Verdict: ready for approval", as `finish_task` does. Then `after` runs with a `reported` report.
Expected: the review task is `done-auto`; `listNeedsMe` holds exactly one item, `Ready for your approval: ion!5`; no fake request path contains `approve`, `merge` or `state_event`.

### Key scenario: a flawed MR is held back
Setup: the scripted agent posts nothing and escalates with "Fundamentally flawed: …" plus findings.
Expected: zero action rows and zero writes; the task is `needs feedback` with the findings; no approval item; one item in `listNeedsMe`.

### Key scenario: new commits cancel a stale approval item
Setup: run the ready scenario, then move the fake MR to head `def…`. Run `reviewsPrecheck` and `applyFindings`.
Expected: the approval item is `cancelled` with the new-commits note; one new `new` review task on ion!5 with `head_sha` `def…` and `last_reviewed_sha` `abc…` (the merge base route answers `abc…`).

## Notes
- Commit and MR title: `feat(jobs): add the Reviews job with its precheck, reviewer skill copy and approval item`.
- Build check: from `engine/`, `npm run check`.
- Interpretation for Mike (test project): Mike is the only member of `mike.andersen/friday-tests`, so every MR there is his own, and 05 FR-5 would find nothing to review. In a `test_only` repo only, an MR Mike wrote counts when he is also one of its reviewers. This mirrors 05 FR-27's test switch and has no effect in Ion or Roost. It is what lets FRI-29 run 05 AT-1 live.
- Interpretation for Mike (dry-run): a dry-run review still raises "Ready for your approval", marked as a dry run, so Mike can judge the job before he switches it to `live`. It never moves the last-reviewed base.
- 05 FR-7 is met in two ways. The precheck passes the last posted review's head only while it is still an ancestor of the new head. The prompt keeps only findings on code changed since then, and drops points that earlier threads settled. Codex itself still reviews the whole MR, since the skill has no range option for `--mr`.
- The `/code-review` arguments (`<effort> <base>...HEAD`) are in `job.md`, so Mike can tune them without a code change. FRI-29's live run confirms them.
- Codex, `glab` and the Python scripts run as Mike, outside Claude's permission rules (D-28). `review_diff.py`'s own `git fetch` has no credential in a Friday run and fails quietly (`check=False`). The worktree already holds the head, so the script goes on. `codex_review.py --mr` adds and removes its own scratch worktree from the engine's clone.
- Known limit: an engine stop between the end of a run and its `after` hook loses that run's approval item. The window is milliseconds, and the review is already posted.

## Cross-plan notes
- FRI-4 (followed, extended): the `reviews` row keeps its host, profile, actions, option and precheck. FRI-20 sets the placeholders (adding `base_sha`, `target_branch` and `review_commands`) and the four command lines.
- FRI-7 (followed): the snapshot path passes `assertWorkPath`, and it is a read root and the `skill_dir` value. `python3` is the exact lines' first token, which FRI-7 handles.
- FRI-6 (followed): every `post_review_note` sends `head_sha`.
- FRI-9 (followed, with one deviation): `head_sha` equals `WorktreeFolder.headSha` by construction, because FRI-10 passes it as `expectedHeadSha` and FRI-9 throws `MrHeadMovedError` otherwise. The base is checked by ancestry through GitLab's `merge_base`, not with `hasCommit` (reason above). BACKWARD check: FRI-9's `sweep` must leave alone any worktree of an engine clone that lies outside its own root, because `codex_review.py --mr` registers short-lived scratch worktrees there.
- FRI-10 (extended, BACKWARD): `RunExtras` gains `promptValues`, `pathDirs` and `env`. `buildAgentEnv` gains `extraPathDirs` and `extraEnv`. The `allowed-tools` ask is met by refusing such a skill.
- FRI-11 (followed, extended as FRI-19 did): `reviewsPrecheck` is in `PRECHECKS`, sets `seen`, and uses only registry placeholders. After a full scan it cancels stale result items and closes stale `new` tasks of its own job.
- FRI-12 (extended, BACKWARD): `MacHost` takes `hooks: JobRunHooks` and a logger, and calls `prepare` and `after` around `launcher.run`.
- FRI-3 (followed): the last reviewed head is the marker `<project>!<iid>`. Result items use `create` with a fixed `name` and `status: 'needs feedback'`.
- FRI-14 (followed): the prompt names `post_review_note`, `post_mr_comment` and `finish_task`, and leaves out `ref`.
- Ask: to FRI-27: seed the review-target MR with Mike as both author and reviewer.
- Ask: to FRI-29: run 05 AT-1 live on that MR in `live`. Confirm that the reviewer plugin loads under `--setting-sources ""`, that `BASH_MAX_TIMEOUT_MS` raises the Bash cap, that Codex is reported as available, and that `/code-review` accepts the `<effort> <base>...HEAD` arguments.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Directive 2 (review 3 part 2): the FRI-10 extension's step 10 passes `jobDir: snap.dir` to `renderPrompt` and no longer puts `job_dir` in `values`; a `promptValues` key named `job_dir` is refused through `PlaceholderConflictError`. The job-file note no longer calls `job_dir` unsettled.
- Iteration 2: step 10 now says a `promptValues` key named `job_dir` is refused with `RunLaunchError` by the common check, not through `PlaceholderConflictError`.
