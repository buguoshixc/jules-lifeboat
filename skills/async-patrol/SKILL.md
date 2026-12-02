---
name: async-patrol
description: >-
  Configures and runs 3 ready-to-use local asynchronous and scheduled code
  patrol workflows in Antigravity (dependency security updates, failing test
  auto-fix, and weekly code health check with draft PR) using /schedule,
  headless agy -p commands, or local Automations sidecars with strict Git
  branch and Draft PR safety guardrails. Use after migrating from Jules or
  whenever the user wants recurring local repository maintenance.
---

# Local Async Patrol Workflows

Replace cloud-hosted Jules recurring tasks with local, auditable Antigravity
patrols powered by `/schedule`, headless `agy -p`, or local Automations.

> **No cloud VM required:** Every patrol runs locally against your repository
> using your existing toolchain and GitHub CLI (`gh`) authentication.

## Mandatory Safety Guardrails (Apply to All 3 Patrols)

Every patrol prompt MUST enforce these five rules before touching a single file:

1. **Clean Workspace / Worktree Isolation:** Check `git status --porcelain`. If
   the main checkout is dirty, abort cleanly OR isolate the run in a temporary
   `git worktree` so developer work in progress is never overwritten.
2. **Dedicated Branch Naming:** Create a fresh branch from the latest default
   branch using `patrol/<type>-<YYYYMMDD>` (e.g., `patrol/deps-security-20261202`).
3. **Never Push Directly to Default Branches:** Never commit directly to, merge
   into, or force-push `main` or `master`.
4. **Verification Gate:** Run the project's lint/build/test suite after making
   changes. If there is nothing actionable OR verification fails after bounded
   retries, leave no broken PR — write a short diagnostic summary and exit cleanly.
5. **Draft PR Only:** Push the `patrol/*` branch and open a **Draft PR** via
   `gh pr create --draft` with a clear summary of changes, commands run, and
   verification results. Never enable auto-merge.

---

## Template 1: Dependency Security Update Patrol

Audits installed dependencies for high/critical advisories, applies minimal safe
patch/minor upgrades, runs the full test suite, and opens a Draft PR.

### A. Antigravity `/schedule` Prompt

Run inside an Antigravity session (or configure via `/schedule`):

```text
/schedule 0 9 * * 1 Run the Dependency Security Update Patrol on this repository:
1. Verify `git status --porcelain` is clean (if dirty, stop and report without modifying files).
2. Fetch origin and create branch `patrol/deps-security-$(date +%Y%m%d)` from `origin/main`.
3. Detect the package manager and run its read-only security audit (`npm audit`, `pnpm audit`, `pip-audit`, `cargo audit`, or `govulncheck`).
4. If high or critical vulnerabilities have non-breaking patch/minor fixes, apply the smallest targeted dependency updates. Skip major breaking upgrades and list them in the report instead.
5. Run the project's full test and build suite. If tests fail, revert unsafe bumps and report the failure instead of opening a PR.
6. If clean fixes pass all checks, commit, push the `patrol/*` branch, and open a Draft PR with `gh pr create --draft` listing fixed advisories, lockfile diff summary, and test output. Never push to `main`.
```

### B. Headless `agy -p` Command

Interactive-safe (prompts before privileged actions):

```bash
agy -p "Run the Dependency Security Update Patrol: verify clean git status, branch patrol/deps-security-$(date +%Y%m%d) from origin/main, run package security audit, apply minimal non-breaking high/critical fixes, run full tests, and if passing open a Draft PR with gh pr create --draft. Never push directly to main."
```

Unattended scheduled / CI runner variant (JSON output for logging):

```bash
agy -p "Run the Dependency Security Update Patrol: verify clean git status (abort if dirty), branch patrol/deps-security-$(date +%Y%m%d) from origin/main, run package security audit, apply minimal non-breaking high/critical fixes, verify tests pass, push branch and open a Draft PR with gh pr create --draft. Never push to main or auto-merge." \
  --dangerously-skip-permissions \
  --output-format json
```

---

## Template 2: Failing Test Auto-Fix Patrol

Runs the project's test suite on a schedule, diagnoses regressions vs. flaky
tests, applies a minimal verified fix, and opens a Draft PR with root-cause notes.

### A. Antigravity `/schedule` Prompt

```text
/schedule 0 2 * * 1-5 Run the Failing Test Auto-Fix Patrol on this repository:
1. Verify `git status --porcelain` is clean (if dirty, abort and report).
2. Fetch origin and create branch `patrol/test-autofix-$(date +%Y%m%d)` from `origin/main`.
3. Run the repository test suite (check AGENTS.md and .agents/skills/jules-env-setup/SKILL.md for the exact command).
4. If all tests pass, delete the temporary branch and exit with a green status summary.
5. For failures, re-run the failing test 2 times to distinguish deterministic regressions from timing/order flakes.
6. Implement the smallest targeted root-cause fix (never delete or weaken assertions to make tests pass), add or tighten a regression test if appropriate, and re-run the full suite.
7. Only if the full suite passes, push the `patrol/*` branch and open a Draft PR via `gh pr create --draft` containing the failing command, root cause, and verification logs. Never push to `main`.
```

### B. Headless `agy -p` Command

Interactive-safe:

```bash
agy -p "Run the Failing Test Auto-Fix Patrol: verify clean git status, branch patrol/test-autofix-$(date +%Y%m%d) from origin/main, run tests, exit cleanly if green; otherwise diagnose root cause (distinguishing flakes from regressions), apply minimal fix without weakening assertions, verify full suite passes, and open a Draft PR with gh pr create --draft. Never push directly to main."
```

Unattended scheduled variant:

```bash
agy -p "Run the Failing Test Auto-Fix Patrol: verify clean git status (abort if dirty), branch patrol/test-autofix-$(date +%Y%m%d) from origin/main, execute repository tests, exit cleanly if all pass; otherwise isolate root cause, apply minimal verified fix without skipping tests, confirm full suite green, push branch and open a Draft PR via gh pr create --draft. Never push to main." \
  --dangerously-skip-permissions \
  --output-format json
```

---

## Template 3: Weekly Code Health Patrol & Draft PR

Scans recent commits and hotspot files for lint/type warnings, dead code,
stale TODOs, and small low-risk hygiene wins, then opens a scoped weekly Draft PR.

### A. Antigravity `/schedule` Prompt

```text
/schedule 0 10 * * 5 Run the Weekly Code Health Patrol on this repository:
1. Verify `git status --porcelain` is clean (if dirty, abort and report).
2. Fetch origin and create branch `patrol/code-health-$(date +%Y%m%d)` from `origin/main`.
3. Inspect the last 7 days of commits (`git log --since="7 days ago" --stat`), hotspot files listed in `.agents/rules/jules-migrated.md` (if present), plus project linter and typechecker output.
4. Select at most 3 high-confidence, low-risk hygiene improvements (e.g., unused exports/imports, typecheck/lint warnings, broken docs links, or missing edge-case guards). Do not perform large behavioral rewrites.
5. Apply the scoped fixes and run the project's lint, typecheck, build, and test commands.
6. If checks pass and meaningful improvements were made, push the `patrol/*` branch and open a Draft PR with `gh pr create --draft` summarizing findings, fixes applied, and deferred items for human review. Never push to `main`.
```

### B. Headless `agy -p` Command

Interactive-safe:

```bash
agy -p "Run the Weekly Code Health Patrol: verify clean git status, branch patrol/code-health-$(date +%Y%m%d) from origin/main, audit last 7 days of commits plus linter/typecheck warnings and migrated hotspots, apply up to 3 low-risk hygiene fixes, verify lint and tests pass, and open a Draft PR with gh pr create --draft. Never push directly to main."
```

Unattended scheduled variant:

```bash
agy -p "Run the Weekly Code Health Patrol: verify clean git status (abort if dirty), branch patrol/code-health-$(date +%Y%m%d) from origin/main, audit recent commits, hotspots, and linter/typecheck output, apply at most 3 low-risk hygiene fixes, verify full lint/build/test suite passes, push branch and open a Draft PR via gh pr create --draft. Never push to main." \
  --dangerously-skip-permissions \
  --output-format json
```

---

## Choosing a Scheduling Backend

| Backend | Best For | Setup Location |
| :--- | :--- | :--- |
| **`/schedule` in Antigravity** | Fastest 5-minute smoke test and active workstation patrols | Paste any Template A prompt directly in chat |
| **OS Scheduler + `agy -p`** | Always-on headless execution via Linux/macOS `crontab` or Windows Task Scheduler | See [scheduling-recipes.md](./references/scheduling-recipes.md) |
| **Antigravity Automations (`sidecar.json`)** | Native scheduled background conversations with scoped least-privilege permissions | See [scheduling-recipes.md](./references/scheduling-recipes.md) |

## Quick Verification After Enabling a Patrol

1. Run the patrol prompt **once interactively** (without `--dangerously-skip-permissions`)
   to confirm `git`, your test runner, and `gh auth status` work smoothly.
2. Verify the patrol created a `patrol/*` branch (not `main`) and opened a
   **Draft** PR only after tests passed.
3. Inspect [scheduling-recipes.md](./references/scheduling-recipes.md) to wire
   the verified prompt into `crontab`, Windows Task Scheduler, or an
   Antigravity Automation sidecar.
