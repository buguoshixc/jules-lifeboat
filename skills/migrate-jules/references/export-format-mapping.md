# Jules Export Format & Antigravity Mapping Reference

This reference documents all local Jules export layouts supported by
`scripts/parse-jules-export.mjs`, how files map to Antigravity native
customizations, and the safety invariants enforced during migration.

## 1. Supported Export Layouts

### A. Account-Level Multi-Repo Export (`~/jules-export`)

```text
~/jules-export/
├── settings.json                 # Global preferences (redacted on load)
├── env-variables.json            # Also accepts env.json, environment-variables.json, .env
├── scheduled-tasks.json          # Also accepts schedules.json, tasks.json
└── repositories/                 # Also accepts repos/
    ├── <owner>-<repo>/           # Flat layout
    └── <owner>/<repo>/           # Nested owner/repo layout
```

Repository selection priority:
1. Explicit `--repo <name>` (case-insensitive match against folder name,
   `<owner>/<repo>`, `<owner>-<repo>`, or `<repo>` suffix).
2. Auto-match against target `<project>/.git/config` remote URL (`origin` first)
   or target directory basename.
3. Single repository auto-selection when only one repo exists in the export.
4. Actionable failure listing every discovered repository if ambiguous.

### B. Single-Repository Export Directory

Point `--source` directly at a single repository export folder containing any
combination of memory, setup script, sessions, or patch files.

## 2. File Variant & Target Mapping

| Jules Export Input (Variants Supported) | Antigravity Target Output | Notes & Invariants |
| :--- | :--- | :--- |
| `repo-memory.md`, `memory.md`, `MEMORY.md`, `memories.md`, `memories.json`, `memory.json`, `context.md` | `AGENTS.md` (managed block) + `.agents/rules/jules-migrated.md` | JSON memory is converted into structured Markdown bullets. `AGENTS.md` managed block capped `< 18 KB`; rule file strictly `< 24 KB`. |
| `setup-script.sh`, `setup.sh`, `init.sh`, `environment-setup.sh`, `setup-script.ps1`, or `repo.json`/`metadata.json` `setupScript` | `.agents/skills/jules-env-setup/SKILL.md` | Frontmatter `name: jules-env-setup`. All inline secret assignments are redacted; includes detected toolchains and build/test commands. |
| `env-variables.json`, `env.json`, `environment-variables.json`, `.env`, plus `$VAR` / `export KEY=...` in setup script | `JULES_MIGRATION_REPORT.md` (Section 3) + setup skill variable table | **Zero secret values written anywhere.** Only variable names, sources, and rotation advice are recorded. |
| `sessions/*.json`, `sessions/<id>/` (`session.json`, `metadata.json`, `summary.md`, `prompt.md`, `plan.md`, `*.diff`, `*.patch`), plus loose `patches/*.patch`, `diffs/*.diff`, or root `*.diff`/`*.patch` | Session lessons & hotspots in `.agents/rules/jules-migrated.md` + unmerged patches in `.agents/jules-archive/patches/` + report Section 5 | Merged sessions contribute lessons/hotspots only; unmerged/open/pending/failed sessions and loose diffs are archived as `.patch` files with `INDEX.md` (disable with `--no-archive-patches`). |
| `scheduled-tasks.json`, `schedules.json`, `tasks.json` (global + repo-level) | `JULES_MIGRATION_REPORT.md` (Section 4) | Filters global schedules to the matched repository (or global tasks). Translates each into ready-to-copy `/schedule` and `agy -p` commands with `patrol/*` + Draft PR guardrails. |

## 3. Idempotency & Backup Policy

- **`AGENTS.md`**:
  - First run on an existing file without markers creates `AGENTS.md.pre-jules.bak`
    (never overwritten on subsequent runs) and appends
    `<!-- jules-lifeboat:start --> ... <!-- jules-lifeboat:end -->`.
  - Subsequent runs replace ONLY the content between markers; any user text
    above or below the markers is preserved byte-for-byte.
- **`.agents/rules/jules-migrated.md`** & **`.agents/skills/jules-env-setup/SKILL.md`**:
  - Marked with `<!-- jules-lifeboat:managed -->`.
  - If a pre-existing file does not contain the marker, a one-time
    `<file>.pre-jules.bak` backup is created before taking ownership.
- **Rules `globs` Syntax**:
  - Generated `.agents/rules/jules-migrated.md` always emits `globs` as a single
    quoted comma-separated string (for example:
    `globs: "**/*.ts, **/*.tsx, **/*.js, package.json"`), never as a YAML list,
    satisfying `agy plugin validate --strict`.

## 4. Redaction Rules

The parser collects all literal values from environment files and inline
sensitive assignments, then scrubs:
- Exact collected secret literals (longest-first) and embedded database URL
  passwords.
- Known provider token formats (`ghp_`, `gho_`, `github_pat_`, `sk-`,
  `sk_test_`, `sk_live_`, `AIza`, `xoxb-`, `xoxp-`, PEM private key blocks,
  `Bearer ...`, `Authorization: ...`).
- Shell and JSON sensitive assignments (e.g., `export API_SECRET=...`,
  `"apiKey": "..."`) while preserving benign fields such as `"author"`.
