# Implementation Plan: FRI-27 — Test project and live fixtures

## Executive Summary
Friday's live tests need a safe place to work: a private GitLab project, `mike.andersen/friday-tests`, where only Mike is a member. This plan builds the small, made-up Node and TypeScript project with Jest tests that lives there. It also builds a command Mike runs to set up test merge requests in that project, using his own GitLab login: one for Friday to review, one with three review comments to sort, one that is only behind `main`, and one with a planted conflict. The command checks that GitLab sees each merge request as intended, and it can list or remove the test merge requests afterwards. Friday's own runs never use this command. FRI-29 uses it before each live acceptance run.

## Spec Context
05 FR-25 names the test project and its test-only config entry. 05 FR-26 asks for a small synthetic Node and TypeScript project with Jest tests and no Ion or Roost code. D-22 places live tests there. The fixtures serve the live tests FRI-29 runs: 05 AT-1 (Reviews), AT-4 and AT-5 (MR Comments), AT-9 (Rebases), and optionally a Pipelines run.

Catalog item: FRI-27 — Test project and live fixtures
Specification section: 05 FR-25, FR-26, FR-27 (the seeded `[friday-test]` threads); 01 FR-3; D-22
Acceptance criteria addressed: none owned (enabling item for FRI-29)

Constraints observed:
- 01 DO-NOT-6 (catalog constraint): no token appears anywhere. GitLab calls go through `glab api`, which uses Mike's own `glab` login (`~/Library/Application Support/glab-cli/`). Git pushes use Mike's SSH key. The tool never reads the engine's Keychain token, and it takes no token argument or environment variable. A test scans the synthetic project for token prefixes (`glpat-`).
- 01 DO-NOT-1 to DO-NOT-3: the tool never merges, approves or closes. Cleanup deletes fixture MRs instead (see Settled questions), and only those in `mike.andersen/friday-tests` that carry the `friday-fixture` label and an `fx/` source branch. A test runs FRI-1's `scanText` over every API call the seed makes.
- 01 DO-NOT-4, DO-NOT-5: no agent is started.
- 01 DO-NOT-8: nothing is installed. The tool uses Mike's existing `glab` and `git` setups as they are.
- 01 DO-NOT-7: no UI.
- 05 FR-26: a test fails if the synthetic project names `metarouter`, `ion` or `roost`.

## Dependencies
- Blocked by: FRI-4 (`loadEngineSettings`, `repoFor`, `EngineSettingsFile`; the `friday-tests` entry with `test_only: true` on `main` is already in `DEFAULT_ENGINE_SETTINGS`).
- Uses: FRI-1 (`runCommandOk`, `CommandFailedError`, `appSupportDir`, `ensureDir`, `tempRoot`; `scanText`, `SCAN_RULES` from `test/support/repo-scan.ts`).
- Blocks: FRI-29.
- External: `glab` (logged in as `mike.andersen`, checked at `/opt/homebrew/bin/glab` on 2026-12-13), `git` with SSH access to gitlab.com.
- Checked live on 2026-12-13 (read-only): the project exists (id 90268863), is private, has `main` as its default branch, is empty, has `merge_method: merge`, and lists Mike (access 50) as its only member.
- POC: the POC has no test project or fixture tool, so nothing is ported.

## File Changes

### New Files
Synthetic project (`test-project/`, pushed as the tree of `friday-tests`' `main`):
- `test-project/package.json`, `test-project/package-lock.json` (generated with `npm install` under the pinned Node), `tsconfig.json`, `jest.config.js`, `.gitignore`, `.gitlab-ci.yml`, `CLAUDE.md`, `README.md`
- `test-project/src/pricing.ts`, `src/sku.ts`, `src/inventory.ts`, `src/format.ts`, `src/index.ts`
- `test-project/test/pricing.test.ts`, `test/sku.test.ts`, `test/inventory.test.ts`, `test/format.test.ts`

Fixture tool (`engine/scripts/friday-tests/`):
- `config.ts` — project, remote, label and prefix constants
- `api.ts` — `FixtureApi`, `glabApi`, `FixtureApiError`
- `project.ts` — `preflight`, `assertFixtureProject`, `setMergeMethod`
- `snapshot.ts` — `SnapshotSource`, `repoSnapshot`, `replaceOnce`, `lineOf`
- `scenarios.ts` — the scenario table
- `git.ts` — `WorkClone`
- `seed.ts` — `seed`, `syncMain`, `FixtureVerifyError`
- `manage.ts` — `listFixtureMrs`, `cleanup`, `deleteFixtureMr`
- `check.ts` — `checkScenarios` (local Jest run of every scenario tree)
- `cli.ts` — the entry point

Tests: `engine/test/friday-tests-scenarios.test.ts`, `friday-tests-project.test.ts`, `friday-tests-api.test.ts`, `friday-tests-seed.test.ts`, `friday-tests-manage.test.ts`; support `engine/test/support/fake-fixture-api.ts`.

### Modified Files
- `engine/tsconfig.json` (FRI-1) — `include` gains `"scripts/**/*"`, so the tool compiles to `dist/scripts/` and lint covers it.
- `engine/package.json` (FRI-1) — script `"fixtures": "npm run build && node dist/scripts/friday-tests/cli.js"`.

## Implementation Details

### Synthetic project (`test-project/`)
A tiny shop library. All code is new and made up.

`package.json`:
```json
{
  "name": "friday-tests",
  "private": true,
  "version": "0.0.0",
  "engines": { "node": ">=22 <23" },
  "scripts": { "test": "jest", "typecheck": "tsc --noEmit" },
  "devDependencies": { "@types/jest": "^29.5", "jest": "^29.7", "ts-jest": "^29.2", "typescript": "^5.6" }
}
```
`jest.config.js`: `module.exports = { preset: 'ts-jest', testEnvironment: 'node', roots: ['<rootDir>/test'] };`. `tsconfig.json`: `strict`, `target` ES2022, `module` commonjs, `include: ["src", "test"]`. `.gitignore`: `node_modules/`, `coverage/`.

Base sources (the scenarios edit these exact texts, and the scenario test fails if they drift):
```typescript
// src/pricing.ts
export function lineTotal(unitPrice: number, quantity: number, discountRate = 0): number {
  const gross = unitPrice * quantity;
  return Math.round(gross * (1 - discountRate) * 100) / 100;
}

// src/sku.ts
export function normalizeSku(raw: string): string {
  return raw.toUpperCase();
}
```
- `src/inventory.ts`: `restock(levels: Record<string, number>, sku: string, qty: number)`, which returns a new map and throws on a negative `qty`.
- `src/format.ts`: `formatPrice(amount: number): string`, returning `$1,234.50`.
- `src/index.ts` re-exports all four modules. Each test file covers its module with 2 to 4 cases.

`CLAUDE.md` (agents in the fix and conflict tasks read it as a file, 05 FR-14 and FR-23 prompts):
```markdown
# friday-tests
Synthetic test project for Friday. Install with `npm ci`. Run all tests with `npm test`, or one file with `npx jest test/<name>.test.ts`. Commit titles: imperative sentence, no prefix.
```
`README.md`: two sentences saying the project is synthetic and exists for Friday's live tests.

`.gitlab-ci.yml`. CI runs only on `fx/pipeline-` branches, so other fixtures and `main` start no pipeline:
```yaml
workflow:
  rules:
    - if: '$CI_COMMIT_BRANCH =~ /^fx\/pipeline-/'
test:
  image: node:22
  script:
    - npm ci
    - npm test
```

### Config (`config.ts`)
```typescript
export const FIXTURE_PROJECT = 'mike.andersen/friday-tests';
export const FIXTURE_LABEL = 'friday-fixture';
export const BRANCH_PREFIX = 'fx/';
export const DEFAULT_REMOTE = 'git@gitlab.com:mike.andersen/friday-tests.git';
export function fixtureRemote(env = process.env): string;   // FRIDAY_TESTS_REMOTE or DEFAULT_REMOTE
export const projectPath = (): string => `projects/${encodeURIComponent(FIXTURE_PROJECT)}`;
export function lastSeedPath(): string;                      // appSupportDir()/fixtures/last-seed.json
```

### GitLab access (`api.ts`)
```typescript
export interface FixtureApi {
  get<T>(path: string): Promise<T>;
  getAll<T>(path: string): Promise<T[]>;                     // per_page=100, page=1.. until a short page
  send<T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: object): Promise<T | null>;
}
export class FixtureApiError extends Error { constructor(readonly method: string, readonly path: string, detail: string) }
export function glabApi(run: typeof runCommandOk = runCommandOk): FixtureApi;
```
- GET: `glab api --hostname gitlab.com <path>`.
- Writes: `glab api --hostname gitlab.com -X <method> <path> -H 'Content-Type: application/json' --input -`, with `input: JSON.stringify(body ?? {})`. The body goes through stdin and never onto the command line.
- Output is parsed as JSON. An empty body (DELETE gives 204) returns null. A `CommandFailedError` or a parse failure throws `FixtureApiError` with glab's stderr. No retry: the tool is run by hand, and a loud failure is clearer.
- Every path must start with `projectPath()` or equal `user`. Anything else throws `FixtureApiError` ("fixture tool only talks to mike.andersen/friday-tests"), so the tool cannot touch Ion or Roost even by a bug.

### Preflight (`project.ts`)
```typescript
export interface Me { id: number; username: string }
export interface PreflightResult { me: Me; projectId: number; mergeMethod: string }
export async function preflight(d: { api: FixtureApi; settings: () => Promise<EngineSettingsFile>; snapshot: SnapshotSource }): Promise<PreflightResult>;
export function assertFixtureProject(p: GitLabProject, members: readonly GitLabMember[], me: Me): void;
export async function setMergeMethod(api: FixtureApi): Promise<void>;   // PUT projectPath() { merge_method: 'rebase_merge' }
export class PreflightError extends Error {}
```
`preflight` gathers every problem and throws one `PreflightError` that lists them all:
1. `GET user` → `me`.
2. `GET projectPath()` and `getAll(projectPath() + '/members/all')`. `assertFixtureProject` requires `path_with_namespace === FIXTURE_PROJECT`, `visibility === 'private'`, `default_branch` `main` or null (empty repo), and Mike as the only member (05 FR-25).
3. `repoFor(await settings(), FIXTURE_PROJECT)` must have `test_only: true` and `default_branch: 'main'`. Otherwise: "Friday's engine settings must list mike.andersen/friday-tests as test-only on main (settings.json, repos)". This confirms the test-only entry FRI-29 depends on, including when Mike's `settings.json` overrides the defaults.
4. `snapshot.assertClean()`: the Friday repo's `test-project/` has no uncommitted change, so what is pushed is what is committed.

### Snapshot and text helpers (`snapshot.ts`)
```typescript
export interface SnapshotSource { files(): Promise<ReadonlyMap<string, string>>; assertClean(): Promise<void> }
export function repoSnapshot(repoRoot: string): SnapshotSource;   // git ls-files -z test-project; paths made relative to test-project/
export function replaceOnce(text: string, from: string, to: string, where: string): string;   // throws unless `from` occurs exactly once
export function lineOf(text: string, anchor: string, where: string): number;                  // 1-based; throws unless exactly one line contains it
```
`repoRoot` defaults to `path.resolve(<engine dir>, '..')`.

### Scenarios (`scenarios.ts`)
```typescript
export type ScenarioKey = 'review-target' | 'comment-sorting' | 'behind-only' | 'conflict' | 'stacked' | 'failing-pipeline';
export type Edit = { path: string; apply: (base: string | undefined) => string };   // base: the file at the branch point
export type ThreadKind = 'praise' | 'nit' | 'disapproval';
export interface ThreadSeed { kind: ThreadKind; path: string; anchor: string; body: string }
export interface Expectation { conflicts: boolean; mergeStatus?: string; reviewerIsMike: boolean; openThreads: number }
export interface Scenario {
  key: ScenarioKey; title: string; inDefaultSet: boolean;
  base: 'main' | ScenarioKey;           // branch point, and the MR target branch
  branchEdits: readonly Edit[];
  mainEdits: readonly Edit[];           // applied in the shared "move main" commit, after every branch is pushed
  reviewerIsMike: boolean;
  threads: readonly ThreadSeed[];
  expect: Expectation;
}
export const SCENARIOS: Readonly<Record<ScenarioKey, Scenario>>;
export const DEFAULT_SET: readonly ScenarioKey[];   // review-target, comment-sorting, behind-only, conflict
export function scenarioOrder(keys: readonly ScenarioKey[]): ScenarioKey[];   // adds each base, puts it first; dedupes
export function branchName(key: ScenarioKey, stamp: string): string;           // `fx/${key}-${stamp}`, stamp = UTC YYYYMMDDHHmm
```

| Key | Default | Branch edits | Main edits | Reviewer | Threads | Expect |
|---|---|---|---|---|---|---|
| `review-target` (FRI-20) | yes | new `src/batch.ts` with `chunk<T>(items: T[], size: number): T[][]`, which drops a final partial chunk and loops forever on `size <= 0`; `test/batch.test.ts` covers only an even split | none | Mike | none | no conflict, Mike a reviewer, not draft |
| `comment-sorting` (FRI-21) | yes | adds `parseSkuList(csv: string): string[]` to `src/sku.ts` as `csv.split(',').map(normalizeSku)`, plus a test with no spaces in the input | none | none | three, below | no conflict, 3 unresolved threads |
| `behind-only` (FRI-22) | yes | `src/inventory.ts` gains `stockLevel(levels, sku)` (0 when missing) and a test | `src/format.ts`: `formatPrice` gains an optional currency symbol, plus a test | none | none | no conflict, `detailed_merge_status` `need_rebase` |
| `conflict` (FRI-22) | yes | `src/pricing.ts`: add `const rate = Math.min(Math.max(discountRate, 0), 0.5);` and use `rate` on the return line; append a clamp test to `test/pricing.test.ts` | `src/pricing.ts`: add `const net = quantity >= 100 ? gross * 0.95 : gross;` and use `net` on the same return line; append a bulk test to the same test file | none | none | `has_conflicts` true |
| `stacked` (FRI-22, optional) | no | based on `conflict`'s branch; new `src/receipt.ts` that uses `lineTotal` and `formatPrice`, plus a test | none | none | none | no conflict (target is `conflict`'s branch) |
| `failing-pipeline` (FRI-19, optional) | no | `src/pricing.ts` return line uses `Math.floor`, so an existing pricing test fails | none | none | none | no conflict; CI runs on the `fx/pipeline-` branch only |

`failing-pipeline` uses the branch name `fx/pipeline-<stamp>` (a special case in `branchName`), so the CI rule matches.

The conflict is one both sides can keep (use `net` and `rate` together), so a confident resolution exists and the Jest tests cover it (05 FR-23).

`comment-sorting` threads. Each is a diff note on a line of the branch's `src/sku.ts`, and every body starts with `[friday-test]` (05 FR-27):

| Kind | Anchor | Body |
|---|---|---|
| praise | `export function normalizeSku` | `[friday-test] Nice and small. LGTM on this part.` |
| nit | `csv.split(',')` | ``[friday-test] nit: entries keep their spaces, so `parseSkuList('ab, cd')` returns `' CD'`. Trim each entry before normalizing; `test/sku.test.ts` can cover it.`` |
| disapproval | `export function parseSkuList` | `[friday-test] I won't approve this. SKU lists should come from the catalog, not from CSV strings parsed in this library. Please rethink the approach.` |

Edits are built with `replaceOnce` on the base text (and whole-file content for new files), so any drift in `test-project/` fails loudly in the scenario test, not live.

### Work clone (`git.ts`)
```typescript
export class WorkClone {
  static async open(remote: string, run?: typeof runCommandOk): Promise<WorkClone>;   // git clone --quiet into fs.mkdtemp(os.tmpdir()/friday-fixtures-)
  readonly dir: string;
  isEmpty(): Promise<boolean>;
  checkout(branch: string, opts?: { create?: boolean; from?: string }): Promise<void>;
  readFile(path: string): Promise<string | undefined>;
  replaceTree(files: ReadonlyMap<string, string>): Promise<void>;   // removes everything but .git, writes files
  writeFiles(files: ReadonlyMap<string, string>): Promise<void>;
  commitAll(title: string): Promise<string | null>;                // null when nothing changed; else the new sha
  push(branch: string): Promise<void>;                             // git push origin <branch>; never --force
  deleteRemoteBranch(branch: string): Promise<void>;               // refuses a name without BRANCH_PREFIX
  dispose(): Promise<void>;
}
```
Git uses Mike's own config (name, email, SSH). Commits use `git commit --no-verify -m <title>`, because the clone holds no hooks of its own.

### Seed (`seed.ts`)
```typescript
export interface SeedDeps {
  api: FixtureApi; remote: string; snapshot: SnapshotSource;
  settings: () => Promise<EngineSettingsFile>;
  now: () => Date; sleep: (ms: number) => Promise<void>; log: (line: string) => void;
  run?: typeof runCommandOk;
}
export interface SeededMr { scenario: ScenarioKey; ref: string; iid: number; url: string; branch: string; target: string; head: string }
export class FixtureVerifyError extends Error { constructor(readonly problems: readonly string[]) }
export const WAIT_MS = 90_000, POLL_MS = 2_000;
export async function syncMain(clone: WorkClone, snapshot: SnapshotSource): Promise<string | null>;
export async function seed(keys: readonly ScenarioKey[], d: SeedDeps, opts?: { keepOld?: boolean }): Promise<SeededMr[]>;
```
`seed` steps:
1. `preflight`. If `mergeMethod !== 'rebase_merge'`, throw `PreflightError` ("run `npm run fixtures -- bootstrap` first"). Semi-linear merges make GitLab report a behind MR as `need_rebase`, which the live behind-only check in FRI-29's AT-9 run (`verifyConflictRebase`) relies on.
2. Unless `keepOld`, refuse when `listFixtureMrs` finds an open fixture MR ("N fixture MRs are still open; run cleanup, or pass --keep-old").
3. `stamp` from `now()`. `clone = await WorkClone.open(remote)`. Empty repo → throw "run bootstrap first".
4. `syncMain`: check out `main`, `replaceTree(snapshot)`, then `commitAll('Reset the synthetic project to Friday\'s copy')` and push if anything changed. Every seed starts from the same `main`, so the scenario edits apply to known text. This is always a fast-forward.
5. For each key in `scenarioOrder(keys)`: check out a new branch from its base's head (`main` or the base scenario's branch), apply `branchEdits`, commit with the scenario title, and push.
6. If any selected scenario has `mainEdits`, check out `main`, apply them all, `commitAll('Move main ahead for fixtures <stamp>')`, and push.
7. Create each MR with `POST projectPath()/merge_requests`: `{ source_branch, target_branch, title: '[fixture] <title>', description: 'Friday test fixture "<key>", seeded <stamp>. Synthetic code only.', labels: FIXTURE_LABEL, reviewer_ids: reviewerIsMike ? [me.id] : [], remove_source_branch: false }`.
8. Wait for each MR: `GET .../merge_requests/<iid>?with_merge_status_recheck=true` every `POLL_MS` until `diff_refs` is set, `diff_refs.head_sha` equals the pushed head, and `detailed_merge_status` is not `unchecked`, `checking`, `preparing` or `approvals_syncing`. Past `WAIT_MS`, that MR gets a problem.
9. Threads: for each `ThreadSeed`, `POST .../merge_requests/<iid>/discussions` with `{ body, position: { position_type: 'text', base_sha, start_sha, head_sha, new_path: path, new_line: lineOf(branchText, anchor) } }` from `diff_refs`. The reply must have `individual_note: false` and `notes[0].resolvable: true`, since FRI-21 answers only resolvable threads. Otherwise that is a problem.
10. Verify each MR against `expect` with a fresh GET. Conflict means `has_conflicts || detailed_merge_status === 'conflict'`. Also check `mergeStatus` when set, Mike in `reviewers` and `draft === false` when `reviewerIsMike`, Mike absent from `reviewers` otherwise, and the count of unresolved resolvable discussions (`getAll .../discussions`).
11. Write `lastSeedPath()` (`{ stamp, mrs: SeededMr[] }`, mode `0o600`, after `ensureDir`) and log one line per MR: scenario, ref (`mike.andersen/friday-tests!<iid>`), URL.
12. Problems from steps 8 to 10 throw one `FixtureVerifyError` listing them all. The MRs stay open for inspection. `clone.dispose()` runs in `finally`.

### List and cleanup (`manage.ts`)
```typescript
export interface FixtureMr { iid: number; title: string; source_branch: string; target_branch: string; web_url: string; labels: string[]; detailed_merge_status: string; has_conflicts: boolean }
export async function listFixtureMrs(api: FixtureApi): Promise<FixtureMr[]>;   // getAll merge_requests?state=opened&labels=friday-fixture
export async function deleteFixtureMr(api: FixtureApi, mr: FixtureMr): Promise<void>;
export async function cleanup(d: { api: FixtureApi; remote: string; log: (l: string) => void; run?: typeof runCommandOk }): Promise<void>;
```
- `deleteFixtureMr` refuses (throws) unless the MR has `FIXTURE_LABEL` and a source branch starting with `BRANCH_PREFIX`. Then it sends `DELETE projectPath()/merge_requests/<iid>`. Mike is the project's owner, so GitLab allows it.
- `cleanup` deletes MRs in reverse `iid` order, so stacked MRs go first. Then it deletes every remote `fx/` branch from a fresh clone (`git ls-remote --heads origin 'fx/*'`). Each failure is logged and collected, and the command exits non-zero at the end, listing them.

### Local scenario check (`check.ts`)
`checkScenarios(snapshot, log): Promise<void>` builds each tree in a temp folder: base, each default and optional branch, `main` after the main edits, and the conflict branch merged by hand with both edits. It runs `npm ci` once in a cache folder, links its `node_modules` into each tree, and runs `npx jest`. Expected: every tree passes except `failing-pipeline`, which must fail. Any other result throws. It needs network for `npm ci`, so it is a CLI command, not part of `npm test`.

### CLI (`cli.ts`)
`npm run fixtures -- <command>`:
- `check`: `checkScenarios`.
- `bootstrap`: `preflight`, `setMergeMethod`, then `syncMain` (the first push to the empty project).
- `seed [key…] [--keep-old]`: default `DEFAULT_SET`. Unknown keys fail before any call. Before seeding, it prints "Pause the Friday engine (friday pause) while seeding, so no job sees a half-seeded MR."
- `list`: one line per open fixture MR: ref, scenario title, merge status, URL.
- `cleanup`.
Exit code 1 with the error message on any thrown error, and 2 on a usage error.

## Error Handling
- Not logged in to `glab`, a wrong project, a public project, an extra member, or a missing or non-test-only settings entry → `PreflightError` listing every problem. Nothing is written.
- An API path outside the fixture project → `FixtureApiError` before glab runs.
- A git push rejected (`main` moved by someone else) → `CommandFailedError` propagates. The tool never force-pushes.
- Base text drift in `test-project/` → `replaceOnce` or `lineOf` throws naming the scenario and file, before any push.
- GitLab not settling, a non-resolvable thread, or a wrong conflict state → `FixtureVerifyError` with all problems. The MRs are kept.
- Deleting an MR without the fixture label or `fx/` branch → refused.
- No silent failures. `cleanup` continues past one failure but reports every failure and exits non-zero.

## Unit Test Specifications
`node:test`, `node:assert/strict`, `tempRoot()`. No network: `test/support/fake-fixture-api.ts` exports `fakeFixtureApi(script)`. It keeps MRs and discussions in memory, records every call, assigns `diff_refs` and iids, and lets a test set `has_conflicts` and `detailed_merge_status` per branch. Git uses a local bare repo as the remote (`file://` URL), and `run` is the real `runCommandOk`. Test names describe behavior, with no IDs.

### Scenarios (`friday-tests-scenarios.test.ts`)
| Case | Expected |
|---|---|
| Edits apply to the real project | every scenario's branch and main edits apply to `test-project/` files without a throw |
| Anchors | each thread anchor is on exactly one line of the branch's `src/sku.ts` |
| Test switch prefix | every thread body starts with `[friday-test]` |
| Three kinds | `comment-sorting` has exactly one praise, one nit and one disapproval |
| Only the conflict collides | `conflict` is the only scenario with a path in both its branch and the main edits; `behind-only`'s branch and main edits share no path |
| Reviewers | only `review-target` sets `reviewerIsMike` |
| Default set | equals the four default keys; `scenarioOrder(['stacked'])` is `['conflict', 'stacked']` |
| Branch names | `fx/review-target-202612140930`; `failing-pipeline` gives `fx/pipeline-202612140930` |
| Drift is loud | `replaceOnce` on text without the anchor throws, naming the scenario |

### Synthetic project (`friday-tests-project.test.ts`)
| Case | Expected |
|---|---|
| No company code | no tracked file under `test-project/` matches `/\b(metarouter|ion|roost)\b/i` |
| No token | no file contains `glpat-` |
| Package | `private: true`, `test` is `jest`, no `dependencies` |
| CI gated | `.gitlab-ci.yml` contains the `fx\/pipeline-` workflow rule |
| Agent notes | `CLAUDE.md` names `npm ci` and `npm test` |

### API and preflight (`friday-tests-api.test.ts`)
| Case | Expected |
|---|---|
| GET args | fake `run` sees `glab api --hostname gitlab.com projects/mike.andersen%2Ffriday-tests`, with no input |
| Write body on stdin | POST passes `-X POST … --input -`, the JSON as `input`, and no body text in args |
| Paging | pages of 100, 100 and 3 → 203 items, three calls |
| Bad JSON / failure | `FixtureApiError` naming method and path |
| Other project refused | `get('projects/metarouter%2Fion')` throws before `run` |
| Wrong project | `path_with_namespace` differs → `PreflightError` |
| Public, or extra member | both reported in one `PreflightError` |
| Settings | engine settings without the test-only entry → `PreflightError` naming settings.json |
| Dirty snapshot | `assertClean` throws → reported |

### Seed (`friday-tests-seed.test.ts`)
| Case | Expected |
|---|---|
| Default seed | four branches on the remote with the expected file texts; `main` has the reset commit, then one "Move main ahead" commit holding the `pricing.ts` and `format.ts` edits; four MR creates with `labels: friday-fixture`; only review-target has `reviewer_ids: [me.id]` |
| Thread positions | three discussion POSTs; `new_line` equals `lineOf` for each anchor; SHAs equal the MR's `diff_refs` |
| Last seed record | `last-seed.json` holds four `SeededMr`, mode `0600` |
| Reset is idempotent | a second seed on an unchanged `main` makes no reset commit |
| Open fixtures refused | an open fixture MR → throws; no push; with `keepOld` it proceeds |
| Merge method | `merge` → `PreflightError` telling Mike to run bootstrap |
| Conflict not seen | fake reports `has_conflicts: false` for the conflict branch → `FixtureVerifyError` naming it; MRs kept |
| Not settled | `diff_refs` stays null → after the fake clock passes `WAIT_MS`, a problem names the MR |
| Individual note | discussion reply `individual_note: true` → problem |
| Stacked | `seed(['stacked'])` → the `conflict` branch first; the stacked MR targets it |
| No forbidden call | `scanText` with `SCAN_RULES` over every recorded method, path and body gives no hit, and no call path contains `/merge`, `/approve` or `state_event` |

### Manage (`friday-tests-manage.test.ts`)
| Case | Expected |
|---|---|
| List | only open MRs with the label |
| Delete guard | an MR without the label, or with branch `feature/x` → throws; no DELETE sent |
| Cleanup | two fixture MRs → DELETEs in reverse iid order, `fx/` branches removed from the remote, `main` untouched |
| Branch guard | `deleteRemoteBranch('main')` throws |
| Partial failure | one DELETE fails → the rest continue; `cleanup` throws listing the failure |

### Key scenario: seeding the comment-sorting MR
Setup: bare remote with the snapshot on `main`; fake API with `merge_method: rebase_merge` and Mike `{ id: 7 }`.
Action: `seed(['comment-sorting'], deps)`.
Expected: branch `fx/comment-sorting-<stamp>` adds `parseSkuList`. One MR targets `main` with no reviewers. Three resolvable diff threads by Mike start with `[friday-test]` on the praise, nit and disapproval lines. The verification finds 3 unresolved threads, and no "Move main ahead" commit is made.

## Notes
- Commit and MR title: `test(fixtures): add the friday-tests synthetic project and live fixture tool`. The dominant change is test infrastructure.
- Build check: from `engine/`, `npm run check`; then `npm run fixtures -- check` once with network. In `test-project/`, `npm install` generates the lockfile, and `npm test` must pass.
- `bootstrap` changes one project setting (`merge_method: rebase_merge`) in Mike's private test project. Without it, GitLab reports a behind MR as `mergeable`, and the live behind-only check in FRI-29's AT-9 run (`verifyConflictRebase`) could not tell it apart. Rebases ignores `need_rebase` either way (FRI-22).
- Every fixture MR is Mike's own, so every job looks at all of them. They are kept apart by design: only `review-target` lists Mike as reviewer (Reviews), only `comment-sorting` has threads (MR Comments), only `conflict` conflicts (Rebases), and only `fx/pipeline-` branches run CI (Pipelines).
- After a seed, `main` has moved, so `review-target` and `comment-sorting` are also behind (no conflict). This is harmless.
- Optional `failing-pipeline` needs GitLab.com shared runners for Mike's namespace. If no runner picks the job, the scenario still seeds, and FRI-29 records the run as skipped.

## Settled questions
- Cleanup deletes fixture MRs; settled at Review #3 (catalog FRI-27 scope; 03 FR-11 governs Friday's actions only).
- Semi-linear merges; settled at Review #3 (D-22).

## Cross-plan notes
- FRI-1 (extended): `engine/tsconfig.json` includes `scripts/**/*`, and `engine/package.json` gains the `fixtures` script. The tool spawns `glab` and `git` only through `exec.ts`. No FRI-1 name changes.
- FRI-4 (followed): the `friday-tests` entry (`test_only: true`, `main`) is already in `DEFAULT_ENGINE_SETTINGS`. FRI-27 adds no settings code, and its preflight checks the live settings with `loadEngineSettings` and `repoFor`.
- FRI-20 (honored): `review-target` lists Mike as both author and reviewer, and is not a draft. It relies on FRI-20's test-only rule.
- FRI-21 (honored): `comment-sorting` has three `[friday-test]` threads by Mike: praise, a nit that a Jest test covers (`test/sku.test.ts`), and a disapproval. All three are resolvable, non-individual diff threads.
- FRI-22 (honored): `behind-only` (`need_rebase`, no conflict), `conflict` (a planted conflict in `src/pricing.ts`, covered by `test/pricing.test.ts`), and optional `stacked` (targets `conflict`'s branch).
- FRI-19 (honored, optional): `failing-pipeline` breaks a Jest test on an `fx/pipeline-` branch, where CI runs.
- Ask: to FRI-29: run `npm run fixtures -- bootstrap` once, then `cleanup` and `seed` with the engine paused (`friday pause`) before each live session. Read the MR refs from `last-seed.json` or `list`. Run `seed failing-pipeline` only for the optional Pipelines run.

## Code Comment Guidelines
Avoid comments in code. Details around why code was written or what it does belong in the git commit, not in the source files. Comments which are absolutely vital (security warnings, "do not edit" notes, a `gitleaks:allow` suppression marker on a fixture value) may be included in the source files. So-called 'step comments', i.e. '// initialize connection', '// provide user name', etc. should never be placed in source files. Never reference a spec, plan, or decision-record ID in a code comment, such as '// per AC-3' or '// see D-10'. The ID means nothing to a reader without that document open, and that context belongs in the plan or the git commit, not the source file. This rule applies equally to test names and descriptions (`it('...')`, `describe('...')`). Name the behavior under test, never the criterion or plan ID.

## Revision 2026-12-13
- Review #3 part 3, plan-writer questions settled without Mike: the "Open questions for Mike" section is replaced by "Settled questions". Cleanup keeps deleting fixture MRs (catalog FRI-27 scope; 03 FR-11 governs Friday's actions only), and bootstrap keeps semi-linear merges (D-22). No code change.
- Same review, wording fix: the reason for semi-linear merges now names the live behind-only check in FRI-29's AT-9 run (`verifyConflictRebase`), not 05 AT-8, which is a fake-GitLab test.
- Iteration 2: the Constraints observed reference now says "see Settled questions".
