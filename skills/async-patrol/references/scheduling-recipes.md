# Cross-Platform Scheduling Recipes for Async Patrols

Use these ready-to-adapt configurations after testing a patrol prompt once
interactively in your repository.

---

## 1. Linux / macOS (`crontab`) + `agy -p`

Open your user crontab with `crontab -e` and replace `/path/to/your-repo` and
`LOG_DIR` with absolute paths:

```cron
SHELL=/bin/bash
PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin

# Dependency Security Update Patrol — Mondays at 09:00
0 9 * * 1 cd /path/to/your-repo && mkdir -p "$HOME/.local/state/jules-lifeboat" && agy -p "Run the Dependency Security Update Patrol: verify clean git status (abort if dirty), branch patrol/deps-security-$(date +\%Y\%m\%d) from origin/main, run security audit, apply minimal non-breaking high/critical fixes, verify tests pass, push branch and open a Draft PR via gh pr create --draft. Never push to main." --dangerously-skip-permissions --output-format json >> "$HOME/.local/state/jules-lifeboat/deps-security.jsonl" 2>&1

# Failing Test Auto-Fix Patrol — Weekdays at 02:00
0 2 * * 1-5 cd /path/to/your-repo && mkdir -p "$HOME/.local/state/jules-lifeboat" && agy -p "Run the Failing Test Auto-Fix Patrol: verify clean git status (abort if dirty), branch patrol/test-autofix-$(date +\%Y\%m\%d) from origin/main, execute repository tests, exit cleanly if green; otherwise diagnose root cause, apply minimal verified fix, confirm full suite green, push branch and open a Draft PR via gh pr create --draft. Never push to main." --dangerously-skip-permissions --output-format json >> "$HOME/.local/state/jules-lifeboat/test-autofix.jsonl" 2>&1

# Weekly Code Health Patrol — Fridays at 10:00
0 10 * * 5 cd /path/to/your-repo && mkdir -p "$HOME/.local/state/jules-lifeboat" && agy -p "Run the Weekly Code Health Patrol: verify clean git status (abort if dirty), branch patrol/code-health-$(date +\%Y\%m\%d) from origin/main, inspect last 7 days of commits, hotspots, and linter/typecheck output, apply up to 3 low-risk hygiene fixes, verify tests pass, push branch and open a Draft PR via gh pr create --draft. Never push to main." --dangerously-skip-permissions --output-format json >> "$HOME/.local/state/jules-lifeboat/code-health.jsonl" 2>&1
```

> Note: In `crontab`, `%` characters must be escaped as `\%`.

---

## 2. Windows Task Scheduler (PowerShell) + `agy -p`

Save a wrapper script (for example, `C:\Users\<you>\jules-patrols\weekly-code-health.ps1`):

```powershell
$ErrorActionPreference = "Stop"
$RepoPath = "D:\repos\my-project"
$LogDir = Join-Path $env:LOCALAPPDATA "jules-lifeboat\logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$DateStamp = Get-Date -Format "yyyyMMdd"
$LogFile = Join-Path $LogDir "code-health-$DateStamp.json"

Push-Location $RepoPath
try {
  $Prompt = "Run the Weekly Code Health Patrol: verify clean git status (abort if dirty), branch patrol/code-health-$DateStamp from origin/main, inspect recent commits and linter/typecheck warnings, apply up to 3 low-risk hygiene fixes, verify tests pass, push branch and open a Draft PR via gh pr create --draft. Never push directly to main."
  & agy -p $Prompt --dangerously-skip-permissions --output-format json *> $LogFile
} finally {
  Pop-Location
}
```

Register a weekly Friday 10:00 AM scheduled task:

```powershell
$Action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$env:USERPROFILE\jules-patrols\weekly-code-health.ps1`""
$Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Friday -At 10:00am
Register-ScheduledTask `
  -TaskName "JulesLifeboat-WeeklyCodeHealth" `
  -Action $Action `
  -Trigger $Trigger `
  -Description "Runs local Antigravity weekly code health patrol and opens a Draft PR."
```

---

## 3. Antigravity Automations (`sidecar.json` Draft)

To run a patrol as a native Antigravity scheduled background conversation, save
a file at `~/.gemini/config/sidecars/<patrol-id>/sidecar.json` (replace the
IANA timezone, workspace URI, and repository test/audit commands with your exact
verified values — **never** use broad wildcards such as `command(*)`):

### Example: Weekly Code Health Patrol (`~/.gemini/config/sidecars/patrol-code-health/sidecar.json`)

```json
{
  "builtin": "schedule",
  "args": [
    "CRON_TZ=America/New_York 0 10 * * 5",
    "agentapi",
    "new-conversation",
    "--",
    "Run the Weekly Code Health Patrol in this workspace: check git status --porcelain (abort if dirty), create branch patrol/code-health-YYYYMMDD from origin/main, inspect commits from the last 7 days plus lint/typecheck output and .agents/rules/jules-migrated.md hotspots, apply at most 3 low-risk hygiene fixes, verify tests pass, push the patrol/* branch, and open a Draft PR via gh pr create --draft. Never push directly to main."
  ],
  "restart_policy": "always",
  "display_name": "Weekly Code Health Patrol",
  "description": "Every Friday at 10:00 AM (America/New_York), audits recent code health and opens a scoped Draft PR if tests pass.",
  "agent_permissions": {
    "workspace_uris": [
      "file:///absolute/path/to/your-repo"
    ],
    "access_grants": [
      "command(git status)",
      "command(git fetch)",
      "command(git checkout)",
      "command(git log)",
      "command(git diff)",
      "command(git add)",
      "command(git commit)",
      "command(git push)",
      "command(gh pr create)",
      "command(npm test)"
    ]
  }
}
```

### Example: Dependency Security Patrol (`~/.gemini/config/sidecars/patrol-deps-security/sidecar.json`)

```json
{
  "builtin": "schedule",
  "args": [
    "CRON_TZ=America/New_York 0 9 * * 1",
    "agentapi",
    "new-conversation",
    "--",
    "Run the Dependency Security Update Patrol in this workspace: check git status --porcelain (abort if dirty), create branch patrol/deps-security-YYYYMMDD from origin/main, run npm audit, apply minimal non-breaking patch/minor fixes for high/critical advisories, run npm test, and if green push the patrol/* branch and open a Draft PR via gh pr create --draft. Never push directly to main."
  ],
  "restart_policy": "always",
  "display_name": "Weekly Dependency Security Patrol",
  "description": "Every Monday at 9:00 AM (America/New_York), audits dependencies for high/critical advisories and opens a verified Draft PR.",
  "agent_permissions": {
    "workspace_uris": [
      "file:///absolute/path/to/your-repo"
    ],
    "access_grants": [
      "command(git status)",
      "command(git fetch)",
      "command(git checkout)",
      "command(git diff)",
      "command(git add)",
      "command(git commit)",
      "command(git push)",
      "command(gh pr create)",
      "command(npm audit)",
      "command(npm update)",
      "command(npm test)"
    ]
  }
}
```

> Enable any newly created sidecar manually in the Antigravity **Automations**
> dashboard after verifying permissions with a single test run.
