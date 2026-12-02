import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AGENTS_END,
  AGENTS_START,
  MANAGED_MARKER,
  detectRepoCandidates,
  migrateJulesExport,
  parseCliArgs,
  redactText,
} from '../scripts/parse-jules-export.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(TESTS_DIR, '..');
const SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'parse-jules-export.mjs');
const FIXTURE_DIR = path.join(TESTS_DIR, 'fixtures', 'mock-jules-export');
const PAYMENTS_REPO = 'acme-payments-api';

const MOCK_SECRETS = [
  'ghp_mockSecretToken1234567890abcdef',
  'sk_test_mock_999999abcdef',
  'superSecretPass42',
  'hardcoded_leak_xyz_9876',
];
const MOCK_SECRET_NAMES = [
  'GITHUB_TOKEN',
  'STRIPE_SECRET_KEY',
  'DATABASE_URL',
  'WEBHOOK_SIGNING_SECRET',
];

const tempDirs = new Set();

function makeTemp(prefix = 'jules-lifeboat-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function makeProject(prefix = 'jules-lifeboat-target-') {
  const root = makeTemp(prefix);
  const target = path.join(root, 'project');
  fs.mkdirSync(target, { recursive: true });
  return target;
}

function readFile(...parts) {
  return fs.readFileSync(path.join(...parts), 'utf8');
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const visit = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (entry.isFile()) files.push(entryPath);
    }
  };
  visit(dir);
  return files.sort();
}

function readTree(dir) {
  return walkFiles(dir).map((file) => ({
    relative: path.relative(dir, file).replace(/\\/g, '/'),
    bytes: fs.readFileSync(file).toString('base64'),
  }));
}

function bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function managedAgentsBlock(content) {
  const start = content.indexOf(AGENTS_START);
  const end = content.indexOf(AGENTS_END, start);
  assert.notEqual(start, -1, 'AGENTS.md must contain the start marker');
  assert.notEqual(end, -1, 'AGENTS.md must contain the end marker');
  return content.slice(start, end + AGENTS_END.length);
}

function frontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, 'file must start with YAML frontmatter');
  return match[1];
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

test('multi-repo migration generates accurate artifacts and filters schedules', () => {
  const target = makeProject();
  const result = migrateJulesExport({
    source: FIXTURE_DIR,
    target,
    repo: PAYMENTS_REPO,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.selectedRepo, PAYMENTS_REPO);
  assert.equal(result.summary.memorySections > 0, true);
  assert.equal(result.summary.setupSteps > 0, true);
  assert.equal(result.summary.sessions, 3);
  assert.equal(result.summary.archivedPatches, 2);
  assert.equal(result.summary.scheduledTasks, 2);
  assert.equal(result.summary.skippedScheduledTasks, 1);

  const agentsPath = path.join(target, 'AGENTS.md');
  const rulesPath = path.join(target, '.agents', 'rules', 'jules-migrated.md');
  const skillPath = path.join(
    target,
    '.agents',
    'skills',
    'jules-env-setup',
    'SKILL.md',
  );
  const reportPath = path.join(target, 'JULES_MIGRATION_REPORT.md');
  const archiveDir = path.join(target, '.agents', 'jules-archive', 'patches');

  for (const filePath of [agentsPath, rulesPath, skillPath, reportPath, archiveDir]) {
    assert.equal(fs.existsSync(filePath), true, `expected ${filePath} to exist`);
  }

  const agents = readFile(agentsPath);
  assert.match(agents, /Acme Payments API/);
  assert.match(agents, /Node 22/);
  assert.match(agents, /webhook idempotency/i);
  assert.match(agents, /pnpm install --frozen-lockfile/);
  assert.match(agents, /postgres/i);
  assert.ok(agents.includes(AGENTS_START));
  assert.ok(agents.includes(AGENTS_END));
  assert.equal(agents.split(AGENTS_START).length - 1, 1);
  assert.equal(agents.split(AGENTS_END).length - 1, 1);

  const rules = readFile(rulesPath);
  assert.ok(rules.includes(MANAGED_MARKER));
  assert.match(rules, /Webhook idempotency rules/i);
  assert.match(rules, /src\/webhooks\/retry\.ts/);
  assert.match(rules, /Session lessons/i);
  assert.match(rules, /Hotspot files/i);

  const skill = readFile(skillPath);
  assert.match(skill, /corepack enable/);
  assert.match(skill, /pnpm install --frozen-lockfile/);
  assert.match(skill, /docker compose up -d postgres/);
  assert.match(skill, /pnpm test/);
  assert.match(skill, /export WEBHOOK_SIGNING_SECRET="\[REDACTED\]"/);
  assert.match(skill, /Safety warning/i);

  const archived = fs
    .readdirSync(archiveDir)
    .filter((name) => name.endsWith('.patch'))
    .sort();
  assert.deepEqual(archived, [
    'sess-002-upgrade-zod.patch',
    'sess-003-flaky-ledger-test.patch',
  ]);
  assert.equal(archived.includes('sess-001-fix-webhook-retry.patch'), false);

  const directoryVariantPatch = readFile(
    archiveDir,
    'sess-003-flaky-ledger-test.patch',
  );
  assert.match(directoryVariantPatch, /src\/ledger\/balance\.ts/);
  assert.match(directoryVariantPatch, /tests\/ledger\/balance\.test\.ts/);

  const index = readFile(archiveDir, 'INDEX.md');
  assert.match(index, /git apply --check/);
  assert.match(index, /sess-002-upgrade-zod\.patch/);
  assert.match(index, /sess-003-flaky-ledger-test\.patch/);

  const report = readFile(reportPath);
  assert.match(report, /## 1\. Migration Overview/);
  assert.match(report, /## 2\. Automatically Migrated Files/);
  assert.match(report, /## 3\. Manual Action Required/);
  assert.match(report, /## 4\. Scheduled Tasks Bridge/);
  assert.match(report, /## 5\. Historical Sessions & Diffs Summary/);
  assert.match(report, /## 6\. 5-Minute Verification Checklist/);
  assert.match(report, /Weekly dependency security audit/);
  assert.match(report, /Nightly failing test check/);
  assert.match(report, /Stabilize flaky ledger balance test/);
  assert.match(report, /\/schedule/);
  assert.match(report, /agy -p/);
  assert.match(report, /patrol\/\*/);
  assert.match(report, /Draft PR/);
  assert.match(report, /async-patrol/);
  assert.doesNotMatch(report, /Portal accessibility sweep/);
  assert.doesNotMatch(report, /acme-web-portal/);
});

test('auto-matches the repository from the target git remote URL', () => {
  const target = makeProject('jules-lifeboat-remote-');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(target, '.git', 'config'),
    [
      '[core]',
      '\trepositoryformatversion = 0',
      '[remote "origin"]',
      '\turl = https://github.com/acme/payments-api.git',
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      '',
    ].join('\n'),
  );

  const result = migrateJulesExport({ source: FIXTURE_DIR, target });
  assert.equal(result.selectedRepo, PAYMENTS_REPO);
  assert.match(result.selectionReason, /git remote/i);
  assert.match(readFile(target, 'AGENTS.md'), /Acme Payments API/);
});

test('supports a single-repository export with memory.md and setup.sh variants', () => {
  const source = path.join(FIXTURE_DIR, 'repositories', 'acme-web-portal');
  const target = makeProject('jules-lifeboat-single-');
  const result = migrateJulesExport({ source, target });

  assert.equal(result.layoutType, 'single-repo');
  assert.equal(result.selectedRepo, 'acme-web-portal');
  assert.equal(result.summary.sessions, 0);
  assert.equal(result.summary.archivedPatches, 0);

  const agents = readFile(target, 'AGENTS.md');
  assert.match(agents, /Acme Web Portal/);
  assert.match(agents, /customer portal/i);
  assert.match(agents, /keyboard navigable/i);

  const skill = readFile(target, '.agents', 'skills', 'jules-env-setup', 'SKILL.md');
  assert.match(skill, /corepack enable/);
  assert.match(skill, /pnpm install/);
  assert.match(skill, /pnpm test -- --run/);

  assert.equal(
    fs.existsSync(path.join(target, '.agents', 'jules-archive', 'patches', 'INDEX.md')),
    true,
  );
});

test('ambiguous multi-repo exports fail with actionable repository names', () => {
  const target = makeProject('jules-lifeboat-ambiguous-');
  assert.throws(
    () => migrateJulesExport({ source: FIXTURE_DIR, target }),
    (error) => {
      assert.match(error.message, /Multiple Jules repositories/i);
      assert.match(error.message, /acme-payments-api/);
      assert.match(error.message, /acme-web-portal/);
      assert.match(error.message, /--repo/);
      return true;
    },
  );
  assert.equal(fs.existsSync(path.join(target, 'AGENTS.md')), false);
});

test('--dry-run computes the migration without writing to the target directory', () => {
  const root = makeTemp('jules-lifeboat-dry-');
  const target = path.join(root, 'not-created');
  const before = readTree(root);

  const result = migrateJulesExport({
    source: FIXTURE_DIR,
    target,
    repo: PAYMENTS_REPO,
    dryRun: true,
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.dryRunWrites, 0);
  assert.equal(result.summary.files > 0, true);
  assert.deepEqual(readTree(root), before);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(result.reportPath), false);
});

test('no mock secret literal reaches any output file while names remain documented', () => {
  const target = makeProject('jules-lifeboat-redaction-');
  migrateJulesExport({ source: FIXTURE_DIR, target, repo: PAYMENTS_REPO });

  const files = walkFiles(target);
  assert.equal(files.length > 0, true);
  const leaked = [];
  for (const file of files) {
    const content = readFile(file);
    for (const secret of MOCK_SECRETS) {
      if (content.includes(secret)) leaked.push(`${path.basename(file)}:${secret}`);
    }
  }
  assert.deepEqual(leaked, []);

  const report = readFile(target, 'JULES_MIGRATION_REPORT.md');
  for (const name of MOCK_SECRET_NAMES) {
    assert.match(report, new RegExp(`\\b${name}\\b`));
  }
  assert.match(report, /Redacted/);
  assert.match(report, /rotate/i);
});

test('AGENTS.md is preserved, backed up once, idempotent, and keeps outside edits', () => {
  const target = makeProject('jules-lifeboat-idempotent-');
  const agentsPath = path.join(target, 'AGENTS.md');
  const backupPath = path.join(target, 'AGENTS.md.pre-jules.bak');
  const rulesPath = path.join(target, '.agents', 'rules', 'jules-migrated.md');
  const rulesBackupPath = `${rulesPath}.pre-jules.bak`;
  const skillPath = path.join(
    target,
    '.agents',
    'skills',
    'jules-env-setup',
    'SKILL.md',
  );
  const skillBackupPath = `${skillPath}.pre-jules.bak`;

  const originalAgents = [
    '# My project rules',
    '',
    '- Never rewrite user-authored instructions.',
    '- Keep the payments audit trail append-only.',
    '',
  ].join('\n');
  fs.writeFileSync(agentsPath, originalAgents, 'utf8');

  const originalRules = '# My local Jules rule\n\nKeep this rule.\n';
  const originalSkill = '# My local environment setup\n\nKeep this note.\n';
  fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(rulesPath, originalRules, 'utf8');
  fs.writeFileSync(skillPath, originalSkill, 'utf8');

  migrateJulesExport({ source: FIXTURE_DIR, target, repo: PAYMENTS_REPO });

  assert.equal(readFile(backupPath), originalAgents);
  assert.equal(readFile(rulesBackupPath), originalRules);
  assert.equal(readFile(skillBackupPath), originalSkill);

  const agentsRun1 = readFile(agentsPath);
  assert.ok(agentsRun1.startsWith(originalAgents));
  assert.equal(agentsRun1.split(AGENTS_START).length - 1, 1);
  assert.equal(agentsRun1.split(AGENTS_END).length - 1, 1);

  const rulesRun1 = readFile(rulesPath);
  const skillRun1 = readFile(skillPath);

  migrateJulesExport({ source: FIXTURE_DIR, target, repo: PAYMENTS_REPO });

  const agentsRun2 = readFile(agentsPath);
  assert.equal(agentsRun2, agentsRun1);
  assert.equal(readFile(rulesPath), rulesRun1);
  assert.equal(readFile(skillPath), skillRun1);
  assert.equal(readFile(backupPath), originalAgents);
  assert.equal(agentsRun2.split(AGENTS_START).length - 1, 1);

  const editedAgents = `${agentsRun2.replace(
    '# My project rules',
    '# My project rules (locally edited)',
  )}\n## Local footer\n\nThis footer must survive re-runs.\n`;
  fs.writeFileSync(agentsPath, editedAgents, 'utf8');

  migrateJulesExport({ source: FIXTURE_DIR, target, repo: PAYMENTS_REPO });

  const agentsRun3 = readFile(agentsPath);
  assert.match(agentsRun3, /# My project rules \(locally edited\)/);
  assert.match(agentsRun3, /This footer must survive re-runs\./);
  assert.equal(agentsRun3.split(AGENTS_START).length - 1, 1);
  assert.equal(agentsRun3.split(AGENTS_END).length - 1, 1);
  assert.equal(readFile(backupPath), originalAgents);

  const startIndex = agentsRun3.indexOf(AGENTS_START);
  const endIndex = agentsRun3.indexOf(AGENTS_END, startIndex) + AGENTS_END.length;
  assert.equal(
    agentsRun3.slice(0, startIndex),
    editedAgents.slice(0, editedAgents.indexOf(AGENTS_START)),
  );
  assert.equal(
    agentsRun3.slice(endIndex),
    editedAgents.slice(editedAgents.indexOf(AGENTS_END) + AGENTS_END.length),
  );
});

test('rule/skill frontmatter follows Antigravity specs and huge memory stays under caps', () => {
  const target = makeProject('jules-lifeboat-spec-');
  migrateJulesExport({ source: FIXTURE_DIR, target, repo: PAYMENTS_REPO });

  const rulesPath = path.join(target, '.agents', 'rules', 'jules-migrated.md');
  const skillPath = path.join(
    target,
    '.agents',
    'skills',
    'jules-env-setup',
    'SKILL.md',
  );
  const rules = readFile(rulesPath);
  const skill = readFile(skillPath);
  const rulesFrontmatter = frontmatter(rules);
  const skillFrontmatter = frontmatter(skill);

  assert.match(
    rulesFrontmatter,
    /^description: "Migrated Google Jules repository conventions, learned constraints, and session hotspot guidance\."$/m,
  );
  const globsLine = rulesFrontmatter.match(/^globs:\s*(.+)$/m)?.[1];
  assert.ok(globsLine, 'rules frontmatter must include globs');
  assert.match(globsLine, /^".*"$/);
  assert.equal(globsLine.trimStart().startsWith('- '), false);
  assert.match(globsLine, /,/);
  assert.match(globsLine, /package\.json/);
  assert.match(rules, new RegExp(MANAGED_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  assert.match(skillFrontmatter, /^name: jules-env-setup$/m);
  assert.match(skillFrontmatter, /^description: ".+"$/m);
  assert.ok(skill.includes(MANAGED_MARKER));
  assert.ok(bytes(rules) < 24_000);

  const hugeRoot = makeTemp('jules-lifeboat-huge-');
  const hugeSource = path.join(hugeRoot, 'huge-repo-export');
  const hugeTarget = path.join(hugeRoot, 'project');
  fs.mkdirSync(hugeSource, { recursive: true });
  fs.mkdirSync(hugeTarget, { recursive: true });
  const hugeLines = [
    '# Huge repository memory',
    '',
    'Node test fixtures must remain deterministic and local.',
    '',
  ];
  for (let index = 0; index < 900; index += 1) {
    hugeLines.push(
      `- Detail ${index}: historical webhook behavior, ledger invariants, and migration caveats for the synthetic repository.`,
    );
  }
  const hugeMemory = hugeLines.join('\n');
  assert.equal(bytes(hugeMemory) > 45_000, true);
  fs.writeFileSync(path.join(hugeSource, 'repo-memory.md'), hugeMemory, 'utf8');

  migrateJulesExport({ source: hugeSource, target: hugeTarget });

  const hugeRules = readFile(
    hugeTarget,
    '.agents',
    'rules',
    'jules-migrated.md',
  );
  const hugeAgents = readFile(hugeTarget, 'AGENTS.md');
  const hugeBlock = managedAgentsBlock(hugeAgents);

  assert.ok(bytes(hugeRules) < 24_000, `rules were ${bytes(hugeRules)} bytes`);
  assert.ok(bytes(hugeAgents) < 24_000, `AGENTS was ${bytes(hugeAgents)} bytes`);
  assert.ok(bytes(hugeBlock) < 18_000, `managed block was ${bytes(hugeBlock)} bytes`);
  assert.match(hugeRules, /Truncated/i);
  assert.match(hugeAgents, /Truncated/i);
  assert.match(
    frontmatter(hugeRules),
    /^globs:\s*".*"$/m,
  );
});

test('--no-archive-patches skips the patch archive directory', () => {
  const target = makeProject('jules-lifeboat-no-archive-');
  const result = migrateJulesExport({
    source: FIXTURE_DIR,
    target,
    repo: PAYMENTS_REPO,
    archivePatches: false,
  });

  assert.equal(result.summary.archivedPatches, 0);
  assert.equal(result.archiveDir, null);
  assert.equal(
    fs.existsSync(path.join(target, '.agents', 'jules-archive', 'patches')),
    false,
  );
  const report = readFile(target, 'JULES_MIGRATION_REPORT.md');
  assert.match(report, /--no-archive-patches/);
  assert.match(report, /Patch archiving was disabled/);
  const sessionRow = report
    .split(/\r?\n/)
    .find((line) => line.startsWith('|') && line.includes('sess-002-upgrade-zod'));
  assert.ok(sessionRow, 'report must include the unmerged session row');
  assert.equal(sessionRow.trimEnd().endsWith('| no |'), true);
});

test('CLI runs as a subprocess, exits 0, returns valid JSON, and leaks no secrets', () => {
  const target = makeProject('jules-lifeboat-cli-');
  const stdout = execFileSync(
    process.execPath,
    [
      SCRIPT_PATH,
      '--source',
      FIXTURE_DIR,
      '--target',
      target,
      '--repo',
      PAYMENTS_REPO,
      '--json',
    ],
    {
      cwd: PROJECT_ROOT,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.dryRun, false);
  assert.equal(payload.selectedRepo, PAYMENTS_REPO);
  assert.equal(payload.summary.archivedPatches, 2);
  assert.equal(Array.isArray(payload.files), true);
  assert.equal(fs.existsSync(path.join(target, 'AGENTS.md')), true);
  assert.equal(fs.existsSync(payload.reportPath), true);

  for (const secret of MOCK_SECRETS) {
    assert.equal(stdout.includes(secret), false, `stdout leaked ${secret}`);
  }
});

test('public helper API parses CLI flags, detects repos, and redacts literals', () => {
  const options = parseCliArgs([
    '--source',
    'export',
    '--target',
    'project',
    '--repo',
    PAYMENTS_REPO,
    '--dry-run',
    '--json',
  ]);
  assert.equal(options.source, 'export');
  assert.equal(options.target, 'project');
  assert.equal(options.repo, PAYMENTS_REPO);
  assert.equal(options.archivePatches, true);
  assert.equal(options.dryRun, true);
  assert.equal(options.json, true);

  const noArchive = parseCliArgs([
    '--source',
    'export',
    '--target',
    'project',
    '--no-archive-patches',
  ]);
  assert.equal(noArchive.archivePatches, false);

  const candidates = detectRepoCandidates(FIXTURE_DIR);
  assert.deepEqual(
    candidates.map((candidate) => candidate.name).sort(),
    ['acme-payments-api', 'acme-web-portal'],
  );

  const redacted = redactText(
    'GITHUB_TOKEN=ghp_abcdefghijk123456 and postgres://user:password123@db.local/app and {"apiKey": "mySuperSecret123", "author": "Alice"}',
  );
  assert.equal(redacted.includes('ghp_abcdefghijk123456'), false);
  assert.equal(redacted.includes('password123'), false);
  assert.equal(redacted.includes('mySuperSecret123'), false);
  assert.equal(redacted.includes('"author": "Alice"'), true);
  assert.match(redacted, /GITHUB_TOKEN=/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.equal(
    pathToFileURL(SCRIPT_PATH).href.endsWith('scripts/parse-jules-export.mjs'),
    true,
  );
});
