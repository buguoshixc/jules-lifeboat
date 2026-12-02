#!/usr/bin/env node
/**
 * Jules Lifeboat export parser and migrator.
 *
 * This module deliberately uses only local files and the Node.js standard
 * library. It never calls Jules APIs or any network endpoint.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const AGENTS_START = '<!-- jules-lifeboat:start -->';
export const AGENTS_END = '<!-- jules-lifeboat:end -->';
export const MANAGED_MARKER = '<!-- jules-lifeboat:managed -->';

const REDACTED = '[REDACTED]';
const AGENTS_BLOCK_LIMIT = 17_500; // Strict requirement is < 18,000 bytes.
const AGENTS_BLOCK_HARD_LIMIT = 18_000;
const RULES_TARGET_LIMIT = 20_000; // Strict requirement is < 24,000 bytes.
const RULES_HARD_LIMIT = 24_000;
const SKILL_TARGET_LIMIT = 20_000;
const SECRETS = Symbol('jules-lifeboat.secrets');

const SECRET_NAME_SOURCE =
  '(?:[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|DSN|DATABASE_URL|API_KEY)[A-Za-z0-9_]*)';
const SECRET_NAME_RE = new RegExp(SECRET_NAME_SOURCE, 'i');
const URL_WITH_CREDENTIALS_RE =
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/i;
const KNOWN_TOKEN_RE =
  /(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk(?:[-_])(?:test[-_]|live[-_])?[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{12,}|xox[baprs]-[0-9A-Za-z-]{8,})/;
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

const ENV_FILE_NAMES = [
  'env-variables.json',
  'env.json',
  'environment-variables.json',
  '.env',
];
const SCHEDULE_FILE_NAMES = [
  'scheduled-tasks.json',
  'schedules.json',
  'tasks.json',
];
const MEMORY_FILE_NAMES = [
  'repo-memory.md',
  'memory.md',
  'MEMORY.md',
  'memories.md',
  'memories.json',
  'memory.json',
  'context.md',
];
const SETUP_FILE_NAMES = [
  'setup-script.sh',
  'setup.sh',
  'init.sh',
  'environment-setup.sh',
  'setup-script.ps1',
];

const SHELL_VARIABLES = new Set([
  'BASH_SOURCE',
  'BASH_VERSION',
  'CI',
  'EUID',
  'HOME',
  'HOSTNAME',
  'LINENO',
  'OLDPWD',
  'PATH',
  'PPID',
  'PWD',
  'RANDOM',
  'SHELL',
  'TMPDIR',
  'UID',
  'USER',
]);

/* -------------------------------------------------------------------------- */
/* Small filesystem helpers                                                    */
/* -------------------------------------------------------------------------- */

function exists(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function isDirectory(filePath) {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readUtf8(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
}

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function byName(a, b) {
  return a.localeCompare(b, 'en', { sensitivity: 'base' });
}

function listEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      byName(a.name, b.name),
    );
  } catch {
    return [];
  }
}

function findEntry(dir, names, kind = 'file') {
  if (!isDirectory(dir)) return null;
  const entries = listEntries(dir);
  for (const wanted of names) {
    const wantedLower = wanted.toLowerCase();
    const entry = entries.find(
      (candidate) => candidate.name.toLowerCase() === wantedLower,
    );
    if (!entry) continue;
    if (kind === 'file' && !entry.isFile()) continue;
    if (kind === 'directory' && !entry.isDirectory()) continue;
    return path.join(dir, entry.name);
  }
  return null;
}

function findEntries(dir, names, kind = 'file') {
  if (!isDirectory(dir)) return [];
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return listEntries(dir)
    .filter((entry) => {
      if (!wanted.has(entry.name.toLowerCase())) return false;
      return kind === 'file' ? entry.isFile() : entry.isDirectory();
    })
    .map((entry) => path.join(dir, entry.name));
}

function readJson(filePath) {
  return JSON.parse(readUtf8(filePath));
}

function readJsonIfPresent(filePath) {
  if (!filePath || !isFile(filePath)) return null;
  try {
    return readJson(filePath);
  } catch {
    return null;
  }
}

function relativeDisplay(targetDir, filePath) {
  if (!targetDir) return toPosix(filePath);
  const rel = path.relative(targetDir, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return toPosix(filePath);
  return toPosix(rel);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clipToBytesOnLine(text, maxBytes) {
  const source = String(text ?? '');
  if (byteLength(source) <= maxBytes) return source;
  if (maxBytes <= 0) return '';
  let low = 0;
  let high = source.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (byteLength(source.slice(0, middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  let cut = source.slice(0, low);
  const lastNewline = cut.lastIndexOf('\n');
  if (lastNewline > Math.max(0, cut.length * 0.25)) {
    cut = cut.slice(0, lastNewline);
  }
  return cut.replace(/\s+$/u, '');
}

function truncateWithNotice(text, maxBytes, notice) {
  const source = String(text ?? '');
  const suffix = `\n\n> **Truncated:** ${notice}\n`;
  if (byteLength(source) + byteLength(suffix) <= maxBytes) {
    return `${source}${suffix}`;
  }
  const budget = Math.max(0, maxBytes - byteLength(suffix));
  return `${clipToBytesOnLine(source, budget)}${suffix}`;
}

function markdownCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, '<br>')
    .replace(/\|/g, '\\|');
}

function inlineCode(value) {
  return `\`${String(value ?? '').replace(/`/g, '\\`')}\``;
}

function cleanInlineText(value, limit = 280) {
  const text = String(value ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : text;
}

/* -------------------------------------------------------------------------- */
/* Redaction                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Redact literal secrets and common inline credential patterns. This function
 * is intentionally useful on its own, so callers can safely redact logs too.
 */
export function redactText(text, extraSecrets = []) {
  let output = String(text ?? '');
  const providedSecrets =
    typeof extraSecrets === 'string'
      ? [extraSecrets]
      : Array.isArray(extraSecrets)
        ? extraSecrets
        : [...(extraSecrets ?? [])];
  const literals = [...new Set(
    providedSecrets
      .map((value) => String(value ?? ''))
      .filter((value) => value && value !== REDACTED && !value.startsWith('$')),
  )].sort((a, b) => b.length - a.length);

  for (const literal of literals) {
    output = output.split(literal).join(REDACTED);
  }

  output = output.replace(PRIVATE_KEY_RE, '[REDACTED PRIVATE KEY]');
  output = output.replace(
    /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi,
    `$1 ${REDACTED}`,
  );
  output = output.replace(
    /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
    `$1://${REDACTED}@`,
  );
  output = output.replace(
    /\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk(?:[-_])(?:test[-_]|live[-_])?[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{12,}|xox[baprs]-[0-9A-Za-z-]{8,})/g,
    REDACTED,
  );

  const assignmentRe = new RegExp(
    `((?:export\\s+)?${SECRET_NAME_SOURCE}\\s*=\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s#;&|]+)`,
    'gi',
  );
  output = output.replace(assignmentRe, `$1"${REDACTED}"`);

  const jsonKeySecretRe =
    /(?:(?:^|[_-])(?:secret|token|password|passphrase|pwd|credential|credentials|dsn|authorization|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|auth[_-]?token|auth[_-]?key|database[_-]?url|db[_-]?pass)(?:$|[_-])|(?:api|access|private|secret|signing|client|auth)Key|(?:auth|access|refresh|session|api)Token|(?:client|webhook|signing|app)Secret|(?:db|user|admin)?Password)/i;
  const jsonAssignmentRe =
    /((?:"([^"\r\n]+)"|'([^'\r\n]+)')\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/g;
  output = output.replace(
    jsonAssignmentRe,
    (match, prefix, doubleQuotedKey, singleQuotedKey) => {
      const key = doubleQuotedKey ?? singleQuotedKey ?? '';
      return jsonKeySecretRe.test(key) ? `${prefix}"${REDACTED}"` : match;
    },
  );

  output = output.replace(
    /(authorization\s*[:=]\s*)[^\r\n]+/gi,
    `$1${REDACTED}`,
  );
  return output;
}

function registerSecret(state, value) {
  if (value === undefined || value === null) return;
  const text = String(value);
  if (!text || text === REDACTED || text === 'null' || text === 'undefined') return;
  if (/^\$\(?|\$\{?/.test(text)) return;
  if (/^<[^>]+>$/.test(text)) return;
  state.secrets.add(text);

  const credentialMatch = text.match(
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/\s:@]+):([^@\s/]+)@/,
  );
  if (credentialMatch?.[2]) state.secrets.add(credentialMatch[2]);

  const bearerMatch = text.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch?.[1]) state.secrets.add(bearerMatch[1]);
}

function isSensitiveName(name) {
  return SECRET_NAME_RE.test(String(name ?? ''));
}

function hasKnownSecretShape(value) {
  const text = String(value ?? '');
  return KNOWN_TOKEN_RE.test(text) || URL_WITH_CREDENTIALS_RE.test(text);
}

function isSensitiveEnvValue(name, value) {
  return isSensitiveName(name) || hasKnownSecretShape(value);
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    source: null,
    target: null,
    repo: null,
    report: null,
    archivePatches: true,
    dryRun: false,
    json: false,
    help: false,
  };

  const takeValue = (index, inlineValue, flag) => {
    if (inlineValue !== undefined) return [inlineValue, index];
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return [next, index + 1];
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    if (raw === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (raw === '--json') {
      options.json = true;
      continue;
    }
    if (raw === '--archive-patches') {
      options.archivePatches = true;
      continue;
    }
    if (raw === '--no-archive-patches') {
      options.archivePatches = false;
      continue;
    }

    const match = raw.match(/^--(source|target|repo|report)(?:=(.*))?$/);
    if (!match) {
      throw new Error(`Unknown argument: ${raw}`);
    }
    const [, flag, inline] = match;
    const [value, consumedIndex] = takeValue(index, inline, `--${flag}`);
    index = consumedIndex;
    if (flag === 'source') options.source = value;
    if (flag === 'target') options.target = value;
    if (flag === 'repo') options.repo = value;
    if (flag === 'report') options.report = value;
  }

  if (!options.help && !options.source) {
    throw new Error('Missing required --source <export-dir>.');
  }
  if (!options.help && !options.target) {
    throw new Error('Missing required --target <project-dir>.');
  }
  return options;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node scripts/parse-jules-export.mjs --source <export-dir> --target <project-dir> [options]',
      '',
      'Options:',
      '  --repo <name>              Select a repository from a multi-repo export.',
      '  --report <path>            Report path (default: <target>/JULES_MIGRATION_REPORT.md).',
      '  --archive-patches          Archive unmerged patches (default).',
      '  --no-archive-patches       Do not create .agents/jules-archive/patches/.',
      '  --dry-run                  Compute everything without writing files.',
      '  --json                     Print a machine-readable result to stdout.',
      '  --help                     Show this help.',
      '',
      'This tool only reads the local export. It performs no network calls.',
      '',
    ].join('\n'),
  );
}

/* -------------------------------------------------------------------------- */
/* Repository discovery and selection                                         */
/* -------------------------------------------------------------------------- */

function looksLikeRepository(dir) {
  if (!isDirectory(dir)) return false;
  if (findEntry(dir, MEMORY_FILE_NAMES, 'file')) return true;
  if (findEntry(dir, SETUP_FILE_NAMES, 'file')) return true;
  if (findEntry(dir, [...ENV_FILE_NAMES, ...SCHEDULE_FILE_NAMES], 'file')) return true;
  if (findEntry(dir, ['repo.json', 'metadata.json'], 'file')) return true;
  if (findEntry(dir, ['sessions', 'patches', 'diffs'], 'directory')) return true;
  return listEntries(dir).some(
    (entry) => entry.isFile() && /\.(?:diff|patch)$/i.test(entry.name),
  );
}

function deriveFlatOwnerRepo(folderName) {
  const separator = folderName.indexOf('-');
  if (separator <= 0 || separator === folderName.length - 1) {
    return { owner: null, repo: folderName };
  }
  return {
    owner: folderName.slice(0, separator),
    repo: folderName.slice(separator + 1),
  };
}

function candidateAliases(candidate) {
  const aliases = new Set();
  const add = (value) => {
    if (!value) return;
    aliases.add(String(value).toLowerCase());
    aliases.add(toPosix(String(value)).toLowerCase());
  };
  add(candidate.name);
  add(candidate.folderName);
  add(candidate.relativePath);
  if (candidate.owner && candidate.repo) {
    add(`${candidate.owner}/${candidate.repo}`);
    add(`${candidate.owner}-${candidate.repo}`);
  }
  add(candidate.repo);
  return aliases;
}

function publicCandidate(candidate) {
  return {
    name: candidate.name,
    folderName: candidate.folderName,
    owner: candidate.owner,
    repo: candidate.repo,
    relativePath: candidate.relativePath,
    path: candidate.path,
  };
}

function discoverRepositories(sourceDir) {
  const discovered = [];
  const seenPaths = new Set();

  const add = (candidate) => {
    const resolved = path.resolve(candidate.path);
    if (seenPaths.has(resolved)) return;
    seenPaths.add(resolved);
    discovered.push({ ...candidate, path: resolved });
  };

  for (const rootName of ['repositories', 'repos']) {
    const rootDir = findEntry(sourceDir, [rootName], 'directory');
    if (!rootDir) continue;

    for (const entry of listEntries(rootDir)) {
      if (!entry.isDirectory()) continue;
      const entryPath = path.join(rootDir, entry.name);
      const relativePath = toPosix(path.relative(sourceDir, entryPath));

      if (looksLikeRepository(entryPath)) {
        const derived = deriveFlatOwnerRepo(entry.name);
        add({
          name: entry.name,
          folderName: entry.name,
          owner: derived.owner,
          repo: derived.repo,
          relativePath,
          path: entryPath,
        });
        continue;
      }

      for (const child of listEntries(entryPath)) {
        if (!child.isDirectory()) continue;
        const childPath = path.join(entryPath, child.name);
        if (!looksLikeRepository(childPath)) continue;
        add({
          name: `${entry.name}/${child.name}`,
          folderName: child.name,
          owner: entry.name,
          repo: child.name,
          relativePath: toPosix(path.relative(sourceDir, childPath)),
          path: childPath,
        });
      }
    }
  }

  return discovered.sort((a, b) => byName(a.name, b.name));
}

/**
 * Return every repository candidate in an export. Single-repository folders
 * are represented as a one-item list; an account root with no repositories
 * returns an empty list.
 */
export function detectRepoCandidates(sourceDir) {
  const resolvedSource = path.resolve(sourceDir);
  const repos = discoverRepositories(resolvedSource);
  if (repos.length > 0) return repos.map(publicCandidate);
  if (looksLikeRepository(resolvedSource)) {
    const name = path.basename(resolvedSource);
    const derived = deriveFlatOwnerRepo(name);
    return [
      {
        name,
        folderName: name,
        owner: derived.owner,
        repo: derived.repo,
        relativePath: '.',
        path: resolvedSource,
      },
    ];
  }
  return [];
}

function formatRepoList(candidates) {
  return candidates.map((candidate) => candidate.name).join(', ');
}

function selectRepository(candidates, targetDir, repoQuery) {
  if (candidates.length === 0) {
    throw new Error(
      'No Jules repositories were found in the export. Expected repositories/ or repos/ entries, or a single repository directory.',
    );
  }

  if (repoQuery) {
    const query = toPosix(repoQuery)
      .replace(/^\.\//, '')
      .replace(/\.git$/i, '')
      .toLowerCase()
      .replace(/\/+$/, '');
    const matches = candidates.filter((candidate) => {
      if (candidateAliases(candidate).has(query)) return true;
      if (!query.includes('/') && candidate.folderName.toLowerCase().endsWith(`-${query}`)) {
        return true;
      }
      return false;
    });
    if (matches.length === 1) {
      return { candidate: matches[0], reason: 'explicit --repo match' };
    }
    if (matches.length > 1) {
      throw new Error(
        `Repository selector "${repoQuery}" is ambiguous. It matches: ${formatRepoList(matches)}. Pass a full repository name with --repo <name>.`,
      );
    }
    throw new Error(
      `No Jules repository matched --repo "${repoQuery}". Available repositories: ${formatRepoList(candidates)}.`,
    );
  }

  if (candidates.length === 1) {
    return { candidate: candidates[0], reason: 'only repository in export' };
  }

  const remote = targetDir ? readGitRemote(targetDir) : null;
  if (remote) {
    const remoteForms = [remote.owner && remote.repo ? `${remote.owner}/${remote.repo}` : null,
      remote.owner && remote.repo ? `${remote.owner}-${remote.repo}` : null,
      remote.repo].filter(Boolean).map((value) => String(value).toLowerCase());
    const remoteMatches = candidates.filter((candidate) => {
      const aliases = candidateAliases(candidate);
      return remoteForms.some((form) => aliases.has(form));
    });
    if (remoteMatches.length === 1) {
      return { candidate: remoteMatches[0], reason: `target git remote (${remote.owner}/${remote.repo})` };
    }
    if (remoteMatches.length > 1) {
      throw ambiguousRepoError(candidates, targetDir, `git remote ${remote.owner}/${remote.repo} matched multiple repositories`);
    }
  }

  if (targetDir) {
    const baseName = path.basename(path.resolve(targetDir)).toLowerCase();
    const baseMatches = candidates.filter((candidate) =>
      candidateAliases(candidate).has(baseName),
    );
    if (baseMatches.length === 1) {
      return { candidate: baseMatches[0], reason: 'target directory name' };
    }
    if (baseMatches.length > 1) {
      throw ambiguousRepoError(candidates, targetDir, 'target directory name matched multiple repositories');
    }
  }

  throw ambiguousRepoError(
    candidates,
    targetDir,
    remote
      ? `the target git remote (${remote.owner}/${remote.repo}) did not match an export repository`
      : 'no target git remote or matching directory name was found',
  );
}

function ambiguousRepoError(candidates, targetDir, detail) {
  const targetText = targetDir ? ` for target "${path.resolve(targetDir)}"` : '';
  return new Error(
    `Multiple Jules repositories found${targetText}: ${formatRepoList(candidates)}. ` +
      `Selection was ambiguous because ${detail}. Pass --repo <name> to choose one, for example --repo ${candidates[0].name}.`,
  );
}

function readGitRemote(targetDir) {
  if (!targetDir) return null;
  const configPath = path.join(targetDir, '.git', 'config');
  if (!isFile(configPath)) return null;
  let config = '';
  try {
    config = readUtf8(configPath);
  } catch {
    return null;
  }

  const remotes = [];
  let current = null;
  for (const line of config.split(/\r?\n/)) {
    const section = line.match(/^\s*\[remote\s+"([^"]+)"\]\s*$/i);
    if (section) {
      current = { name: section[1], url: null };
      remotes.push(current);
      continue;
    }
    if (/^\s*\[/.test(line)) {
      current = null;
      continue;
    }
    const url = line.match(/^\s*url\s*=\s*(.+?)\s*$/i);
    if (url && current && !current.url) current.url = url[1];
  }

  const origin = remotes.find((remote) => /^origin$/i.test(remote.name) && remote.url);
  const chosen = origin || remotes.find((remote) => remote.url);
  return chosen?.url ? parseRemoteUrl(chosen.url) : null;
}

function parseRemoteUrl(rawUrl) {
  let value = String(rawUrl ?? '').trim().replace(/\.git$/i, '');
  if (!value) return null;
  let owner = null;
  let repo = null;

  const scp = value.match(/^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && scp) {
    value = scp[1];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return null;
    }
  }

  const parts = value
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  if (parts.length >= 2) {
    owner = parts[parts.length - 2];
    repo = parts[parts.length - 1];
  } else if (parts.length === 1) {
    repo = parts[0];
  }
  if (!repo) return null;
  return { owner, repo };
}

/* -------------------------------------------------------------------------- */
/* Environment parsing                                                        */
/* -------------------------------------------------------------------------- */

function stripQuotes(value) {
  const text = String(value ?? '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    return text.slice(1, -1);
  }
  return text;
}

function addEnvironmentRecord(envMap, state, details) {
  const name = String(details.name ?? '').trim();
  if (!name) return;
  const value = details.value === undefined || details.value === null
    ? ''
    : String(details.value);
  const sensitive = Boolean(details.sensitive) || isSensitiveEnvValue(name, value);

  if (
    value &&
    (sensitive || hasKnownSecretShape(value) || value.length >= 8)
  ) {
    registerSecret(state, value);
  }

  const existing = envMap.get(name);
  if (existing) {
    existing.sensitive = existing.sensitive || sensitive;
    if (details.scope && !existing.scope) existing.scope = details.scope;
    if (details.description && !existing.description) {
      existing.description = details.description;
    }
    if (details.source && !existing.sources.includes(details.source)) {
      existing.sources.push(details.source);
    }
    if (details.required) existing.required = true;
    return;
  }

  envMap.set(name, {
    name,
    sensitive,
    required: Boolean(details.required),
    scope: details.scope || '',
    description: details.description || '',
    sources: details.source ? [details.source] : [],
  });
}

function parseDotEnv(content, source, scope, envMap, state) {
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/,
    );
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    addEnvironmentRecord(envMap, state, {
      name: match[1],
      value,
      scope,
      source,
    });
  }
}

function envJsonContainer(root) {
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const key of [
    'variables',
    'envVariables',
    'environmentVariables',
    'env',
    'variablesList',
  ]) {
    if (Object.prototype.hasOwnProperty.call(root, key) && root[key]) {
      return root[key];
    }
  }
  return root;
}

function parseEnvJson(content, source, scope, envMap, state) {
  let root;
  try {
    root = JSON.parse(content);
  } catch {
    parseDotEnv(content, source, scope, envMap, state);
    return;
  }
  const container = envJsonContainer(root);
  const addItem = (item, fallbackName = null) => {
    if (item === null || item === undefined) return;
    if (typeof item === 'string') {
      addEnvironmentRecord(envMap, state, {
        name: item,
        scope,
        source,
      });
      return;
    }
    if (typeof item !== 'object') {
      if (fallbackName) {
        addEnvironmentRecord(envMap, state, {
          name: fallbackName,
          value: item,
          scope,
          source,
        });
      }
      return;
    }
    const name = item.name ?? item.key ?? item.variable ?? fallbackName;
    if (!name) return;
    const value = item.value ?? item.defaultValue ?? item.default ?? item.secret ?? '';
    addEnvironmentRecord(envMap, state, {
      name,
      value,
      scope: item.scope ?? item.environment ?? scope,
      description: item.description ?? item.note ?? item.help ?? '',
      source: item.source || source,
      sensitive: item.secret === true || item.sensitive === true,
    });
  };

  if (Array.isArray(container)) {
    for (const item of container) addItem(item);
    return;
  }
  if (!container || typeof container !== 'object') return;

  if (
    Object.prototype.hasOwnProperty.call(container, 'name') ||
    Object.prototype.hasOwnProperty.call(container, 'key')
  ) {
    addItem(container);
    return;
  }

  const metadataKeys = new Set([
    'version',
    'metadata',
    'updatedAt',
    'createdAt',
    'scope',
    'scopes',
    'description',
  ]);
  for (const [name, value] of Object.entries(container)) {
    if (metadataKeys.has(name)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      addItem({ ...value, name: value.name ?? name }, name);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'object' && item) addItem({ ...item, name: item.name ?? name }, name);
      }
    } else {
      addItem({ name, value }, name);
    }
  }
}

function readEnvironmentFiles(files, sourceDir, scope, envMap, state) {
  for (const file of files) {
    const source = toPosix(path.relative(sourceDir, file));
    const content = readUtf8(file);
    if (/\.json$/i.test(file)) {
      parseEnvJson(content, source, scope, envMap, state);
    } else {
      parseDotEnv(content, source, scope, envMap, state);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Setup scripts                                                              */
/* -------------------------------------------------------------------------- */

function setupCommandsFromText(content) {
  return String(content)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith('#') &&
        !/^set\s+-[a-zA-Z]+(?:\s+[a-zA-Z]+)*\s*$/.test(line),
    );
}

function parseSetupScript(rawContent, source, scope, envMap, state) {
  const content = String(rawContent ?? '');
  const assignmentRe =
    /(?:^|[\r\n;])\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#;&|]+))/g;

  let match;
  while ((match = assignmentRe.exec(content)) !== null) {
    const name = match[1];
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    const sensitive = isSensitiveEnvValue(name, value);
    addEnvironmentRecord(envMap, state, {
      name,
      value,
      scope,
      source,
      sensitive,
      required: true,
    });
    if (value && (sensitive || hasKnownSecretShape(value))) {
      registerSecret(state, value);
    }
  }

  const envNames = new Set();
  const referenceRe = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((match = referenceRe.exec(content)) !== null) {
    const name = match[1] || match[2];
    if (!name || SHELL_VARIABLES.has(name)) continue;
    envNames.add(name);
    addEnvironmentRecord(envMap, state, {
      name,
      scope,
      source,
      sensitive: isSensitiveName(name),
    });
  }
  for (const command of setupCommandsFromText(content)) {
    const assignment = command.match(
      /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/,
    );
    if (assignment?.[1]) envNames.add(assignment[1]);
  }

  const commands = setupCommandsFromText(content);
  return {
    file: source,
    content: redactText(content, state.secrets),
    commands: commands.map((command) => redactText(command, state.secrets)),
    steps: commands.length,
    envNames: [...envNames].sort(byName),
  };
}

/* -------------------------------------------------------------------------- */
/* Memory                                                                     */
/* -------------------------------------------------------------------------- */

function memoryValueToMarkdown(value, depth = 0) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const text = value.replace(/\s+/g, ' ').trim();
    return text ? [`- ${text}`] : [];
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return [`- ${String(value)}`];
  }
  if (Array.isArray(value)) {
    if (depth > 4) return [];
    return value.flatMap((item) => memoryValueToMarkdown(item, depth + 1));
  }
  if (typeof value !== 'object' || depth > 4) return [];

  const textFields = [
    value.text,
    value.fact,
    value.content,
    value.memory,
    value.summary,
    value.description,
    value.note,
  ].filter((item) => typeof item === 'string' && item.trim());
  const title = value.title ?? value.name ?? value.category ?? value.id;

  if (textFields.length > 0) {
    const joined = textFields.map((item) => item.trim()).join(' ');
    return [title ? `- **${String(title).trim()}:** ${joined}` : `- ${joined}`];
  }

  const output = [];
  for (const [key, child] of Object.entries(value)) {
    if (['id', 'createdAt', 'updatedAt', 'metadata'].includes(key)) continue;
    if (child === null || child === undefined) continue;
    if (typeof child === 'string') {
      const text = child.replace(/\s+/g, ' ').trim();
      if (text) output.push(`- **${key}:** ${text}`);
    } else if (typeof child === 'number' || typeof child === 'boolean') {
      output.push(`- **${key}:** ${String(child)}`);
    } else if (Array.isArray(child)) {
      const items = memoryValueToMarkdown(child, depth + 1);
      if (items.length > 0) {
        output.push(`### ${key}`, '', ...items, '');
      }
    } else if (typeof child === 'object' && depth < 3) {
      const items = memoryValueToMarkdown(child, depth + 1);
      if (items.length > 0) {
        output.push(`### ${key}`, '', ...items, '');
      }
    }
  }
  return output;
}

function memoryJsonToMarkdown(root) {
  const lines = memoryValueToMarkdown(root);
  const cleaned = lines
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .filter((line, index, all) => !(line === '' && all[index - 1] === ''));
  const result = cleaned.join('\n').trim();
  return result || '- No structured memory facts were found in this JSON export.';
}

function readMemory(repoDir, sourceDir, secrets) {
  const memoryFile = findEntry(repoDir, MEMORY_FILE_NAMES, 'file');
  if (!memoryFile) {
    return {
      file: null,
      format: 'none',
      content: '',
      sections: 0,
    };
  }
  const raw = readUtf8(memoryFile);
  let markdown = raw;
  let format = 'markdown';
  if (/\.json$/i.test(memoryFile)) {
    format = 'json';
    try {
      markdown = memoryJsonToMarkdown(JSON.parse(raw));
    } catch {
      markdown = raw;
    }
  }
  const content = redactText(markdown, secrets).trim();
  const headings = content
    .split(/\r?\n/)
    .filter((line) => /^#{1,6}\s+\S/.test(line.trim())).length;
  const bullets = content
    .split(/\r?\n/)
    .filter((line) => /^\s*[-*]\s+\S/.test(line)).length;
  return {
    file: toPosix(path.relative(sourceDir, memoryFile)),
    format,
    content,
    sections: headings || bullets || (content ? 1 : 0),
  };
}

/* -------------------------------------------------------------------------- */
/* Sessions, diffs, and hotspots                                              */
/* -------------------------------------------------------------------------- */

function valueToText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => valueToText(item))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'content', 'summary', 'description', 'title', 'message', 'prompt']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    return Object.entries(value)
      .map(([key, child]) => {
        const text = valueToText(child);
        return text ? `${key}: ${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function normalizePatchValue(value) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => normalizePatchValue(item));
  if (typeof value === 'object') {
    const direct = value.patch ?? value.diff ?? value.content ?? value.text;
    if (direct !== undefined) return normalizePatchValue(direct);
  }
  return [];
}

function diffFilesFromText(patch) {
  const files = new Set();
  for (const line of String(patch ?? '').split(/\r?\n/)) {
    let match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (match) {
      const candidate = match[2].trim();
      if (candidate && candidate !== '/dev/null') files.add(candidate);
      continue;
    }
    match = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (match) {
      const candidate = match[1].split('\t')[0].trim();
      if (candidate && candidate !== '/dev/null') files.add(candidate);
      continue;
    }
    match = line.match(/^---\s+a\/(.+)$/);
    if (match) {
      const candidate = match[1].split('\t')[0].trim();
      if (candidate && candidate !== '/dev/null') files.add(candidate);
    }
  }
  return [...files].sort(byName);
}

function sessionPatchesFromRecord(record, directory) {
  const patches = [];
  for (const key of ['patch', 'diff', 'diffText', 'patches']) {
    patches.push(...normalizePatchValue(record?.[key]));
  }
  if (directory) {
    for (const entry of listEntries(directory)) {
      if (!entry.isFile() || !/\.(?:diff|patch)$/i.test(entry.name)) continue;
      const content = readUtf8(path.join(directory, entry.name));
      if (content.trim()) patches.push(content);
    }
  }
  return [...new Set(patches.map((patch) => String(patch).trim()).filter(Boolean))];
}

function parseSessionFile(filePath, repoDir, secrets, directory = null) {
  const record = readJsonIfPresent(filePath) || {};
  const baseName = directory
    ? path.basename(directory)
    : path.basename(filePath).replace(/\.json$/i, '');
  const id = String(record.id ?? record.sessionId ?? baseName);
  let summary = valueToText(record.summary ?? record.result ?? record.outcome);
  let prompt = valueToText(record.prompt ?? record.task ?? record.instruction);
  let plan = valueToText(record.plan);

  if (directory) {
    const summaryFile = findEntry(directory, ['summary.md'], 'file');
    const promptFile = findEntry(directory, ['prompt.md'], 'file');
    const planFile = findEntry(directory, ['plan.md'], 'file');
    if (!summary && summaryFile) summary = readUtf8(summaryFile).trim();
    if (!prompt && promptFile) prompt = readUtf8(promptFile).trim();
    if (!plan && planFile) plan = readUtf8(planFile).trim();
  }

  const status = String(record.status ?? record.state ?? (record.merged === true ? 'merged' : 'unknown'));
  const merged =
    record.merged === true ||
    /^true$/i.test(String(record.merged ?? '')) ||
    /^merged$/i.test(status) ||
    /^merged$/i.test(String(record.state ?? ''));
  const patches = sessionPatchesFromRecord(record, directory).map((patch) =>
    redactText(patch, secrets),
  );
  const files = [...new Set(patches.flatMap((patch) => diffFilesFromText(patch)))].sort(byName);
  const title =
    valueToText(record.title ?? record.name) ||
    cleanInlineText(summary.split(/\r?\n/).find((line) => line.trim()) || '', 120) ||
    id;

  const relativeSource = directory
    ? toPosix(path.relative(repoDir, directory))
    : toPosix(path.relative(repoDir, filePath));
  const activities = redactText(
    valueToText(record.activities ?? record.logs ?? record.events),
    secrets,
  );

  return {
    id: redactText(id, secrets),
    title: redactText(title, secrets),
    status: redactText(status, secrets),
    merged,
    prUrl: redactText(String(record.prUrl ?? record.pullRequestUrl ?? record.pr ?? ''), secrets),
    createdAt: String(record.createdAt ?? record.created_at ?? ''),
    prompt: redactText(prompt, secrets),
    summary: redactText(summary, secrets),
    plan: redactText(plan, secrets),
    activities,
    patches,
    files,
    source: relativeSource,
  };
}

function parseSessions(repoDir, secrets) {
  const sessionsDir = findEntry(repoDir, ['sessions'], 'directory');
  if (!sessionsDir) return [];
  const sessions = [];
  for (const entry of listEntries(sessionsDir)) {
    if (entry.isDirectory()) {
      const sessionFile = findEntry(
        path.join(sessionsDir, entry.name),
        ['session.json', 'metadata.json'],
        'file',
      );
      const session = parseSessionFile(
        sessionFile || path.join(sessionsDir, entry.name, 'session.json'),
        repoDir,
        secrets,
        path.join(sessionsDir, entry.name),
      );
      sessions.push(session);
    } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
      const filePath = path.join(sessionsDir, entry.name);
      const parsed = readJsonIfPresent(filePath);
      if (!parsed) continue;
      sessions.push(parseSessionFile(filePath, repoDir, secrets));
    }
  }
  return sessions.sort((a, b) => byName(a.id, b.id));
}

function parseLoosePatches(repoDir, secrets) {
  const patchFiles = [];
  for (const dirName of ['patches', 'diffs']) {
    const dir = findEntry(repoDir, [dirName], 'directory');
    if (!dir) continue;
    for (const entry of listEntries(dir)) {
      if (entry.isFile() && /\.(?:diff|patch)$/i.test(entry.name)) {
        patchFiles.push(path.join(dir, entry.name));
      }
    }
  }
  for (const entry of listEntries(repoDir)) {
    if (entry.isFile() && /\.(?:diff|patch)$/i.test(entry.name)) {
      patchFiles.push(path.join(repoDir, entry.name));
    }
  }

  return patchFiles
    .sort(byName)
    .map((filePath) => {
      const content = redactText(readUtf8(filePath), secrets);
      const baseName = path.basename(filePath).replace(/\.(?:diff|patch)$/i, '');
      return {
        id: baseName,
        title: `Loose patch: ${baseName}`,
        source: toPosix(path.relative(repoDir, filePath)),
        patch: content,
        files: diffFilesFromText(content),
        loose: true,
      };
    })
    .filter((entry) => entry.patch.trim());
}

function buildHotspotCounts(sessions, loosePatches) {
  const counts = new Map();
  for (const session of sessions) {
    for (const file of session.files) {
      counts.set(file, (counts.get(file) || 0) + 1);
    }
  }
  for (const patch of loosePatches) {
    for (const file of patch.files) {
      counts.set(file, (counts.get(file) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || byName(a.file, b.file));
}

/* -------------------------------------------------------------------------- */
/* Scheduled tasks                                                            */
/* -------------------------------------------------------------------------- */

function extractScheduledTasks(root) {
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const key of ['tasks', 'schedules', 'scheduledTasks', 'jobs', 'items']) {
    if (Array.isArray(root[key])) return root[key];
  }
  if (root.prompt || root.name || root.title) return [root];
  return [];
}

function readScheduledTaskFiles(files, sourceDir) {
  const tasks = [];
  for (const file of files) {
    let root;
    try {
      root = readJson(file);
    } catch {
      continue;
    }
    const source = toPosix(path.relative(sourceDir, file));
    for (const task of extractScheduledTasks(root)) {
      if (task && typeof task === 'object') tasks.push({ task, source });
    }
  }
  return tasks;
}

function repositoryTokensFromTask(task) {
  const values = [];
  for (const key of [
    'repo',
    'repository',
    'repositories',
    'repoName',
    'repositoryName',
    'project',
    'workspace',
  ]) {
    if (task[key] === undefined || task[key] === null) continue;
    values.push(task[key]);
  }

  const tokens = [];
  const add = (value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) add(item);
      return;
    }
    if (typeof value === 'object') {
      const owner = value.owner ?? value.ownerName ?? value.org ?? value.organization;
      const repo = value.repo ?? value.name ?? value.repository ?? value.slug;
      if (owner && repo) {
        tokens.push(`${owner}/${repo}`);
        tokens.push(`${owner}-${repo}`);
      } else if (repo) {
        tokens.push(String(repo));
      }
      if (value.fullName) tokens.push(String(value.fullName));
      if (value.url) tokens.push(String(value.url));
      return;
    }
    tokens.push(String(value));
  };
  for (const value of values) add(value);
  return tokens.filter(Boolean);
}

function normalizeTaskRepoToken(token) {
  let value = String(token ?? '').trim();
  if (!value) return '';
  const parsedRemote = parseRemoteUrl(value);
  if (parsedRemote?.owner && parsedRemote?.repo) {
    return `${parsedRemote.owner}/${parsedRemote.repo}`.toLowerCase();
  }
  return value
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function taskMatchesRepository(task, candidate) {
  const tokens = repositoryTokensFromTask(task);
  if (tokens.length === 0) return { matches: true, scoped: false };
  const aliases = candidateAliases(candidate);
  const matches = tokens.some((token) => {
    const normalized = normalizeTaskRepoToken(token);
    if (!normalized) return true;
    if (['all', 'global', '*', 'any'].includes(normalized)) return true;
    return aliases.has(normalized);
  });
  return { matches, scoped: true };
}

function sanitizeScheduledTask(task, source, secrets, index) {
  const prompt = redactText(
    valueToText(task.prompt ?? task.instruction ?? task.task ?? task.description),
    secrets,
  );
  const title =
    valueToText(task.name ?? task.title ?? task.id) ||
    `Scheduled task ${index + 1}`;
  return {
    id: redactText(String(task.id ?? task.slug ?? `scheduled-${index + 1}`), secrets),
    name: redactText(title, secrets),
    description: redactText(valueToText(task.description), secrets),
    prompt,
    schedule: redactText(
      String(task.schedule ?? task.cron ?? task.frequency ?? task.interval ?? 'manual'),
      secrets,
    ),
    branch: redactText(String(task.branch ?? ''), secrets),
    draftPr: task.draftPr !== false && task.autoDraftPr !== false,
    enabled: task.enabled !== false,
    source,
  };
}

function selectScheduledTasks(rawTasks, candidate, secrets) {
  const selected = [];
  const seen = new Set();
  let skipped = 0;

  for (const { task, source } of rawTasks) {
    const repoCheck = taskMatchesRepository(task, candidate);
    if (!repoCheck.matches) {
      skipped += 1;
      continue;
    }
    const key = [
      task.id ?? '',
      task.name ?? task.title ?? '',
      task.schedule ?? task.cron ?? '',
      valueToText(task.prompt ?? task.instruction ?? task.task).slice(0, 500),
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(sanitizeScheduledTask(task, source, secrets, selected.length));
  }
  return { tasks: selected, skipped };
}

/* -------------------------------------------------------------------------- */
/* Parse                                                                      */
/* -------------------------------------------------------------------------- */

function emptyEnvState() {
  return { secrets: new Set() };
}

function discoverEnvironmentFiles(dir) {
  return findEntries(dir, ENV_FILE_NAMES, 'file');
}

function discoverScheduleFiles(dir) {
  return findEntries(dir, SCHEDULE_FILE_NAMES, 'file');
}

function getRepositoryMetadata(repoDir) {
  for (const fileName of ['repo.json', 'metadata.json']) {
    const filePath = findEntry(repoDir, [fileName], 'file');
    if (!filePath) continue;
    const data = readJsonIfPresent(filePath);
    if (data && typeof data === 'object') {
      return {
        data,
        file: fileName,
      };
    }
  }
  return { data: {}, file: null };
}

function resolveSetupContent(repoDir, metadata) {
  const setupFile = findEntry(repoDir, SETUP_FILE_NAMES, 'file');
  if (setupFile) {
    return {
      raw: readUtf8(setupFile),
      file: toPosix(setupFile),
      fieldOnly: false,
    };
  }

  const field = metadata?.setupScript ?? metadata?.setup_script ?? metadata?.setup;
  if (typeof field !== 'string' || !field.trim()) {
    return { raw: '', file: null, fieldOnly: false };
  }
  if (!field.includes('\n') && isFile(path.join(repoDir, field))) {
    const resolved = path.join(repoDir, field);
    return { raw: readUtf8(resolved), file: toPosix(resolved), fieldOnly: false };
  }
  return {
    raw: field,
    file: null,
    fieldOnly: true,
    fieldLabel: metadata.file ? `${metadata.file}:setupScript` : 'repo.json:setupScript',
  };
}

function deepRedact(value, secrets) {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => deepRedact(item, secrets));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = deepRedact(child, secrets);
    }
    return result;
  }
  return value;
}

/**
 * Parse a local Jules export. Accepts either a source path or an options
 * object: `parseJulesExport({ source, target, repo })`.
 */
export function parseJulesExport(sourceOrOptions, extraOptions = {}) {
  const normalizedExtra =
    typeof extraOptions === 'string' ? { target: extraOptions } : extraOptions;
  const options =
    sourceOrOptions && typeof sourceOrOptions === 'object'
      ? { ...sourceOrOptions }
      : { ...normalizedExtra, source: sourceOrOptions };
  const sourceValue = options.source ?? options.sourceDir;
  if (!sourceValue) throw new Error('A Jules export source directory is required.');
  const sourceDir = path.resolve(sourceValue);
  if (!isDirectory(sourceDir)) {
    throw new Error(`Jules export directory does not exist: ${sourceDir}`);
  }
  const targetDir = options.target ? path.resolve(options.target) : null;

  const repoRoots = ['repositories', 'repos']
    .map((name) => findEntry(sourceDir, [name], 'directory'))
    .filter(Boolean);
  const candidates = discoverRepositories(sourceDir);
  const layoutType = repoRoots.length > 0 ? 'account-multi-repo' : 'single-repo';

  let selectedCandidate;
  let selectionReason;
  if (layoutType === 'single-repo') {
    if (!looksLikeRepository(sourceDir)) {
      throw new Error(
        'The source does not look like a Jules repository export. Expected sessions/, patches/, memory, or setup files, or an account root with repositories/ or repos/.',
      );
    }
    const name = path.basename(sourceDir);
    const derived = deriveFlatOwnerRepo(name);
    selectedCandidate = {
      name,
      folderName: name,
      owner: derived.owner,
      repo: derived.repo,
      relativePath: '.',
      path: sourceDir,
    };
    selectionReason = 'single-repository export';
  } else {
    if (candidates.length === 0) {
      throw new Error(
        'No repository directories were found under repositories/ or repos/. Expected <owner>-<repo> or <owner>/<repo> entries.',
      );
    }
    const selected = selectRepository(candidates, targetDir, options.repo ?? options.repository);
    selectedCandidate = selected.candidate;
    selectionReason = selected.reason;
  }

  const repoDir = selectedCandidate.path;
  const state = emptyEnvState();
  const envMap = new Map();

  const globalEnvFiles = discoverEnvironmentFiles(sourceDir);
  readEnvironmentFiles(globalEnvFiles, sourceDir, 'global', envMap, state);

  if (layoutType !== 'single-repo') {
    const repoEnvFiles = discoverEnvironmentFiles(repoDir);
    readEnvironmentFiles(repoEnvFiles, sourceDir, 'repository', envMap, state);
  }

  const metadata = getRepositoryMetadata(repoDir);
  const setupSource = resolveSetupContent(repoDir, metadata);
  let setup = {
    file: null,
    content: '',
    commands: [],
    steps: 0,
    envNames: [],
  };
  if (setupSource.raw) {
    const sourceLabel = setupSource.fieldOnly
      ? setupSource.fieldLabel
      : toPosix(path.relative(sourceDir, setupSource.file));
    setup = parseSetupScript(
      setupSource.raw,
      sourceLabel,
      layoutType === 'single-repo' ? 'repository' : 'repository',
      envMap,
      state,
    );
  }

  const globalScheduleFiles = discoverScheduleFiles(sourceDir);
  const repoScheduleFiles =
    layoutType === 'single-repo' ? [] : discoverScheduleFiles(repoDir);
  const rawScheduledTasks = [
    ...readScheduledTaskFiles(globalScheduleFiles, sourceDir),
    ...readScheduledTaskFiles(repoScheduleFiles, sourceDir),
  ];
  const scheduled = selectScheduledTasks(
    rawScheduledTasks,
    selectedCandidate,
    state.secrets,
  );

  const memory = readMemory(repoDir, sourceDir, state.secrets);
  const sessions = parseSessions(repoDir, state.secrets);
  const loosePatches = parseLoosePatches(repoDir, state.secrets);
  const hotspotFiles = buildHotspotCounts(sessions, loosePatches);

  const envVariables = [...envMap.values()]
    .map((record) => ({
      name: record.name,
      scope: record.scope,
      description: redactText(record.description, state.secrets),
      sources: record.sources.map((source) => redactText(source, state.secrets)),
      source: record.sources.map((source) => redactText(source, state.secrets)).join(', '),
      sensitive: record.sensitive || isSensitiveName(record.name),
      required: record.required,
    }))
    .sort((a, b) => byName(a.name, b.name));

  const settingsFile = findEntry(sourceDir, ['settings.json'], 'file');
  const settings = settingsFile
    ? deepRedact(readJsonIfPresent(settingsFile) || {}, state.secrets)
    : null;

  const inferredGlobs = inferGlobs({
    sessions,
    loosePatches,
    setup,
    memory,
    metadata: metadata.data,
  });

  const selectedPublic = {
    ...publicCandidate(selectedCandidate),
    label: selectedCandidate.name,
  };

  const result = {
    source: sourceDir,
    sourceDir,
    target: targetDir,
    targetDir,
    layoutType,
    repositories: candidates.map(publicCandidate),
    selectedRepository: selectedPublic,
    repoDir,
    selectionReason,
    settings,
    metadata: { file: metadata.file },
    memory,
    setup,
    envVariables,
    scheduledTasks: scheduled.tasks,
    skippedScheduledTasks: scheduled.skipped,
    sessions,
    loosePatches,
    hotspotFiles,
    inferredGlobs,
    redaction: {
      secretCount: state.secrets.size,
    },
  };

  Object.defineProperty(result, SECRETS, {
    value: [...state.secrets].sort((a, b) => b.length - a.length),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return result;
}

/* -------------------------------------------------------------------------- */
/* Derived migration content                                                  */
/* -------------------------------------------------------------------------- */

function inferGlobs({ sessions, loosePatches, setup, memory, metadata }) {
  const paths = [
    ...sessions.flatMap((session) => session.files),
    ...loosePatches.flatMap((patch) => patch.files),
  ];
  const text = [
    memory?.content ?? '',
    setup?.content ?? '',
    JSON.stringify(metadata ?? {}),
  ].join('\n');

  const extensions = new Set();
  let hasPackageJson = paths.some((file) => /(^|\/)package\.json$/i.test(file));
  for (const file of paths) {
    if (/(^|\/)package\.json$/i.test(file)) {
      hasPackageJson = true;
      continue;
    }
    const ext = path.posix.extname(toPosix(file)).toLowerCase();
    if (ext) extensions.add(ext);
  }

  if (/\b(?:pnpm|npm|yarn|bun)\b|package\.json|corepack/i.test(text)) {
    hasPackageJson = true;
  }
  if (/\btypescript\b|\.tsx?\b/i.test(text)) {
    extensions.add('.ts');
  }
  if (/\bjavascript\b|\.jsx?\b/i.test(text)) {
    extensions.add('.js');
  }
  if (/\bpython\b|\.py\b|pytest/i.test(text)) extensions.add('.py');
  if (/\bgo(?:lang)?\b|go\.mod/i.test(text)) extensions.add('.go');
  if (/\brust\b|cargo\.toml/i.test(text)) extensions.add('.rs');

  const expanded = new Set();
  for (const ext of extensions) {
    if (ext === '.ts') {
      expanded.add('.ts');
      expanded.add('.tsx');
      expanded.add('.js');
      expanded.add('.jsx');
    } else if (ext === '.tsx') {
      expanded.add('.tsx');
      expanded.add('.ts');
      expanded.add('.js');
      expanded.add('.jsx');
    } else if (ext === '.js') {
      expanded.add('.js');
      expanded.add('.jsx');
    } else if (ext === '.jsx') {
      expanded.add('.jsx');
      expanded.add('.js');
    } else if (ext === '.json') {
      // package.json is handled separately; avoid an over-broad JSON glob.
    } else if (ext === '.md') {
      expanded.add('.md');
    } else {
      expanded.add(ext);
    }
  }

  const order = [
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.vue',
    '.svelte',
    '.py',
    '.go',
    '.rs',
    '.java',
    '.kt',
    '.rb',
    '.php',
    '.cs',
    '.swift',
    '.css',
    '.scss',
    '.html',
    '.sql',
    '.sh',
    '.ps1',
    '.md',
  ];
  const globs = order
    .filter((ext) => expanded.has(ext))
    .map((ext) => `**/*${ext}`);
  if (hasPackageJson) globs.push('package.json');
  return globs.length > 0 ? globs.join(', ') : '**/*';
}

function firstUsefulParagraph(value, limit = 240) {
  const lines = String(value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^#+\s/.test(line));
  const text = lines.find((line) => !/^[*-]\s*$/.test(line)) || '';
  return cleanInlineText(text, limit);
}

function buildSessionLessons(sessions, limit = 3_500) {
  if (sessions.length === 0) {
    return '- No historical Jules sessions were present in this export.';
  }
  const lines = sessions.slice(0, 16).map((session) => {
    const summary = firstUsefulParagraph(session.summary || session.plan || session.prompt);
    const detail = summary || 'No summary was available.';
    return `- **${cleanInlineText(session.title, 110)}** (${session.status || 'unknown'}): ${detail}`;
  });
  return clipToBytesOnLine(lines.join('\n'), limit);
}

function buildHotspotMarkdown(hotspotFiles, limit = 2_500) {
  if (!hotspotFiles || hotspotFiles.length === 0) {
    return '- No patch hotspots were detected.';
  }
  const lines = hotspotFiles.slice(0, 24).map(
    (hotspot) =>
      `- ${inlineCode(hotspot.file)} — touched by ${hotspot.count} session${hotspot.count === 1 ? '' : 's'}`,
  );
  return clipToBytesOnLine(lines.join('\n'), limit);
}

function buildSetupLines(setup) {
  if (!setup || setup.commands.length === 0) return ['_No setup commands were detected._'];
  return setup.commands;
}

function detectToolchain(parsed) {
  const haystack = [
    parsed.memory?.content ?? '',
    parsed.setup?.content ?? '',
    parsed.inferredGlobs ?? '',
  ].join('\n');
  const tools = [];
  const add = (name) => {
    if (!tools.includes(name)) tools.push(name);
  };

  const nodeVersion = haystack.match(/\bNode(?:\.js)?\s*(?:version\s*)?(\d{1,2})\b/i);
  if (/\bnode(?:\.js)?\b|\bpnpm\b|\bnpm\b|\byarn\b|\bbun\b|package\.json|corepack/i.test(haystack)) {
    add(nodeVersion ? `Node.js ${nodeVersion[1]}` : 'Node.js');
  }
  if (/\btypescript\b|\.tsx?\b/i.test(haystack)) add('TypeScript');
  if (/\bpnpm\b|pnpm-lock\.yaml/i.test(haystack)) add('pnpm');
  if (/\bnpm\b|package-lock\.json/i.test(haystack)) add('npm');
  if (/\byarn\b|yarn\.lock/i.test(haystack)) add('yarn');
  if (/\bbun\b|bun\.lockb/i.test(haystack)) add('bun');
  if (/\bcorepack\b/i.test(haystack)) add('corepack');
  if (/\bdocker\s+compose\b/i.test(haystack)) add('Docker Compose');
  else if (/\bdocker\b/i.test(haystack)) add('Docker');
  if (/\bpostgres(?:ql)?\b/i.test(haystack)) add('PostgreSQL');
  if (/\bvitest\b/i.test(haystack)) add('Vitest');
  if (/\bjest\b/i.test(haystack)) add('Jest');
  if (/\bplaywright\b/i.test(haystack)) add('Playwright');
  if (/\bpython\b|pytest|\.py\b/i.test(haystack)) add('Python');
  if (/\bcargo\b|\brust\b/i.test(haystack)) add('Rust');
  if (/\bgo\s+test\b|go\.mod/i.test(haystack)) add('Go');
  return tools;
}

function detectCommands(setup, kind, memoryContent = '') {
  const memoryCommands = [];
  const inlineCodeRe = /`([^`\r\n]+)`/g;
  let inlineMatch;
  while ((inlineMatch = inlineCodeRe.exec(String(memoryContent))) !== null) {
    const candidate = inlineMatch[1].trim();
    if (/\b(?:pnpm|npm|yarn|bun|vitest|jest|pytest|cargo|go|make|tsc)\b/i.test(candidate)) {
      memoryCommands.push(candidate);
    }
  }
  const commands = [...new Set([...(setup?.commands ?? []), ...memoryCommands])];
  if (kind === 'test') {
    return commands.filter((command) =>
      /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:vitest|jest|pytest|playwright\s+test|go\s+test|cargo\s+test|make\s+test)\b/i.test(
        command,
      ),
    );
  }
  return commands.filter((command) =>
    /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?build\b|\b(?:cargo|go|make)\s+build\b|\btsc\b|\bvite\s+build\b/i.test(
      command,
    ),
  );
}

function buildAgentsBlock(parsed, secrets) {
  const exportReference = parsed.memory?.file
    ? `${parsed.sourceDir}/${parsed.memory.file}`
    : parsed.repoDir;
  const memoryRaw = parsed.memory?.content || '_No repository memory was found in the export._';
  const memoryLimit = 8_500;
  const memoryClipped = clipToBytesOnLine(memoryRaw, memoryLimit);
  const memoryTruncated = byteLength(memoryClipped) < byteLength(memoryRaw);
  const memory = memoryTruncated
    ? `${memoryClipped}\n\n> **Memory truncated:** The full repository memory remains in the original Jules export at ${inlineCode(exportReference)}.`
    : memoryClipped;

  const lessons = buildSessionLessons(parsed.sessions, 2_200);
  const hotspots = buildHotspotMarkdown(parsed.hotspotFiles, 1_200);

  const intro = [
    AGENTS_START,
    '## Jules migration context',
    '',
    '> Managed by **jules-lifeboat**. Re-running the migrator replaces only this marked block; keep custom instructions outside the markers.',
    '',
    `- Matched repository: ${inlineCode(parsed.selectedRepository.name)}`,
    `- Original export: ${inlineCode(parsed.sourceDir)}`,
    `- Managed rules: ${inlineCode('.agents/rules/jules-migrated.md')}`,
    `- Environment setup skill: ${inlineCode('.agents/skills/jules-env-setup/SKILL.md')}`,
    '- Safety: review generated commands before running them, never commit credentials, and rotate any credential that had a literal value in Jules.',
    '',
    '### Repository memory',
    '',
  ].join('\n');

  const tail = [
    '',
    '### Session lessons and hotspots',
    '',
    lessons,
    '',
    hotspots,
    '',
    '### Migration caveats',
    '',
    '- Jules has been retired; unmerged work is preserved as local patches rather than remote branches.',
    '- Recreate credentials locally through a secret manager or a git-ignored `.env` file. No secret values are copied by this migration.',
    '- Verify scripts, package-manager versions, and test commands against the current repository before relying on them.',
    '- Run `git apply --check` before applying an archived patch, and review it for stale context.',
    '',
    AGENTS_END,
  ].join('\n');

  let block = `${intro}${memory}${tail}`;
  if (byteLength(block) >= AGENTS_BLOCK_LIMIT) {
    block = enforceAgentsBlockCap(block, exportReference);
  }
  block = redactText(block, secrets);
  if (byteLength(block) >= AGENTS_BLOCK_HARD_LIMIT) {
    block = enforceAgentsBlockCap(block, exportReference, AGENTS_BLOCK_HARD_LIMIT - 50);
  }
  return block;
}

function enforceAgentsBlockCap(block, exportReference, limit = AGENTS_BLOCK_LIMIT) {
  const text = String(block);
  const startIndex = text.indexOf(AGENTS_START);
  const endIndex = text.lastIndexOf(AGENTS_END);
  if (startIndex < 0 || endIndex < 0 || endIndex <= startIndex) {
    return truncateWithNotice(
      text,
      limit,
      `Full content remains in the original Jules export at ${exportReference}.`,
    );
  }
  const prefix = text.slice(0, startIndex + AGENTS_START.length);
  const middle = text.slice(startIndex + AGENTS_START.length, endIndex);
  const suffix = text.slice(endIndex);
  const notice = `\n\n> **Truncated:** This managed block reached its size limit. Full content remains in the original Jules export at ${inlineCode(exportReference)}.\n`;
  const budget = Math.max(
    0,
    limit - byteLength(prefix) - byteLength(suffix) - byteLength(notice) - 2,
  );
  const clipped = clipToBytesOnLine(middle, budget);
  const assembled = `${prefix}\n${clipped}${notice}\n${suffix}`;
  if (byteLength(assembled) < AGENTS_BLOCK_HARD_LIMIT) return assembled;
  return truncateWithNotice(
    assembled,
    limit,
    `Full content remains in the original Jules export at ${exportReference}.`,
  );
}

function buildRulesContent(parsed, secrets) {
  const exportReference = parsed.memory?.file
    ? `${parsed.sourceDir}/${parsed.memory.file}`
    : parsed.repoDir;
  const memoryRaw = parsed.memory?.content || '_No repository memory was found in the export._';
  const memoryLimit = 11_000;
  const memoryClipped = clipToBytesOnLine(memoryRaw, memoryLimit);
  const memoryTruncated = byteLength(memoryClipped) < byteLength(memoryRaw);
  const memory = memoryTruncated
    ? `${memoryClipped}\n\n> **Memory truncated:** The full repository memory remains in the original Jules export at ${inlineCode(exportReference)}.`
    : memoryClipped;

  const lessons = buildSessionLessons(parsed.sessions, 3_200);
  const hotspots = buildHotspotMarkdown(parsed.hotspotFiles, 2_000);
  const testCommands = detectCommands(parsed.setup, 'test', parsed.memory?.content);

  const header = [
    '---',
    'description: "Migrated Google Jules repository conventions, learned constraints, and session hotspot guidance."',
    `globs: "${parsed.inferredGlobs}"`,
    '---',
    MANAGED_MARKER,
    '# Jules migrated repository rules',
    '',
    '> Generated by **jules-lifeboat** from a local Jules export. This entire file is managed; re-running the migrator may replace it.',
    '',
    '## Working assumptions',
    '',
    `- Repository: ${inlineCode(parsed.selectedRepository.name)}`,
    `- Original export: ${inlineCode(parsed.sourceDir)}`,
    `- Jules sessions reviewed: ${parsed.sessions.length}`,
    `- Keep changes scoped to the repository and preserve existing user instructions in \`AGENTS.md\`.`,
    '',
    '## Repository memory and constraints',
    '',
  ].join('\n');

  const tail = [
    '',
    '## Session lessons',
    '',
    lessons,
    '',
    '## Hotspot files',
    '',
    hotspots,
    '',
    '## Verification',
    '',
    ...(testCommands.length > 0
      ? testCommands.map((command) => `- ${inlineCode(command)}`)
      : ['- Review the migrated setup skill for the repository test command.']),
    '- Run `git diff --check` and the narrowest relevant test suite before opening a pull request.',
    '- Never commit credentials. Confirm secrets are supplied through the local environment.',
    '',
  ].join('\n');

  let content = `${header}${memory}${tail}`;
  if (byteLength(content) >= RULES_TARGET_LIMIT) {
    content = truncateWithNotice(
      content,
      RULES_TARGET_LIMIT - 60,
      `The full repository memory and history remain in the original Jules export at ${exportReference}.`,
    );
  }
  content = redactText(content, secrets);
  if (byteLength(content) >= RULES_HARD_LIMIT) {
    content = truncateWithNotice(
      content,
      RULES_TARGET_LIMIT - 60,
      `The full repository memory and history remain in the original Jules export at ${exportReference}.`,
    );
  }
  return content.endsWith('\n') ? content : `${content}\n`;
}

function buildSkillContent(parsed, secrets) {
  const tools = detectToolchain(parsed);
  const buildCommands = detectCommands(parsed.setup, 'build', parsed.memory?.content);
  const testCommands = detectCommands(parsed.setup, 'test', parsed.memory?.content);
  const envRows = parsed.envVariables.map(
    (variable) =>
      `| ${markdownCell(inlineCode(variable.name))} | ${markdownCell(variable.source || 'environment')} | ${variable.sensitive ? 'Secret — set locally, never commit' : 'Optional local configuration'} |`,
  );
  if (envRows.length === 0) {
    envRows.push('| _None detected_ | _No environment metadata_ | Review the original setup script |');
  }

  const setupLanguage = /\.ps1$/i.test(parsed.setup?.file ?? '') ? 'powershell' : 'bash';
  const setupScript = parsed.setup?.content
    ? clipToBytesOnLine(parsed.setup.content, 13_000)
    : '# No setup script was found in the Jules export.';

  const header = [
    '---',
    'name: jules-env-setup',
    "description: \"Prepares a migrated Jules project's local development environment by summarizing detected runtimes, required environment variable names, and redacted setup commands for review before execution.\"",
    '---',
    MANAGED_MARKER,
    '# Jules Environment Setup',
    '',
    '> Generated by **jules-lifeboat**. This file is managed; re-running the migrator may replace it. No secret values are copied here.',
    '',
    '> **Safety warning:** Review every command before running it. The setup script came from a retired Jules environment and may contain stale package versions, unsafe flags, or hard-coded credentials (now redacted). Run commands in an isolated checkout and inspect changes before committing.',
    '',
    '## Detected runtimes and tools',
    '',
    ...(tools.length > 0 ? tools.map((tool) => `- ${tool}`) : ['- No specific toolchain was detected; inspect the setup script below.']),
    '',
    '## Required environment variable names',
    '',
    'Values are intentionally absent. Create them locally with your secret manager or a git-ignored `.env` file.',
    '',
    '| Variable | Source | Handling |',
    '| --- | --- | --- |',
    ...envRows,
    '',
    '## Detected build and test commands',
    '',
    ...(buildCommands.length > 0
      ? buildCommands.map((command) => `- Build: ${inlineCode(command)}`)
      : ['- Build: no explicit build command detected.']),
    ...(testCommands.length > 0
      ? testCommands.map((command) => `- Test: ${inlineCode(command)}`)
      : ['- Test: no explicit test command detected.']),
    '',
    '## Redacted setup commands',
    '',
    `Source: ${inlineCode(parsed.setup?.file || 'not present')}`,
    '',
    `\`\`\`${setupLanguage}`,
    setupScript.replace(/```/g, '``\\`'),
    '```',
    '',
    '## Local setup checklist',
    '',
    '1. Install the detected runtime and package manager versions.',
    '2. Set required environment variables locally; rotate any credential that had a literal value in the Jules export.',
    '3. Review and run the setup commands above in a disposable checkout.',
    '4. Run the narrow test command and inspect the diff before creating a branch or pull request.',
    '',
  ].join('\n');

  let content = redactText(header, secrets);
  if (byteLength(content) >= 24_000) {
    content = truncateWithNotice(
      content,
      20_000,
      'Review the original Jules export for the complete setup script.',
    );
  }
  return content.endsWith('\n') ? content : `${content}\n`;
}

/* -------------------------------------------------------------------------- */
/* File planning and archive                                                  */
/* -------------------------------------------------------------------------- */

function makeContentPlan(targetDir, filePath, content, kind, statusOverride = null) {
  const existed = isFile(filePath);
  return {
    path: path.resolve(filePath),
    relativePath: relativeDisplay(targetDir, path.resolve(filePath)),
    content: String(content),
    kind,
    status: statusOverride || (existed ? 'updated' : 'created'),
    existed,
    isBackup: false,
  };
}

function makeBackupPlan(targetDir, backupPath, buffer, forPath) {
  return {
    path: path.resolve(backupPath),
    relativePath: relativeDisplay(targetDir, path.resolve(backupPath)),
    content: buffer,
    kind: 'backup',
    status: 'backed up',
    existed: false,
    isBackup: true,
    forPath: path.resolve(forPath),
  };
}

function planAgentsFile(targetDir, block) {
  const filePath = path.join(targetDir, 'AGENTS.md');
  const backupPath = path.join(targetDir, 'AGENTS.md.pre-jules.bak');
  if (!isFile(filePath)) {
    return {
      plan: makeContentPlan(
        targetDir,
        filePath,
        `# Project Agent Instructions\n\n${block}\n`,
        'agents',
        'created',
      ),
      backups: [],
    };
  }

  const originalBuffer = fs.readFileSync(filePath);
  const original = originalBuffer.toString('utf8');
  const startIndex = original.indexOf(AGENTS_START);
  const endIndex = startIndex >= 0 ? original.indexOf(AGENTS_END, startIndex) : -1;
  const hasManagedBlock = startIndex >= 0 && endIndex > startIndex;
  const backups = [];
  let content;
  let status;

  if (hasManagedBlock) {
    content =
      original.slice(0, startIndex) +
      block +
      original.slice(endIndex + AGENTS_END.length);
    status = 'updated';
  } else {
    content = `${original}\n\n${block}`;
    status = 'backed up';
    if (!isFile(backupPath)) {
      backups.push(makeBackupPlan(targetDir, backupPath, originalBuffer, filePath));
    }
  }

  return {
    plan: makeContentPlan(targetDir, filePath, content, 'agents', status),
    backups,
  };
}

function planManagedFile(targetDir, filePath, content, kind, marker = MANAGED_MARKER) {
  const backups = [];
  let status;
  if (!isFile(filePath)) {
    status = 'created';
  } else {
    const originalBuffer = fs.readFileSync(filePath);
    const original = originalBuffer.toString('utf8');
    if (!original.includes(marker)) {
      const backupPath = `${filePath}.pre-jules.bak`;
      if (!isFile(backupPath)) {
        backups.push(makeBackupPlan(targetDir, backupPath, originalBuffer, filePath));
      }
      status = 'backed up';
    } else {
      status = 'updated';
    }
  }
  return {
    plan: makeContentPlan(targetDir, filePath, content, kind, status),
    backups,
  };
}

function sanitizeArchiveBase(value) {
  const sanitized = String(value ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 120);
  return sanitized || 'patch';
}

function buildArchive(parsed, secrets, enabled) {
  const archiveDir = path.join(
    parsed.targetDir,
    '.agents',
    'jules-archive',
    'patches',
  );
  if (!enabled) {
    return {
      enabled: false,
      archiveDir,
      patches: [],
      plans: [],
      indexContent: '',
      indexPlan: null,
    };
  }

  const entries = [];
  for (const session of parsed.sessions) {
    if (session.merged) continue;
    for (let index = 0; index < session.patches.length; index += 1) {
      const base = sanitizeArchiveBase(redactText(session.id, secrets));
      const suffix = session.patches.length > 1 ? `-${index + 1}` : '';
      entries.push({
        baseName: `${base}${suffix}`,
        sessionId: session.id,
        sessionTitle: session.title,
        source: session.source,
        content: session.patches[index],
      });
    }
  }
  for (const loose of parsed.loosePatches) {
    entries.push({
      baseName: sanitizeArchiveBase(redactText(loose.id, secrets)),
      sessionId: loose.id,
      sessionTitle: loose.title,
      source: loose.source,
      content: loose.patch,
    });
  }

  const usedNames = new Set();
  const patches = [];
  for (const entry of entries) {
    let name = `${entry.baseName}.patch`;
    let counter = 2;
    while (usedNames.has(name.toLowerCase())) {
      name = `${entry.baseName}-${counter}.patch`;
      counter += 1;
    }
    usedNames.add(name.toLowerCase());
    const content = redactText(entry.content, secrets).trimEnd();
    if (!content) continue;
    patches.push({
      name,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      source: entry.source,
      content: `${content}\n`,
      path: path.join(archiveDir, name),
    });
  }

  const indexRows = patches.map(
    (patch) =>
      `| ${inlineCode(patch.name)} | ${markdownCell(patch.sessionId)} | ${markdownCell(patch.source)} |`,
  );
  const commandBlocks = patches.map((patch) => {
    const patchPath = `.agents/jules-archive/patches/${patch.name}`;
    return [
      `# ${patch.sessionId}`,
      `git apply --check "${patchPath}"`,
      `git apply "${patchPath}"`,
    ].join('\n');
  });

  const indexContent = redactText(
    [
      '# Jules Unmerged Patch Archive',
      '',
      `Generated by **jules-lifeboat** from ${inlineCode(parsed.sourceDir)}.`,
      '',
      'These patches came from unmerged, open, failed, pending, or unknown-status Jules sessions, plus loose diff files. They are not applied automatically. Secret literals found in the export have been redacted.',
      '',
      '## Safety',
      '',
      '- Review every diff before applying it. Jules context may be stale.',
      '- Apply one patch at a time in a clean working tree.',
      '- Run `git apply --check` first, resolve conflicts locally, and never commit credentials.',
      '- Use a dedicated `patrol/*` branch and a Draft PR if the patch feeds an automated workflow.',
      '',
      '## Patches',
      '',
      '| Patch | Session | Source |',
      '| --- | --- | --- |',
      ...(indexRows.length > 0 ? indexRows : ['| _None_ | _No unmerged patches found_ | |']),
      '',
      '## Apply instructions',
      '',
      ...(commandBlocks.length > 0
        ? ['```bash', ...commandBlocks.flatMap((block) => [block, '']), '```']
        : ['No patches were archived.']),
      '',
      'The machine-readable index is this file. The migration report contains additional session and hotspot context.',
      '',
    ].join('\n'),
    secrets,
  );

  const plans = patches.map((patch) =>
    makeContentPlan(parsed.targetDir, patch.path, patch.content, 'archive-patch'),
  );
  const indexPath = path.join(archiveDir, 'INDEX.md');
  const indexPlan = makeContentPlan(
    parsed.targetDir,
    indexPath,
    indexContent,
    'archive-index',
  );
  plans.push(indexPlan);

  return {
    enabled: true,
    archiveDir,
    patches,
    plans,
    indexContent,
    indexPlan,
  };
}

/* -------------------------------------------------------------------------- */
/* Report                                                                    */
/* -------------------------------------------------------------------------- */

function shellDoubleQuote(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .replace(/\$/g, '\\$')
    .replace(/\r?\n/g, ' ');
}

function bulletList(values, emptyText) {
  if (!values || values.length === 0) return `- ${emptyText}`;
  return values.map((value) => `- ${value}`).join('\n');
}

function buildReport({ parsed, artifacts, backups, archive, reportPath, options, secrets }) {
  const files = [...artifacts, ...backups];
  const fileRows = files.map((file) => {
    const planned = options.dryRun && !file.isBackup ? `${file.status}` : file.status;
    return `| ${inlineCode(file.relativePath)} | ${planned} | ${file.kind === 'backup' ? 'Original content preserved' : 'Managed migration artifact'} |`;
  });
  if (!files.some((file) => file.path === path.resolve(reportPath))) {
    fileRows.push(
      `| ${inlineCode(relativeDisplay(parsed.targetDir, reportPath))} | ${isFile(reportPath) ? 'updated' : 'created'} | Migration checklist report |`,
    );
  }

  const backupLabels = backups.map((backup) => inlineCode(backup.relativePath));
  const archiveLabels = archive.patches.map((patch) => inlineCode(patch.name));
  const sensitiveVariables = parsed.envVariables.filter((variable) => variable.sensitive);
  const envRows = parsed.envVariables.map((variable) => {
    const redaction = variable.sensitive
      ? 'Redacted — literal value omitted'
      : 'No secret value migrated';
    const setup = variable.sensitive
      ? `Set ${inlineCode(variable.name)} locally via a secret manager or git-ignored \`.env\`; rotate it before use.`
      : `Optional local configuration for ${inlineCode(variable.name)}; not copied.`;
    return `| ${markdownCell(inlineCode(variable.name))} | ${markdownCell(variable.source || 'environment')} | ${redaction} | ${markdownCell(setup)} |`;
  });
  if (envRows.length === 0) {
    envRows.push('| _None detected_ | _No environment metadata_ | _Nothing to redact_ | Review the original setup script. |');
  }

  const taskSections = parsed.scheduledTasks.map((task, index) => {
    const guardrailedPrompt = `${task.prompt || task.name} Use a dedicated patrol/* branch and open a Draft PR; do not push directly to main or merge automatically.`;
    const schedulePrompt = `/schedule ${task.schedule} ${guardrailedPrompt}`;
    const agyCommand = `agy -p "${shellDoubleQuote(guardrailedPrompt)}"`;
    return [
      `### 4.${index + 1} ${task.name}`,
      '',
      `- Schedule: ${inlineCode(task.schedule)}`,
      `- Source: ${inlineCode(task.source)}`,
      `- State: ${task.enabled ? 'enabled in export' : 'disabled in export (review before enabling)'}`,
      `- Guardrail: use a dedicated \`patrol/*\` branch and a Draft PR. Never push to \`main\` or merge automatically.`,
      '',
      'Ready-to-copy `/schedule` prompt:',
      '',
      '```text',
      schedulePrompt,
      '```',
      '',
      'Headless CLI equivalent:',
      '',
      '```bash',
      agyCommand,
      '```',
      '',
    ].join('\n');
  });

  const archivedSessionIds = new Set(
    archive.enabled ? archive.patches.map((patch) => patch.sessionId) : [],
  );
  const sessionRows = parsed.sessions.map((session) => {
    const archived = archivedSessionIds.has(session.id);
    return `| ${markdownCell(inlineCode(session.id))} | ${markdownCell(session.title)} | ${markdownCell(session.status)} | ${session.merged ? 'yes' : 'no'} | ${session.files.length} | ${archived ? 'yes' : 'no'} |`;
  });
  if (sessionRows.length === 0) {
    sessionRows.push('| _None_ | _No historical sessions found_ | — | — | 0 | no |');
  }

  const hotspotRows = parsed.hotspotFiles
    .slice(0, 30)
    .map(
      (hotspot) =>
        `| ${markdownCell(inlineCode(hotspot.file))} | ${hotspot.count} |`,
    );
  if (hotspotRows.length === 0) {
    hotspotRows.push('| _None detected_ | 0 |');
  }

  const archiveRows = archive.patches.map(
    (patch) =>
      `| ${markdownCell(inlineCode(patch.name))} | ${markdownCell(patch.sessionId)} | ${markdownCell(patch.source)} |`,
  );
  const archiveCommands = archive.patches.flatMap((patch) => {
    const patchPath = `.agents/jules-archive/patches/${patch.name}`;
    return [
      `git apply --check "${patchPath}"`,
      `git apply "${patchPath}"`,
    ];
  });

  const overview = [
    '| Item | Value |',
    '| --- | --- |',
    `| Export path | ${markdownCell(inlineCode(parsed.sourceDir))} |`,
    `| Layout type | ${parsed.layoutType === 'account-multi-repo' ? 'Account-level multi-repo' : 'Single-repo export'} |`,
    `| Matched repository | ${markdownCell(inlineCode(parsed.selectedRepository.name))} (${markdownCell(parsed.selectionReason)}) |`,
    `| Memory sections | ${parsed.memory.sections} |`,
    `| Setup steps | ${parsed.setup.steps} |`,
    `| Environment variables | ${parsed.envVariables.length} |`,
    `| Historical sessions | ${parsed.sessions.length} |`,
    `| Archived patches | ${archive.patches.length} |`,
    `| Scheduled tasks bridged | ${parsed.scheduledTasks.length} |`,
    `| Scheduled tasks skipped | ${parsed.skippedScheduledTasks} (not matching the selected repository) |`,
    `| Dry run | ${options.dryRun ? 'yes — no files or directories were written' : 'no'} |`,
    `| Patch archive | ${archive.enabled ? 'enabled' : 'disabled by --no-archive-patches'} |`,
    `| Backups | ${backupLabels.length > 0 ? backupLabels.join(', ') : 'none needed'} |`,
    '',
  ].join('\n');

  const report = [
    '# Jules Migration Report',
    '',
    '> Generated by **jules-lifeboat** from local files only. No Jules API or network calls were made. All detected secret literal values are omitted or redacted.',
    '',
    '## 1. Migration Overview',
    '',
    overview,
    '## 2. Automatically Migrated Files',
    '',
    '| File | Status | Notes |',
    '| --- | --- | --- |',
    ...fileRows,
    '',
    '## 3. Manual Action Required — Credentials & Environment Variables',
    '',
    '| Variable | Source | Redaction status | Recommended local setup |',
    '| --- | --- | --- | --- |',
    ...envRows,
    '',
    ...(sensitiveVariables.length > 0
      ? [
          '> **Credential rotation warning:** The Jules export contained literal values for the sensitive variables above. Treat those values as exposed, rotate them in the upstream provider, and store the replacements in a local secret manager or git-ignored `.env` file. Never paste values into this report, `AGENTS.md`, rules, skills, or archived patches.',
          '',
        ]
      : [
          '> No sensitive environment variable values were detected in the export. Review the original setup script for inline credentials before running anything.',
          '',
        ]),
    '## 4. Scheduled Tasks Bridge',
    '',
    'Jules schedules do not run automatically after migration. Copy a prompt into Antigravity `/schedule`, or use the headless command with your own local automation. Use the `async-patrol` skill bundled with `jules-lifeboat` for ready-to-run patrol templates.',
    '',
    '> **Branch and PR guardrail:** every scheduled task must target a dedicated `patrol/*` branch and open a Draft PR. Do not push directly to `main`, do not force-push, and do not enable auto-merge.',
    '',
    ...(taskSections.length > 0
      ? taskSections
      : ['No matching scheduled tasks were found for the selected repository.\n']),
    '## 5. Historical Sessions & Diffs Summary',
    '',
    '| Session | Title | Status | Merged | Diff files | Archived |',
    '| --- | --- | --- | --- | --- | --- |',
    ...sessionRows,
    '',
    '### 5.1 Hotspot files',
    '',
    '| File | Session touches |',
    '| --- | --- |',
    ...hotspotRows,
    '',
    '### 5.2 Archived unmerged patches',
    '',
    ...(archive.patches.length > 0
      ? [
          'Review the archive index at `.agents/jules-archive/patches/INDEX.md`. Patches are never applied automatically.',
          '',
          '| Patch | Session | Source |',
          '| --- | --- | --- |',
          ...archiveRows,
          '',
          '```bash',
          ...archiveCommands,
          '```',
          '',
        ]
      : [
          archive.enabled
            ? 'No unmerged patches were archived.'
            : 'Patch archiving was disabled with `--no-archive-patches`.',
          '',
        ]),
    '## 6. 5-Minute Verification Checklist',
    '',
    '- [ ] Confirm the matched repository and counts in this report are correct.',
    '- [ ] Rotate every credential listed in section 3 and set it locally; verify no raw value appears in git history or generated files.',
    '- [ ] Review `.agents/skills/jules-env-setup/SKILL.md` commands before running them.',
    '- [ ] Run the repository setup and narrowest test command in a disposable checkout.',
    '- [ ] Check `.agents/rules/jules-migrated.md` has a valid quoted `globs:` string and a `jules-lifeboat:managed` marker.',
    '- [ ] Verify `AGENTS.md` contains one managed block and that custom instructions outside the markers are untouched.',
    '- [ ] Run `git apply --check` for each archived patch you intend to use.',
    '- [ ] Copy a matching `/schedule` prompt and confirm the `patrol/*` plus Draft PR guardrail before enabling it.',
    '',
  ].join('\n');

  return redactText(report, secrets);
}

/* -------------------------------------------------------------------------- */
/* Migration                                                                  */
/* -------------------------------------------------------------------------- */

function ensureParent(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function executePlans(targetDir, artifacts, backups, dryRun) {
  if (dryRun) return { written: 0, backupsWritten: 0 };
  fs.mkdirSync(targetDir, { recursive: true });
  let backupsWritten = 0;
  for (const backup of backups) {
    if (isFile(backup.path)) continue;
    ensureParent(backup.path);
    try {
      fs.writeFileSync(backup.path, backup.content, { flag: 'wx' });
      backupsWritten += 1;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  for (const plan of artifacts) {
    ensureParent(plan.path);
    fs.writeFileSync(plan.path, plan.content, 'utf8');
  }
  return { written: artifacts.length, backupsWritten };
}

function formatResultFile(plan) {
  return {
    path: plan.path,
    relativePath: plan.relativePath,
    kind: plan.kind,
    status: plan.status,
    isBackup: Boolean(plan.isBackup),
    bytes: Buffer.isBuffer(plan.content)
      ? plan.content.length
      : byteLength(plan.content),
  };
}

/**
 * Migrate a local Jules export into a target project. The migration is
 * intentionally non-destructive for AGENTS.md and backs up unmarked rules and
 * skills once before taking ownership.
 */
export function migrateJulesExport(
  sourceOrOptions,
  targetOrOptions = {},
  maybeOptions = {},
) {
  let options;
  if (sourceOrOptions && typeof sourceOrOptions === 'object') {
    options = { ...sourceOrOptions };
  } else if (typeof targetOrOptions === 'string') {
    options = { ...maybeOptions, source: sourceOrOptions, target: targetOrOptions };
  } else {
    options = { ...(targetOrOptions || {}), source: sourceOrOptions };
  }
  if (!options.target) {
    throw new Error('A target project directory is required for migration.');
  }
  const targetDir = path.resolve(options.target);
  const parsed = parseJulesExport({ ...options, target: targetDir });
  const secrets = parsed[SECRETS] || [];
  const dryRun = Boolean(options.dryRun);
  const archivePatches = options.archivePatches !== false;
  const reportPath = options.report
    ? path.resolve(options.report)
    : path.join(targetDir, 'JULES_MIGRATION_REPORT.md');

  const agentsBlock = buildAgentsBlock(parsed, secrets);
  const agentsPlanResult = planAgentsFile(targetDir, agentsBlock);

  let rulesContent = buildRulesContent(parsed, secrets);
  if (byteLength(rulesContent) >= RULES_HARD_LIMIT) {
    rulesContent = truncateWithNotice(
      rulesContent,
      RULES_TARGET_LIMIT - 60,
      `See the original Jules export at ${parsed.sourceDir} for full details.`,
    );
  }
  const rulesPath = path.join(targetDir, '.agents', 'rules', 'jules-migrated.md');
  const rulesPlanResult = planManagedFile(
    targetDir,
    rulesPath,
    rulesContent,
    'rules',
  );

  const skillContent = redactText(buildSkillContent(parsed, secrets), secrets);
  const skillPath = path.join(
    targetDir,
    '.agents',
    'skills',
    'jules-env-setup',
    'SKILL.md',
  );
  const skillPlanResult = planManagedFile(
    targetDir,
    skillPath,
    skillContent,
    'skill',
  );

  const archive = buildArchive(parsed, secrets, archivePatches);
  for (const patch of archive.patches) {
    patch.content = redactText(patch.content, secrets);
  }

  const baseArtifacts = [
    agentsPlanResult.plan,
    rulesPlanResult.plan,
    skillPlanResult.plan,
    ...archive.plans,
  ];
  const backups = [
    ...agentsPlanResult.backups,
    ...rulesPlanResult.backups,
    ...skillPlanResult.backups,
  ];

  let reportContent = buildReport({
    parsed,
    artifacts: baseArtifacts,
    backups,
    archive,
    reportPath,
    options: { dryRun },
    secrets,
  });
  reportContent = redactText(reportContent, secrets);
  const reportPlan = makeContentPlan(
    targetDir,
    reportPath,
    reportContent,
    'report',
    isFile(reportPath) ? 'updated' : 'created',
  );

  const artifacts = [...baseArtifacts, reportPlan];
  const execution = executePlans(targetDir, artifacts, backups, dryRun);

  return {
    ok: true,
    dryRun,
    source: parsed.sourceDir,
    target: targetDir,
    layoutType: parsed.layoutType,
    selectedRepo: parsed.selectedRepository.name,
    selectionReason: parsed.selectionReason,
    reportPath,
    archiveDir: archive.enabled ? archive.archiveDir : null,
    summary: {
      memorySections: parsed.memory.sections,
      setupSteps: parsed.setup.steps,
      envVars: parsed.envVariables.length,
      sessions: parsed.sessions.length,
      loosePatches: parsed.loosePatches.length,
      archivedPatches: archive.patches.length,
      scheduledTasks: parsed.scheduledTasks.length,
      skippedScheduledTasks: parsed.skippedScheduledTasks,
      files: artifacts.length,
      backups: backups.length,
    },
    files: [...artifacts, ...backups].map(formatResultFile),
    backups: backups.map((backup) => backup.relativePath),
    warnings: [
      ...(parsed.setup.file
        ? ['Review migrated setup commands before executing them.']
        : []),
      ...(parsed.envVariables.some((variable) => variable.sensitive)
        ? ['Sensitive environment variables were redacted; rotate their exported values.']
        : []),
    ],
    dryRunWrites: dryRun ? 0 : execution.written,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI entrypoint                                                             */
/* -------------------------------------------------------------------------- */

function printHumanResult(result) {
  const lines = [
    `${result.dryRun ? 'Dry run complete' : 'Migration complete'}.`,
    `Source: ${result.source}`,
    `Target: ${result.target}`,
    `Repository: ${result.selectedRepo} (${result.selectionReason})`,
    `Files ${result.dryRun ? 'planned' : 'written'}: ${result.summary.files}`,
    `Archived patches: ${result.summary.archivedPatches}`,
    `Report: ${result.reportPath}`,
  ];
  if (result.dryRun) lines.push('No files or directories were written.');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${redactText(error?.message || String(error))}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }

  try {
    const result = migrateJulesExport(options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      printHumanResult(result);
    }
  } catch (error) {
    process.stderr.write(
      `Migration failed: ${redactText(error?.message || String(error))}\n`,
    );
    process.exitCode = 1;
  }
}

const invokedPath =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  main();
}
