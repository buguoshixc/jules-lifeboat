import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { migrateJulesExport } from '../scripts/parse-jules-export.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(TESTS_DIR, '..');
const FIXTURE_DIR = path.join(TESTS_DIR, 'fixtures', 'mock-jules-export');

const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

const FORBIDDEN_DISPLAY_PREFIXES = ['Antigravity', 'Gemini', 'Claude', 'Cursor'];
const FORBIDDEN_DISPLAY_SUFFIXES = ['Plugin', 'MCP'];

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, 'Markdown file must start with a YAML frontmatter block');
  return match[1];
}

function extractSimpleFrontmatterField(frontmatterText, key) {
  const lines = frontmatterText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(new RegExp(`^${key}:\\s*(.*)$`));
    if (!match) continue;
    const raw = match[1].trim();
    if (raw === '>' || raw === '>-' || raw === '|' || raw === '|-') {
      const blockLines = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s+/.test(lines[j])) blockLines.push(lines[j].trim());
        else if (lines[j].trim() === '') blockLines.push('');
        else break;
      }
      return blockLines.join(' ').trim();
    }
    return raw.replace(/^["']|["']$/g, '').trim();
  }
  return null;
}

function validateRulesGlobsSyntax(filePath, content) {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return;
  const fm = fmMatch[1];
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^globs:\s*(.*)$/);
    if (!match) continue;
    const inlineValue = match[1].trim();
    assert.ok(
      inlineValue.length > 0,
      `${filePath}: globs must be a comma-separated string on the same line, not a YAML array`,
    );
    assert.equal(
      inlineValue.startsWith('[') || inlineValue.startsWith('-'),
      false,
      `${filePath}: globs must not use YAML array syntax`,
    );
    if (i + 1 < lines.length) {
      assert.equal(
        /^\s+-\s+/.test(lines[i + 1]),
        false,
        `${filePath}: globs must not be followed by YAML list items`,
      );
    }
  }
}

test('plugin.json satisfies strict Antigravity manifest requirements', () => {
  const manifestPath = path.join(PLUGIN_ROOT, 'plugin.json');
  assert.equal(fs.existsSync(manifestPath), true, 'root plugin.json must exist');

  // Antigravity-only plugin must not ship dual-release manifests
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json')),
    false,
    'Antigravity-only plugin should not create .claude-plugin/plugin.json',
  );

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  for (const key of Object.keys(manifest)) {
    assert.equal(
      ALLOWED_MANIFEST_KEYS.has(key),
      true,
      `Unknown top-level field "${key}" in plugin.json`,
    );
  }

  assert.equal(
    manifest.$schema,
    'https://antigravity.google/schemas/v1/plugin.json',
  );
  assert.match(
    manifest.name,
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'name must be lowercase kebab-case',
  );
  assert.equal(manifest.name, 'jules-lifeboat');

  assert.equal(typeof manifest.displayName, 'string');
  assert.ok(manifest.displayName.trim().length > 0);
  for (const prefix of FORBIDDEN_DISPLAY_PREFIXES) {
    assert.equal(
      manifest.displayName.toLowerCase().startsWith(prefix.toLowerCase()),
      false,
      `displayName must not start with "${prefix}"`,
    );
  }
  for (const suffix of FORBIDDEN_DISPLAY_SUFFIXES) {
    assert.equal(
      manifest.displayName.toLowerCase().endsWith(suffix.toLowerCase()),
      false,
      `displayName must not end with "${suffix}"`,
    );
  }

  assert.equal(typeof manifest.description, 'string');
  assert.ok(
    manifest.description.length >= 120 && manifest.description.length <= 160,
    `description length must be 120-160 chars (got ${manifest.description.length})`,
  );

  assert.equal(Array.isArray(manifest.suggestedPrompts), true);
  assert.ok(
    manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3,
    'suggestedPrompts must have 1 to 3 entries',
  );
  for (const prompt of manifest.suggestedPrompts) {
    assert.equal(typeof prompt, 'string');
    assert.ok(prompt.trim().length > 0, 'suggestedPrompts entries must be non-empty');
  }

  assert.equal(typeof manifest.logo, 'string');
  assert.equal(path.isAbsolute(manifest.logo), false, 'logo must be a relative path');
  assert.equal(
    /^https?:\/\//i.test(manifest.logo),
    false,
    'logo must be a local relative path, not a URL',
  );
  assert.equal(
    fs.existsSync(path.join(PLUGIN_ROOT, manifest.logo)),
    true,
    `logo file ${manifest.logo} must exist`,
  );
});

test('assets/logo.svg is a valid 128x128 self-contained SVG', () => {
  const logoPath = path.join(PLUGIN_ROOT, 'assets', 'logo.svg');
  assert.equal(fs.existsSync(logoPath), true);
  const svg = fs.readFileSync(logoPath, 'utf8');

  assert.match(svg, /<svg\b/);
  assert.match(svg, /\bwidth="128"/);
  assert.match(svg, /\bheight="128"/);
  assert.match(svg, /\bviewBox="0 0 128 128"/);
  assert.match(svg, /<\/svg>/);
  assert.equal(
    /https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(svg),
    false,
    'logo.svg must not reference external assets',
  );
});

test('all plugin skills have matching frontmatter names, descriptions, and valid local links', () => {
  const skillsRoot = path.join(PLUGIN_ROOT, 'skills');
  assert.equal(fs.existsSync(skillsRoot), true);

  const skillDirs = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(skillDirs, ['async-patrol', 'migrate-jules']);

  for (const dirName of skillDirs) {
    const skillDir = path.join(skillsRoot, dirName);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    assert.equal(fs.existsSync(skillMdPath), true, `${dirName}/SKILL.md must exist`);

    const content = fs.readFileSync(skillMdPath, 'utf8');
    const fm = parseFrontmatter(content);
    const skillName = extractSimpleFrontmatterField(fm, 'name');
    const description = extractSimpleFrontmatterField(fm, 'description');

    assert.equal(
      skillName,
      dirName,
      `SKILL.md frontmatter name "${skillName}" must match parent directory "${dirName}"`,
    );
    assert.ok(
      description && description.length >= 20,
      `${dirName}/SKILL.md must have a clear description`,
    );

    // Check every relative markdown link resolves to a real file
    const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
    let match;
    while ((match = linkRe.exec(content)) !== null) {
      const target = match[1].split('#')[0].trim();
      if (!target || /^(?:https?:|mailto:|customization:|sidecar:)/i.test(target)) {
        continue;
      }
      const resolved = path.resolve(skillDir, target);
      assert.equal(
        fs.existsSync(resolved),
        true,
        `${dirName}/SKILL.md contains broken relative link "${target}"`,
      );
    }
  }
});

test('generated and optional rules adhere strictly to Antigravity globs syntax and 24KB cap', () => {
  // Check any plugin-bundled rules if present
  const pluginRulesDir = path.join(PLUGIN_ROOT, 'rules');
  if (fs.existsSync(pluginRulesDir)) {
    for (const entry of fs.readdirSync(pluginRulesDir)) {
      if (!entry.endsWith('.md')) continue;
      const fullPath = path.join(pluginRulesDir, entry);
      const content = fs.readFileSync(fullPath, 'utf8');
      if (entry === 'AGENTS.md') {
        assert.equal(
          /^---\r?\n/.test(content),
          false,
          'rules/AGENTS.md must not include frontmatter',
        );
      } else {
        validateRulesGlobsSyntax(fullPath, content);
      }
    }
  }

  // Also validate generated target rules and skill from the parser
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jules-lifeboat-validate-'));
  try {
    const targetDir = path.join(tempRoot, 'sample-repo');
    fs.mkdirSync(targetDir, { recursive: true });
    migrateJulesExport({
      source: FIXTURE_DIR,
      target: targetDir,
      repo: 'acme-payments-api',
    });

    const generatedRulePath = path.join(targetDir, '.agents', 'rules', 'jules-migrated.md');
    const ruleContent = fs.readFileSync(generatedRulePath, 'utf8');
    validateRulesGlobsSyntax(generatedRulePath, ruleContent);
    assert.ok(Buffer.byteLength(ruleContent, 'utf8') < 24_000);

    const generatedSkillPath = path.join(
      targetDir,
      '.agents',
      'skills',
      'jules-env-setup',
      'SKILL.md',
    );
    const skillFm = parseFrontmatter(fs.readFileSync(generatedSkillPath, 'utf8'));
    assert.equal(extractSimpleFrontmatterField(skillFm, 'name'), 'jules-env-setup');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('scripts are strictly local-only with zero network calls or hardcoded user paths', () => {
  const scriptsDir = path.join(PLUGIN_ROOT, 'scripts');
  const scriptFiles = fs
    .readdirSync(scriptsDir)
    .filter((name) => /\.(?:mjs|js|cjs)$/i.test(name));
  assert.ok(scriptFiles.length >= 1, 'expected at least one script in scripts/');

  const forbiddenPatterns = [
    /\bfetch\s*\(/,
    /\bnode:https?\b/,
    /\bhttps?\.request\s*\(/,
    /\bhttps?\.get\s*\(/,
    /jules\.google\/api/i,
    /[A-Za-z]:\\\\Users\\\\/i,
    /\/Users\/[A-Za-z0-9._-]+\//,
  ];

  for (const fileName of scriptFiles) {
    const fullPath = path.join(scriptsDir, fileName);
    const source = fs.readFileSync(fullPath, 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(source),
        false,
        `${fileName} matched forbidden pattern ${pattern}`,
      );
    }
  }
});

test('README.md is bilingual (CN + EN) with install, validate, scope boundaries, and walkthrough', () => {
  const readmePath = path.join(PLUGIN_ROOT, 'README.md');
  assert.equal(fs.existsSync(readmePath), true, 'README.md must exist');
  const readme = fs.readFileSync(readmePath, 'utf8');

  assert.match(readme, /assets\/logo\.svg/);
  assert.match(readme, /[\u4e00-\u9fff]{10,}/, 'README must include Chinese documentation');
  assert.match(readme, /\bEnglish\b/);
  assert.match(readme, /agy plugin validate --strict \./);
  assert.match(readme, /agy plugin install/);
  assert.match(readme, /mock-jules-export/);
  assert.match(readme, /\/schedule/);
  assert.match(readme, /agy -p/);
  assert.match(readme, /jules-lifeboat/i);
});
