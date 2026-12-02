<p align="center">
  <img src="./assets/logo.svg" alt="Jules Lifeboat Logo" width="128" height="128" />
</p>

<h1 align="center">Jules Lifeboat (<code>jules-lifeboat</code>)</h1>

<p align="center">
  <strong>One-command migration from local Google Jules CLI exports to native Antigravity configs, plus local async code patrols with Draft PRs.</strong><br />
  一键将即将关停的 Google Jules 本地导出数据迁移到 Antigravity 原生配置，并跑起本地定时巡检与自动开 Draft PR 工作流。
</p>

<p align="center">
  <a href="#中文文档">中文文档</a> · <a href="#english-documentation">English Documentation</a>
</p>

---

## 中文文档

### 为什么需要 Jules Lifeboat？

Google Jules 将于 **2026-12-31** 彻底关停。虽然你的代码分支和 PR 仍在 GitHub 中，但长期沉淀在 Jules 中的**仓库记忆、环境初始化脚本、历史任务上下文/未合入补丁以及定时巡检配置**都需要安全迁出。

**Jules Lifeboat** 是一个纯本地、零外部依赖的 Antigravity 插件，帮你在 **5 分钟内** 把本地 `~/jules-export` 目录平滑转换为 Antigravity 原生结构，并立即跑通本地定时巡检与自动开草稿 PR。

### 功能边界

#### 做什么
1. **本地导出解析与无损迁移（`migrate-jules` 技能 + `scripts/parse-jules-export.mjs`）**
   - 同时支持账号级多仓库目录（如 `~/jules-export`，支持 `--repo` 或按 `.git/config` 远程地址与目录名自动匹配）以及单仓库导出目录，并兼容常见文件名变体（`repo-memory.md`/`memory.md`/`memories.json`、`setup-script.sh`/`setup.sh`、`sessions/*.json` 与分目录 `summary.md`/`*.diff`）。
   - 自动映射生成目标仓库内的：
     - `AGENTS.md`（采用 `<!-- jules-lifeboat:start/end -->` 托管区块，首次触及已有文件时自动创建 `AGENTS.md.pre-jules.bak` 备份，重复执行严格幂等且绝不覆写区块外的用户原文）。
     - `.agents/rules/jules-migrated.md`（符合 Antigravity 逗号分隔字符串 `globs` 规范，严格控制在 24 KB 规则上限内）。
     - `.agents/skills/jules-env-setup/SKILL.md`（转换后的脱敏初始化步骤、检测到的工具链与构建/测试命令）。
     - `.agents/jules-archive/patches/`（默认归档未合入补丁及 `INDEX.md` 检查指引，可用 `--no-archive-patches` 关闭）。
     - `JULES_MIGRATION_REPORT.md`（完整《迁移完成与待补项报告》，含脱敏后的待补环境变量清单、由 `scheduled-tasks.json` 转译的 `/schedule` 与 `agy -p` 建议以及 5 分钟验收清单）。
   - **严格密钥脱敏**：绝不将 `env-variables.json` 或脚本中的明文 Token/密码写入任何生成文件或终端输出，仅保留变量名与轮换建议。
2. **开箱即用的 3 套本地异步/定时巡检模板（`async-patrol` 技能）**
   - 依赖安全更新巡检（`patrol/deps-security-*`）
   - 失败测试自动修复（`patrol/test-autofix-*`）
   - 代码健康周检并生成草稿 PR（`patrol/code-health-*`）
   - 每套模板同时提供 `/schedule` 提示词、`agy -p` Headless 命令（含 Linux/macOS `crontab`、Windows Task Scheduler 示例）及可选的 Antigravity Automations `sidecar.json` 最小权限草稿，并强制内置 `patrol/*` 分支隔离、测试验收门禁与仅开 Draft PR 安全护栏。

#### 明确不做
- **绝不调用任何 Jules 线上或未公开 API**，不爬取网页，严格只读取用户已经导出的本地文件。
- **不自建云端 VM 沙箱或远程服务器**，完全依托 Antigravity 本地 `/schedule`、`agy -p` Headless 模式与本地 Automations。

### 安装与校验

```bash
# 1. 直接从 GitHub 安装到 Antigravity
agy plugin install https://github.com/buguoshixc/jules-lifeboat

# 或从本地克隆目录校验并安装
agy plugin validate --strict .
agy plugin install .

# 2. 运行内置自动化测试（含 E2E、幂等性、密钥脱敏与本地规范严格校验，无需 npm install）
npm test
```

> 运行环境要求：Node.js `>= 20`（零第三方 npm 依赖）。

### 5 分钟验收示例

你可以直接用仓库自带的逼真 Mock 夹具 `tests/fixtures/mock-jules-export/` 体验完整流程：

```bash
# 步骤 1：先执行 dry-run 预览（零磁盘写入）
node scripts/parse-jules-export.mjs \
  --source ./tests/fixtures/mock-jules-export \
  --target /tmp/demo-payments-repo \
  --repo acme-payments-api \
  --dry-run

# 步骤 2：正式执行迁移并生成报告
node scripts/parse-jules-export.mjs \
  --source ./tests/fixtures/mock-jules-export \
  --target /tmp/demo-payments-repo \
  --repo acme-payments-api

# 步骤 3：查看生成的报告与原生配置
# - /tmp/demo-payments-repo/AGENTS.md
# - /tmp/demo-payments-repo/.agents/rules/jules-migrated.md
# - /tmp/demo-payments-repo/.agents/skills/jules-env-setup/SKILL.md
# - /tmp/demo-payments-repo/.agents/jules-archive/patches/INDEX.md
# - /tmp/demo-payments-repo/JULES_MIGRATION_REPORT.md

# 步骤 4：在目标仓库跑通首次本地巡检（示例为代码健康周检）
agy -p "Run the Weekly Code Health Patrol: verify clean git status, branch patrol/code-health-$(date +%Y%m%d) from origin/main, audit recent commits and linter output, apply up to 3 low-risk fixes, verify tests pass, and open a Draft PR with gh pr create --draft. Never push directly to main."
```

### CLI 参数速查 (`scripts/parse-jules-export.mjs`)

| 参数 | 说明 |
| :--- | :--- |
| `--source <export-dir>` | **必填**。Jules 本地导出根目录（如 `~/jules-export`）或单个仓库导出目录。 |
| `--target <project-dir>` | **必填**。目标项目根目录。 |
| `--repo <name>` | 可选。在多仓库导出中显式指定仓库名（省略时自动按 `.git/config` remote 或目录名匹配）。 |
| `--report <path>` | 可选。自定义迁移报告路径（默认 `<target>/JULES_MIGRATION_REPORT.md`）。 |
| `--archive-patches` / `--no-archive-patches` | 是否将未合入补丁归档到 `.agents/jules-archive/patches/`（默认开启）。 |
| `--dry-run` | 仅计算并输出迁移计划，不创建或修改任何文件。 |
| `--json` | 向 stdout 输出机器可读的 JSON 摘要（不含任何明文密钥）。 |

---

## English Documentation

### Why Jules Lifeboat?

Google Jules shuts down permanently on **December 31, 2026**. While your Git branches and pull requests remain safe on GitHub, the operational context stored inside Jules — **repository memories, setup scripts, historical session diffs, and scheduled task definitions** — must be migrated locally before shutdown.

**Jules Lifeboat** is a local-only, zero-dependency Antigravity plugin that converts your local `~/jules-export` archive into native Antigravity customizations and gets your first scheduled local code patrol running in **under 5 minutes**.

### Scope Boundaries

#### What It Does
1. **Lossless Local Export Migration (`migrate-jules` skill + `scripts/parse-jules-export.mjs`)**
   - Supports both account-level multi-repo exports (`~/jules-export`, with `--repo` or automatic matching via `.git/config` remote URL / directory name) and single-repo export folders, tolerating common filename variants (`repo-memory.md`/`memory.md`/`memories.json`, `setup-script.sh`/`setup.sh`, `sessions/*.json`, and per-session directories with `summary.md`/`*.diff`).
   - Generates native Antigravity project files:
     - `AGENTS.md` using a delimited managed block (`<!-- jules-lifeboat:start/end -->`). Existing user content is backed up once to `AGENTS.md.pre-jules.bak` and never overwritten; re-runs are strictly idempotent.
     - `.agents/rules/jules-migrated.md` with valid comma-separated string `globs` frontmatter and a hard cap below Antigravity's 24 KB rule budget.
     - `.agents/skills/jules-env-setup/SKILL.md` with detected toolchains, redacted setup commands, and build/test commands.
     - `.agents/jules-archive/patches/` for unmerged session patches plus `INDEX.md` (`git apply --check` guide; disable with `--no-archive-patches`).
     - `JULES_MIGRATION_REPORT.md` listing migrated artifacts, redacted credential names needing manual restoration, bridged `/schedule` + `agy -p` commands converted from `scheduled-tasks.json`, session hotspots, and a 5-minute verification checklist.
   - **Strict secret redaction:** Raw values from `env-variables.json` or inline secrets in setup scripts are never written to any generated file or stdout.
2. **3 Ready-to-Use Local Async Patrol Templates (`async-patrol` skill)**
   - **Dependency Security Update Patrol** (`patrol/deps-security-*`)
   - **Failing Test Auto-Fix Patrol** (`patrol/test-autofix-*`)
   - **Weekly Code Health Patrol & Draft PR** (`patrol/code-health-*`)
   - Each template ships copyable `/schedule` prompts, `agy -p` headless CLI commands (plus Linux/macOS `crontab`, Windows Task Scheduler, and least-privilege Antigravity `sidecar.json` recipes in `skills/async-patrol/references/scheduling-recipes.md`), and enforces clean-tree / worktree checks, dedicated `patrol/*` branches, passing test gates, and Draft PRs only (`gh pr create --draft`).

#### Explicitly Out of Scope
- **No Jules online or undocumented API calls** — strictly operates on local files you already exported.
- **No self-hosted cloud VM sandbox** — runs locally using Antigravity `/schedule`, `agy -p`, and local Automations.

### Installation & Validation

```bash
# 1. Install directly from GitHub in Antigravity
agy plugin install https://github.com/buguoshixc/jules-lifeboat

# Or validate and install from a local clone
agy plugin validate --strict .
agy plugin install .

# 2. Run the full zero-dependency automated test suite (Node.js >= 20)
npm test
```

### 5-Minute Acceptance Walkthrough

Try the full pipeline immediately against the realistic bundled fixture in `tests/fixtures/mock-jules-export/`:

```bash
# Step 1: Preview without modifying any files
node scripts/parse-jules-export.mjs \
  --source ./tests/fixtures/mock-jules-export \
  --target /tmp/demo-payments-repo \
  --repo acme-payments-api \
  --dry-run

# Step 2: Execute migration
node scripts/parse-jules-export.mjs \
  --source ./tests/fixtures/mock-jules-export \
  --target /tmp/demo-payments-repo \
  --repo acme-payments-api

# Step 3: Inspect generated native Antigravity artifacts & report
# - /tmp/demo-payments-repo/AGENTS.md
# - /tmp/demo-payments-repo/.agents/rules/jules-migrated.md
# - /tmp/demo-payments-repo/.agents/skills/jules-env-setup/SKILL.md
# - /tmp/demo-payments-repo/.agents/jules-archive/patches/INDEX.md
# - /tmp/demo-payments-repo/JULES_MIGRATION_REPORT.md

# Step 4: Smoke-test a local patrol in your target repository
agy -p "Run the Weekly Code Health Patrol: verify clean git status, branch patrol/code-health-$(date +%Y%m%d) from origin/main, audit recent commits and linter output, apply up to 3 low-risk fixes, verify tests pass, and open a Draft PR with gh pr create --draft. Never push directly to main."
```

### CLI Reference (`scripts/parse-jules-export.mjs`)

| Flag | Description |
| :--- | :--- |
| `--source <export-dir>` | **Required.** Path to the local Jules export root (`~/jules-export`) or a single-repo export directory. |
| `--target <project-dir>` | **Required.** Path to the target project root. |
| `--repo <name>` | Optional. Explicitly choose a repository in a multi-repo export (auto-matches `.git/config` remote or directory name when omitted). |
| `--report <path>` | Optional. Override migration report output path (default: `<target>/JULES_MIGRATION_REPORT.md`). |
| `--archive-patches` / `--no-archive-patches` | Toggle archiving unmerged patches into `.agents/jules-archive/patches/` (enabled by default). |
| `--dry-run` | Compute and display the migration plan without writing any files or directories. |
| `--json` | Print a machine-readable JSON summary to stdout (guaranteed zero raw secrets). |

### Repository Layout

```text
jules-lifeboat/
├── plugin.json
├── package.json
├── README.md
├── assets/
│   └── logo.svg
├── scripts/
│   └── parse-jules-export.mjs
├── skills/
│   ├── migrate-jules/
│   │   ├── SKILL.md
│   │   └── references/export-format-mapping.md
│   └── async-patrol/
│       ├── SKILL.md
│       └── references/scheduling-recipes.md
└── tests/
    ├── fixtures/mock-jules-export/
    ├── migrate-e2e.test.mjs
    └── validate-plugin.test.mjs
```
