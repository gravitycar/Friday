# Friday Decisions

Each decision has a stable ID (D-N), assigned once and never reused. The specs state the result. This file holds the reasons.

| ID | Date | Decision | Reason |
|---|---|---|---|
| D-1 | 2026-12-11 | The app is SwiftUI, built with Swift Package Manager | Small, native, and opens Terminal in a few lines. Mike's Mac has Swift 6.3 from the Command Line Tools. Tauri would add Rust and a web build. |
| D-2 | 2026-12-11 | The engine stays TypeScript and reuses the POC code | The POC's runner, GitLab client, merge guard, and playbooks work and have tests. |
| D-3 | 2026-12-11 | The engine is a launchd service, separate from the app | Closing the app must not stop work. |
| D-4 | 2026-12-11 | Friday has its own repo and leaves the MAPS repo | Friday is a separate product from `/maps`. |
| D-5 | 2026-12-11 | Window and Dock badge only, no menu bar | Mike found the menu bar a poor place to work. |
| D-6 | 2026-12-11 | Fixed permission profiles in `dontAsk` mode, not disabled permissions | Andy Lin's platform uses fixed lists for unattended jobs. A misled agent with no checks could merge or approve. A probe on 2026-12-13 showed `dontAsk` runs Ion tests and refuses pushes. |
| D-7 | 2026-12-12 | Agents hold no write credentials, and the engine performs outward actions | A permission list cannot stop a script that an allowed interpreter runs. Removing the credential can. |
| D-8 | 2026-12-12 | Agent-created tasks wait for Mike's approval | A task prompt runs later with an agent's full permissions. An agent misled by hostile text could otherwise create one. |
| D-9 | 2026-12-12 | Reviews post directly, not as drafts | Mike is satisfied with his manual hand-offs of reviews to Claude and accepts the risk. |
| D-10 | 2026-12-12 | Friday never closes an MR | Closing is visible to colleagues and hard to undo. Disapproval escalates instead. |
| D-11 | 2026-12-12 | The network stays open for agents | Builds need package registries. Andy's sandboxed reviewers also keep network access. Agents hold no secrets to send. |
| D-12 | 2026-12-13 | Code jobs run on Bartleby as `quickwin`, other work on the Mac | Mike is not an admin on his MacBook, so it cannot have a second user. Mike works from home 90 to 95% of the time, and Bartleby keeps the MacBook's CPU and memory free. |
| D-13 | 2026-12-13 | `mike` owns every Bartleby file that `mike` runs, and the mirrors | An audit found that `quickwin` could change scripts and git hooks that `mike` runs, and `mike` has passwordless sudo. |
| D-14 | 2026-12-13 | Code returns from Bartleby as a git bundle | A bundle is plain data, with no config or hooks, so `mike` never runs git inside a folder that `quickwin` controls. |
| D-15 | 2026-12-13 | `mike` keeps passwordless sudo on Bartleby | Mike's choice. D-13 closes the path from `quickwin` to `mike` instead. |
| D-16 | 2026-12-13 | `quickwin` gets a legacy read-only token (`read_api`, `read_repository`) | Tested: reads work and writes return 403. Fine-grained tokens could limit it to Ion and Roost, but their coverage of git and job logs is not yet proven. |
| D-17 | 2026-12-13 | Clones are never trusted by Claude | A probe showed that Claude ignores a clone's repo settings in an untrusted folder. This keeps repo rules from widening a profile. |
| D-18 | 2026-12-13 | Store in `~/Library/Application Support/Friday/`, not `~/.friday/` | The POC uses `~/.friday/`, and both run side by side until v1 replaces the POC. |
| D-19 | 2026-12-13 | Tasks have a name, and the number stays internal | Mike mixes up task numbers. |
| D-20 | 2026-12-13 | Every review uses both Codex (through `code-reviewer-metarouter`) and Claude's `/code-review` | Two different reviewers give a broader view of each MR. |
| D-21 | 2026-12-13 | Rebase only on a conflict, including approved MRs | Every rebase starts a pipeline. An MR that is only behind still merges. Mike accepts the approval reset. |
| D-22 | 2026-12-13 | Live tests run in the private project `mike.andersen/friday-tests`, with synthetic code | Friday's test posts and pushes notify nobody. Company code stays out of a personal namespace. |
| D-23 | 2026-12-13 | Jobs are folders of files in the Friday repo checkout, read live | Mike edits prompts, skills, and schedules without a code change, and git keeps the history. |
| D-24 | 2026-12-13 | Schedules are cron lines with a time zone | One line states both the frequency and the working hours. |
| D-25 | 2026-12-13 | Profiles, actions, and exact command lines stay in code | One wrong edit could widen what agents may do. Changes to them go through a reviewed commit. |
| D-26 | 2026-12-13 | Guardrails attach to each Friday run, never globally | The POC's merge guard was a global plugin hook. It blocked Mike's own sessions from pushing to `main`, which was never intended. |
