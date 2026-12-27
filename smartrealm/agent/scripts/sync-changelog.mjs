#!/usr/bin/env node
/**
 * Single-source-of-truth release notes validator & CHANGELOG.md generator.
 *
 * Source: smartrealm/agent/releases.json
 * Output: CHANGELOG.md (repo root)
 *
 * Usage:
 *   node smartrealm/agent/scripts/sync-changelog.mjs          # validate + regenerate CHANGELOG.md
 *   node smartrealm/agent/scripts/sync-changelog.mjs --check  # validate + enforce agentVersion exists
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(agentDir, '..', '..');
const releasesPath = path.join(agentDir, 'releases.json');
const mainGoPath = path.join(agentDir, 'main.go');
const changelogPath = path.join(repoRoot, 'CHANGELOG.md');

const checkOnly = process.argv.includes('--check');

const VALID_TYPES = new Set(['feat', 'security', 'perf', 'fix', 'refactor']);
const TYPE_LABELS = {
  feat: '新增',
  security: '安全加固',
  perf: '优化体验',
  fix: '问题修复',
  refactor: '架构演进',
};
const TYPE_ORDER = ['feat', 'security', 'perf', 'fix', 'refactor'];

function fail(msg) {
  console.error(`ERROR [sync-changelog]: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(releasesPath)) {
  fail(`Missing ${releasesPath}`);
}

let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(releasesPath, 'utf8'));
} catch (err) {
  fail(`Invalid JSON in releases.json: ${err.message}`);
}

if (!parsed || !Array.isArray(parsed.releases) || parsed.releases.length === 0) {
  fail('releases.json must contain a non-empty "releases" array');
}

const seen = new Set();
const verRe = /^v\d+\.\d+\.\d+$/;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

for (const rel of parsed.releases) {
  if (!rel || typeof rel.version !== 'string' || !verRe.test(rel.version)) {
    fail(`Invalid version entry: ${JSON.stringify(rel && rel.version)}`);
  }
  if (seen.has(rel.version)) {
    fail(`Duplicate release version: ${rel.version}`);
  }
  seen.add(rel.version);
  if (typeof rel.date !== 'string' || !dateRe.test(rel.date)) {
    fail(`Invalid date for ${rel.version}: ${rel.date}`);
  }
  if (typeof rel.title !== 'string' || !rel.title.trim()) {
    fail(`Missing title for ${rel.version}`);
  }
  if (!Array.isArray(rel.items) || rel.items.length === 0) {
    fail(`Release ${rel.version} must have at least one item`);
  }
  for (const item of rel.items) {
    if (!item || !VALID_TYPES.has(item.type)) {
      fail(`Invalid item type in ${rel.version}: ${item && item.type}`);
    }
    if (typeof item.text !== 'string' || !item.text.trim()) {
      fail(`Empty item text in ${rel.version}`);
    }
  }
}

// Enforce current agentVersion in main.go has an entry in releases.json
const mainGoSrc = fs.readFileSync(mainGoPath, 'utf8');
const m = mainGoSrc.match(/agentVersion\s*=\s*"([^"]+)"/);
if (!m) {
  fail(`Could not locate agentVersion in ${mainGoPath}`);
}
const currentTag = `v${m[1]}`;
if (!seen.has(currentTag)) {
  fail(
    `Current agentVersion (${currentTag}) is missing from smartrealm/agent/releases.json — please add release notes before building!`,
  );
}

// Render CHANGELOG.md
const lines = [
  '# 灵域 · CloudRealm 更新日志 (Changelog)',
  '',
  '> 本文件由 [`smartrealm/agent/releases.json`](smartrealm/agent/releases.json) 自动生成，与桌面端更新弹窗、历史更新日志及 Web 控制台版本库共享同一份签名数据源。',
  '',
];

for (const rel of parsed.releases) {
  lines.push(`## ${rel.version} (${rel.date}) — ${rel.title}`);
  lines.push('');
  const grouped = new Map();
  for (const item of rel.items) {
    if (!grouped.has(item.type)) grouped.set(item.type, []);
    grouped.get(item.type).push(item.text);
  }
  for (const t of TYPE_ORDER) {
    const arr = grouped.get(t);
    if (!arr || arr.length === 0) continue;
    lines.push(`### ${TYPE_LABELS[t]}`);
    for (const txt of arr) {
      lines.push(`- ${txt}`);
    }
    lines.push('');
  }
}

const rendered = lines.join('\n').trimEnd() + '\n';

if (checkOnly) {
  console.log(`OK [sync-changelog]: validated ${parsed.releases.length} releases; current ${currentTag} present.`);
} else {
  fs.writeFileSync(changelogPath, rendered, 'utf8');
  console.log(`Generated ${changelogPath} (${parsed.releases.length} releases; current ${currentTag}).`);
}
