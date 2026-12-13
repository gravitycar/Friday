# Friday Specification: Overview

## Document Metadata
- **Version**: 0.1.0
- **Author**: Mike Andersen
- **Created**: 2026-12-13
- **Status**: Draft
- **Related Specs**: [02-tasks-and-engine.md](02-tasks-and-engine.md), [03-safety.md](03-safety.md), [04-app.md](04-app.md), [05-v1-jobs.md](05-v1-jobs.md), [06-configuration.md](06-configuration.md), [decisions.md](decisions.md)

## Executive Summary
Friday is Mike's personal assistant for routine engineering work. A background engine on Mike's MacBook runs scheduled jobs. Each job starts Claude Code agents that do the work, and a Mac app shows what Friday did and what needs Mike. Friday does as much as it can alone and brings Mike only the questions it cannot answer with confidence.

## User Story
As Mike, I want an assistant that reviews MRs for me, answers review comments on my MRs, fixes failed pipelines, and rebases my MRs, so that routine work gets done without my attention and I see only what needs me.

## Stakeholders
- **Primary**: Mike, the only user.
- **Secondary**: Mike's colleagues, who read the reviews and replies Friday posts in Mike's name.

## Context and Problem Statement

### Current State
- A proof of concept (POC) of Friday lives in the MAPS repo, in `plugins/friday/`. It runs Pipeline Watch, Review Responder, and Quick Wins through launchd, with a SwiftBar menu bar inbox.
- The POC proved the agent jobs and the Resume-in-Terminal action. The menu bar is a poor place to work, and the POC's Claude sandbox blocked dependency installs, which caused many escalations.
- MetaRouter expects engineers to hand routine work to agents.

### Desired State
- Friday lives in its own repo, `github.com/gravitycar/Friday`, and leaves the MAPS repo completely.
- A real Mac app with its own window replaces the menu bar.
- A task model records every unit of work, from creation to close.
- Agents run with fixed permissions, not with permission checks turned off.
- Work that needs a running Ion or Roost happens on Bartleby, a dedicated Ubuntu machine on Mike's home network.

## Architecture

Friday has five parts:

| Part | Where | What it does |
|---|---|---|
| Engine | Mac, launchd service | Scheduler, task store, GitLab and Shortcut clients, agent runner, outward actions |
| App | Mac, SwiftUI | Shows tasks, sends Mike's actions to the engine |
| MCP server | Mac, started per Claude session | Lets Claude sessions create tasks, read GitLab, and request outward actions |
| Bartleby runner | Bartleby, as user `quickwin` | Runs agents that build and test code |
| Job folders | Friday repo checkout | Each job's settings, schedule, prompt, skills, and playbooks, edited by Mike ([06-configuration.md](06-configuration.md)) |

- The engine is the only part that holds write credentials and the only part that acts on GitLab or Shortcut.
- The app holds no business rules. It reads state from the engine and sends every action through the engine.
- The engine keeps running when the app is closed.

The task model and the engine are in [02-tasks-and-engine.md](02-tasks-and-engine.md). Permissions, credentials, and Bartleby are in [03-safety.md](03-safety.md). The app is in [04-app.md](04-app.md). The first four jobs are in [05-v1-jobs.md](05-v1-jobs.md). Job configuration is in [06-configuration.md](06-configuration.md).

## Guiding Principles
1. **Autonomy first.** Friday finishes what it can without Mike. It escalates only when an answer is not available to it with confidence.
2. **One item per task.** Several questions on one task become one item for Mike, not several.
3. **Mike decides the risky steps.** Friday never merges, approves, or closes an MR.
4. **Fixed permissions.** Every agent runs with a written permission profile. Nothing runs with permission checks turned off.
5. **Names, not numbers.** Friday refers to every task by its name.

## Functional Requirements

### Repo and migration
- **FR-1**: All Friday code, job definitions, and docs live in the Friday repo.
- **FR-2**: The POC keeps running until Friday v1 passes its acceptance tests. Then the POC's launchd jobs and SwiftBar plugin are removed, and `plugins/friday/` is removed from the MAPS repo in a separate MAPS change.
- **FR-3**: Friday v1 covers the Ion and Roost repos only, plus the private test project in 05 FR-25.

## Non-Functional Requirements

### Security
- Specified in [03-safety.md](03-safety.md).

### Reliability
- An engine crash or Mac restart loses no task. On start, the engine marks runs that were in progress when it stopped as interrupted and handles them as 02 FR-19 states.

### Cost
- Every agent run has a budget cap in US dollars, set per job. The engine records the cost of each run on its task.

## Explicit Constraints (DO NOT)
- **DO-NOT-1**: Do NOT merge an MR or set auto-merge — Mike merges by hand.
- **DO-NOT-2**: Do NOT approve an MR — approval is Mike's judgment.
- **DO-NOT-3**: Do NOT close an MR — closing is visible and hard to undo.
- **DO-NOT-4**: Do NOT run an agent with permission checks turned off (`--dangerously-skip-permissions` or `bypassPermissions`) — see D-6.
- **DO-NOT-5**: Do NOT give an agent a GitLab or Shortcut write credential — the engine holds them.
- **DO-NOT-6**: Do NOT write a real token or secret into the repo or a document — use placeholders.
- **DO-NOT-7**: Do NOT add a menu bar item — the window and the Dock badge are the only surfaces.
- **DO-NOT-8**: Do NOT install a global hook, plugin, or setting that constrains Mike's own Claude sessions — Friday's guardrails are for Friday's agents only (D-26).

## Technical Context

### Existing Systems
- The POC engine is TypeScript on Node.js with SQLite. Its GitLab client, Shortcut client, merge guard, agent runner, and the Ion and Roost CI playbooks are reused (D-2).
- Claude Code runs agents through `claude -p`. Bartleby runs Claude Code with a long-lived `setup-token` login.
- The MAPS repo provides `/maps` and the `code-reviewer-metarouter` skill is in the MetaRouter Claude plugin.

### Architectural Constraints
- The app is SwiftUI, built with Swift Package Manager and the Command Line Tools, with no Xcode project. It is ad-hoc signed for Mike's Mac only (D-1).
- Mike is not an admin on his MacBook. Nothing in Friday may need sudo on the Mac.

## Acceptance Criteria
Each spec lists its own criteria. Release criteria for v1 as a whole:

1. **AC-1 — POC retired**: After v1 passes its acceptance tests, no POC launchd job or SwiftBar plugin is installed, and the MAPS repo has no `plugins/friday/` folder. **Owner:** MAPS
2. **AC-2 — No disabled permissions**: No code path in the repo starts `claude` with `--dangerously-skip-permissions` or `bypassPermissions`. **Owner:** MAPS **Scope:** cross-cutting

## Acceptance Tests
1. **AT-1 — POC retired**
   - **Verifies**: AC-1 — POC retired
   - **Method**: inspection
   - **Expected**: `launchctl list` shows no POC job, the SwiftBar plugin folder has no Friday plugin, and the MAPS repo tree has no `plugins/friday/`.
2. **AT-2 — No disabled permissions**
   - **Verifies**: AC-2 — No disabled permissions
   - **Method**: inspection
   - **Expected**: A search of the repo finds neither flag in any code that starts `claude`.

## Dependencies

### Upstream Dependencies
- Bartleby with the `quickwin` user, as the POC set it up, then hardened per [03-safety.md](03-safety.md).
- A GitLab personal access token for the engine, with the `api` scope, stored in the Mac Keychain.

### External Dependencies
- GitLab.com API, Claude Code CLI, macOS launchd, Terminal.app.

## Risks and Mitigations

| ID | Risk | Probability | Impact | Mitigation |
|----|------|-------------|--------|------------|
| RISK-1 | A prompt in an MR comment or code makes an agent act against Mike's interest | Med | High | No write credentials in agents. The engine checks every outward action ([03-safety.md](03-safety.md)) |
| RISK-2 | A poor review or reply posts in Mike's name | Med | Med | A "generated by Claude Code" note on every post. Mike accepts this risk (D-9) |
| RISK-3 | Friday hits the Claude usage limit and blocks Mike's own work | Med | Med | Pause on the limit, budget caps per run, concurrency limits (02 FR-16 to FR-18) |
| RISK-4 | Bartleby is off or offline | Low | Med | Bartleby jobs wait and retry, and Mac jobs continue (03 FR-20) |

## Out of Scope
- Quick Wins, follow-up stories, Slack scans, and free-form `/maps` runs. They are later jobs.
- Perch.
- Any user other than Mike, and any Mac other than Mike's MacBook.
- Distribution through the App Store or notarization.

## Open Questions
1. **OQ-1 — Codex for reviews**: RESOLVED 2026-12-13. Reviews use both Codex and `/code-review` (D-20).

## Appendices

### Glossary
- **Job**: A kind of work with a schedule and a prompt, such as Reviews.
- **Task**: One unit of work, such as one MR to review. Tasks are records in the engine's store.
- **Run**: One Claude Code session that works on a task.
- **Escalation**: A task in `needs feedback`, shown in the "Friday Needs Me" tab.
- **Outward action**: Any change outside Friday's own machines, such as a GitLab comment or a push.
- **Bartleby**: Mike's Ubuntu machine for build work. `quickwin` is the user that runs agents there.

### References
- Mike's notes: `~/Documents/Friday.md` (not in the repo).
- POC spec: MAPS repo, `docs/specs/13-friday.md` and `14-quick-wins.md`.
- Andy Lin's agent platform: `gitlab.com/andy_metarouter/claude-plugin`, the source of the fixed-permission approach (D-6).

### Version History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 0.1.0 | 2026-12-13 | Mike Andersen | Initial draft |
