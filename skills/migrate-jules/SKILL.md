---
name: migrate-jules
description: >-
  Migrates a local Google Jules Tools CLI export folder (such as ~/jules-export
  or a single-repository export) into Antigravity native AGENTS.md,
  .agents/rules/jules-migrated.md, .agents/skills/jules-env-setup/SKILL.md, an
  unmerged patch archive, and a migration checklist report with strict secret
  redaction. Use when the user wants to import, convert, or rescue data
  exported from Google Jules before its 2026-12-31 shutdown.
---

# Migrate Google Jules Local Export

Convert a user-exported local Jules folder into native Antigravity project
customizations without losing existing repository instructions or leaking
credentials.

> **Strict local-only boundary:** Never call Jules online or undocumented APIs,
> never scrape Jules web pages, and never read raw secret values back into chat
> or commit them to Git. Operate exclusively on local files the user already
> exported.

## Prerequisites

- Node.js `>= 20` (zero external npm packages required).
- A local Jules export folder (default `~/jules-export`, or a single-repository
  export directory).
- Target Git repository / workspace directory where Antigravity configurations
  should be generated.

## Step-by-Step Runbook

### 1. Locate the Export Directory & Target Repository

Confirm two local paths with the user if not already stated:
- `--source <export-dir>`: path to the local Jules export (e.g., `~/jules-export`).
- `--target <project-dir>`: path to the target project root (typically `.`).

Do **not** open or echo `env-variables.json` contents into the conversation; let
the parser extract variable names and redact every literal value automatically.

### 2. Run a Dry-Run Preview First

Always run `--dry-run` before writing files so the user can inspect repository
matching, planned backups, redacted variable counts, and scheduled tasks:

```bash
node <plugin_root>/scripts/parse-jules-export.mjs \
  --source ~/jules-export \
  --target . \
  --dry-run
```

If the export contains multiple repositories and the target folder has no
matching `.git/config` remote or directory name, the script exits with the exact
list of discovered repository names. Re-run with `--repo <name>`:

```bash
node <plugin_root>/scripts/parse-jules-export.mjs \
  --source ~/jules-export \
  --target . \
  --repo owner-repo \
  --dry-run
```

For machine-readable inspection, append `--json`.

### 3. Execute the Idempotent Migration

Once the dry-run plan looks right, run without `--dry-run`:

```bash
node <plugin_root>/scripts/parse-jules-export.mjs \
  --source ~/jules-export \
  --target . \
  [--repo <name>] \
  [--report ./JULES_MIGRATION_REPORT.md] \
  [--archive-patches | --no-archive-patches]
```

This creates or safely updates:
1. **`AGENTS.md`** — Appends or updates ONLY the delimited managed block
   (`<!-- jules-lifeboat:start -->` ... `<!-- jules-lifeboat:end -->`). If an
   existing `AGENTS.md` had no markers, creates a one-time backup at
   `AGENTS.md.pre-jules.bak` and preserves every byte of user text untouched.
2. **`.agents/rules/jules-migrated.md`** — Distilled conventions, session
   lessons, and hotspot files with a valid comma-separated string `globs:`
   frontmatter field and strictly capped under Antigravity's 24 KB rule limit.
3. **`.agents/skills/jules-env-setup/SKILL.md`** — Converted local setup
   runbook from `setup-script.sh` / `setup.sh` with all inline secrets redacted,
   detected toolchains, and build/test commands.
4. **`.agents/jules-archive/patches/`** *(enabled by default)* — Archived
   unmerged/open session patches plus `INDEX.md` with `git apply --check`
   instructions. Pass `--no-archive-patches` to skip.
5. **`JULES_MIGRATION_REPORT.md`** — Full checklist covering migrated files,
   redacted environment variable names needing manual setup, bridged
   `/schedule` + `agy -p` commands from `scheduled-tasks.json`, historical
   session summary, and a 5-minute verification checklist.

Re-running the command is **idempotent**: user edits outside the managed
markers stay intact, and backups are not overwritten.

### 4. Walk Through Manual Credentials & Key Rotation

Read `JULES_MIGRATION_REPORT.md` (which contains **zero** secret values) and
help the user complete Section 3:
- Re-supply required environment variables locally via a secret manager, OS
  keychain, `gh auth login`, or a `.gitignore`-protected `.env` file.
- Remind the user to **rotate** any keys that existed in plaintext inside
  `~/jules-export/env-variables.json` or `setup-script.sh`, and keep the raw
  `~/jules-export` folder outside any Git repository.

### 5. Verify Restoration & Hand Off to Local Patrols

Guide the user through a 5-minute smoke test:
1. Review `.agents/skills/jules-env-setup/SKILL.md` commands before running them
   locally and run the repository's narrowest test command.
2. Verify project memory is active by asking Antigravity to summarize the
   repository's conventions from `AGENTS.md` and `.agents/rules/jules-migrated.md`.
3. If `JULES_MIGRATION_REPORT.md` bridged any Jules `scheduled-tasks.json`
   entries — or the user wants recurring maintenance — switch to the
   **`async-patrol`** skill to configure `/schedule`, `agy -p`, or a local
   automation sidecar.

## Script & Format References

- Parser CLI implementation: [parse-jules-export.mjs](../../scripts/parse-jules-export.mjs)
- Supported Jules export layouts, filename variants, and mapping rules:
  [export-format-mapping.md](./references/export-format-mapping.md)
