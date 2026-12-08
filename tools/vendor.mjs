#!/usr/bin/env node
// Read-only vendoring pipeline.
//
// Reads the live harness from ~/.config/opencode (never writes there) and
// produces a sanitized, manifest-covered copy under <repo>/vendor:
//   vendor/harness/**                    sanitized harness files
//   vendor/templates/opencode.jsonc.template
//   manifest.json                        sha256 + origin for every vendored file
//
// Usage:
//   node tools/vendor.mjs            # (re)build vendor tree + manifest
//   node tools/vendor.mjs --check    # re-hash and exit non-zero on drift
//
// Absolute user paths become {{HOME}} / {{CONFIG_DIR}}, the Telegram channel id
// becomes {{CHANNEL_ID}} and provider keys become {{SECRET:<provider>}}.
// Key VALUES are never printed or written anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot, configDir, home } from '../tui/core/paths.mjs';
import { buildManifest, verifyManifest, readManifest, writeManifest } from '../tui/core/manifest.mjs';
import { secretLiteralScan } from '../tui/core/secrets.mjs';

const REPO = repoRoot();
const VENDOR = path.join(REPO, 'vendor');
const HARNESS_OUT = path.join(VENDOR, 'harness');
const TEMPLATES_OUT = path.join(VENDOR, 'templates');
const MANIFEST_FILE = path.join(REPO, 'manifest.json');
const SOURCE = process.env.KRAKEN_SOURCE || configDir();

const EXCLUDE_DIRS = new Set(['state', 'curator', 'memory', 'models', 'node_modules', '__pycache__']);
const AGENTS = new Set(['build.md', 'test.md', 'verify.md', 'research.md', 'criticize.md', 'kraken.md']);
const MCP_DIRS = new Set(['searxng', 'hermes-remote', 'docker', 'docker-engine']);
const CHANNEL_ID = '-1005612806855';

function isExcluded(rel) {
  const parts = rel.split('/');
  if (parts.some((p) => EXCLUDE_DIRS.has(p))) return true;
  if (parts.some((p) => p === '.deleted' || p.includes('.bak') || p === 'service.json')) return true;
  return false;
}

function isIncluded(rel) {
  const p = rel.split('/');
  switch (p[0]) {
    case 'plugins':
      return p.length === 2 && p[1].endsWith('.js');
    case 'agents':
      return p.length === 2 && AGENTS.has(p[1]);
    case 'skills':
      return (
        p[p.length - 1] === 'SKILL.md' ||
        (p.length >= 3 && p[p.length - 2] === 'references' && p[p.length - 1].endsWith('.md'))
      );
    case 'mcp':
      return p.length >= 2 && MCP_DIRS.has(p[1]);
    case 'scripts':
      return p.length === 2 && (p[1].endsWith('.py') || p[1].endsWith('.mjs') || p[1].endsWith('.ps1') || p[1].endsWith('.vbs'));
    case 'docs':
      return p.length === 2 && (p[1].endsWith('.md') || p[1].endsWith('.html'));
    case 'lib':
      return p.length === 2 && p[1].endsWith('.js');
    case 'tests':
      // tests/*.test.mjs and tests/*.test.py only: tests/eval/** holds real
      // session transcripts (machine paths, 39KB) and must never be vendored.
      // The two Python suites (lane-watch, lane-daily-check) are vendored so a
      // fresh install can verify its own watchdog, not just the JS plugins.
      return p.length === 2 && (p[1].endsWith('.mjs') || (p[1].startsWith('lane-') && p[1].endsWith('.test.py')));
    default:
      return false;
  }
}

function collectSourceFiles() {
  const out = [];
  const visit = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const ent of entries) {
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (isExcluded(relPath)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) visit(abs, relPath);
      else if (ent.isFile() && isIncluded(relPath)) out.push(relPath);
    }
  };
  visit(SOURCE, '');
  return out.sort();
}

function replaceAllCI(text, needle, token) {
  if (!needle) return text;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'gi'), token);
}

function pathVariants(p) {
  const win = p.replace(/\//g, '\\');
  const fwd = p.replace(/\\/g, '/');
  const jsonWin = win.replace(/\\/g, '\\\\');
  return [...new Set([jsonWin, win, fwd])].sort((a, b) => b.length - a.length);
}

/** literal -> provider id, discovered from the live opencode.jsonc (never echoed). */
function discoverSecretMap() {
  const file = path.join(SOURCE, 'opencode.jsonc');
  const map = new Map();
  if (!fs.existsSync(file)) return map;
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return map;
  }
  for (const [pid, block] of Object.entries(cfg.providers || {})) {
    const key = block && block.settings ? block.settings.apiKey : undefined;
    if (typeof key === 'string' && key.length >= 8) map.set(key, pid);
    for (const value of Object.values((block && block.headers) || {})) {
      if (typeof value === 'string' && value.length >= 24) map.set(value, pid);
    }
  }
  return map;
}

function sanitizeText(text, ctx, rel) {
  let out = text;
  for (const variant of pathVariants(ctx.configDir)) out = replaceAllCI(out, variant, '{{CONFIG_DIR}}');
  for (const variant of pathVariants(ctx.home)) out = replaceAllCI(out, variant, '{{HOME}}');
  out = out.split(CHANNEL_ID).join('{{CHANNEL_ID}}');
  const literals = [...ctx.secretMap.keys()].sort((a, b) => b.length - a.length);
  for (const literal of literals) {
    const provider = ctx.secretMap.get(literal);
    const parts = out.split(literal);
    if (parts.length > 1) {
      ctx.secretCounts.set(provider, (ctx.secretCounts.get(provider) || 0) + (parts.length - 1));
      out = parts.join(`{{SECRET:${provider}}}`);
    }
  }
  const hits = secretLiteralScan(out);
  if (hits.length > 0) {
    const patterns = [...new Set(hits.map((h) => h.pattern))].join(', ');
    throw new Error(`unsanitized secret literal in ${rel} (patterns: ${patterns})`);
  }
  return out;
}

function assertInside(parent, child) {
  const p = path.resolve(parent);
  const c = path.resolve(child);
  if (c !== p && !c.startsWith(p + path.sep)) throw new Error(`destination escapes ${parent}`);
  return c;
}

function structuralTemplateTokens(cfg) {
  const servers = (cfg.mcp && cfg.mcp.servers) || {};
  for (const server of Object.values(servers)) {
    if (!Array.isArray(server.command)) continue;
    server.command = server.command.map((part) => {
      if (part === 'C:\\Windows\\py.exe') return '{{PYTHON_EXE_WIN}}';
      return part;
    });
    if (server.command[0] === 'node') server.command[0] = '{{NODE_EXE}}';
  }
  return cfg;
}

function buildTemplate(ctx) {
  const file = path.join(SOURCE, 'opencode.jsonc');
  if (!fs.existsSync(file)) throw new Error(`source config not found: ${file}`);
  const raw = fs.readFileSync(file, 'utf8');
  const sanitized = sanitizeText(raw, ctx, 'opencode.jsonc (template)');
  let cfg;
  try {
    cfg = JSON.parse(sanitized);
  } catch {
    throw new Error('sanitized opencode.jsonc is not valid JSON');
  }
  structuralTemplateTokens(cfg);
  const rendered = JSON.stringify(cfg, null, 2) + '\n';
  const hits = secretLiteralScan(rendered);
  if (hits.length > 0) throw new Error('template still contains secret literals after sanitization');
  return rendered;
}

function installRelFor(rel) {
  if (rel === 'templates/opencode.jsonc.template') return 'opencode.jsonc';
  if (rel.startsWith('harness/')) return rel.slice('harness/'.length);
  return rel;
}

function originFor(rel) {
  if (rel === 'templates/opencode.jsonc.template') return path.join(SOURCE, 'opencode.jsonc');
  if (rel.startsWith('harness/')) return path.join(SOURCE, rel.slice('harness/'.length));
  return path.join(SOURCE, rel);
}

function printSummary(stats, ctx) {
  const secrets = [...ctx.secretCounts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([provider, n]) => `${provider}:${n}`)
    .join(' ');
  console.log(`vendor: ${stats.files} files, ${stats.bytes} bytes`);
  console.log(`secrets replaced: ${secrets || 'none'}`);
  console.log(`manifest: ${path.relative(REPO, MANIFEST_FILE).split(path.sep).join('/')} (${stats.entries} entries)`);
}

function main(argv) {
  const args = new Set(argv.slice(2));
  const check = args.has('--check');

  if (check) {
    if (!fs.existsSync(MANIFEST_FILE)) {
      console.error('manifest.json missing; run node tools/vendor.mjs first');
      return 1;
    }
    const manifest = readManifest(MANIFEST_FILE);
    const result = verifyManifest(manifest, VENDOR);
    if (!result.ok) {
      for (const drift of result.drift) console.error(`drift: ${drift.path}`);
      for (const miss of result.missing) console.error(`missing: ${miss}`);
      console.error(`manifest check FAILED (${result.checked} checked)`);
      return 1;
    }
    console.log(`manifest check OK (${result.checked} files)`);
    return 0;
  }

  if (!fs.existsSync(SOURCE)) throw new Error(`source harness not found: ${SOURCE}`);
  const relToRepo = path.relative(REPO, SOURCE);
  if (relToRepo === '' || (!relToRepo.startsWith('..') && !path.isAbsolute(relToRepo))) {
    throw new Error('refusing to vendor: source is inside the repository');
  }
  assertInside(REPO, VENDOR);
  assertInside(REPO, MANIFEST_FILE);

  const ctx = {
    home: home(),
    configDir: SOURCE,
    secretMap: discoverSecretMap(),
    secretCounts: new Map(),
  };

  const files = collectSourceFiles();
  if (files.length === 0) throw new Error('no source files matched the include list');

  fs.rmSync(HARNESS_OUT, { recursive: true, force: true });
  fs.rmSync(TEMPLATES_OUT, { recursive: true, force: true });
  fs.mkdirSync(HARNESS_OUT, { recursive: true });
  fs.mkdirSync(TEMPLATES_OUT, { recursive: true });

  let bytes = 0;
  for (const rel of files) {
    const src = path.join(SOURCE, rel);
    const dest = assertInside(HARNESS_OUT, path.join(HARNESS_OUT, rel));
    const text = fs.readFileSync(src, 'utf8');
    const sanitized = sanitizeText(text, ctx, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, sanitized);
    bytes += Buffer.byteLength(sanitized);
  }

  const template = buildTemplate(ctx);
  const templateDest = assertInside(TEMPLATES_OUT, path.join(TEMPLATES_OUT, 'opencode.jsonc.template'));
  fs.writeFileSync(templateDest, template);
  bytes += Buffer.byteLength(template);

  const manifest = buildManifest({ vendorRoot: VENDOR, installRelFor, originFor });
  const installRoots = [...new Set(manifest.entries.map((e) => e.installPath.split('/')[0]))].sort();
  const full = { ...manifest, vendorFiles: manifest.entries.length, installRoots };
  writeManifest(MANIFEST_FILE, full);

  printSummary({ files: files.length + 1, bytes, entries: manifest.entries.length }, ctx);
  return 0;
}

try {
  process.exitCode = main(process.argv);
} catch (err) {
  console.error(`vendor failed: ${err.message}`);
  process.exitCode = 1;
}
