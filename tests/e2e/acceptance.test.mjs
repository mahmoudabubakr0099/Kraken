// Independent, black-box acceptance suite for the Kraken installer.
//
// Derived ONLY from the spec (GOAL.md, .opencode/factory/goal.md,
// .opencode/factory/plan.md, .opencode/factory/standards.md) and observable
// CLI behaviour. Nothing here imports product code: every product check
// spawns `node tui/index.mjs` (or install.ps1 / install.sh) as a child
// process. The only local helpers are sha256 tree hashing and file walking.
//
// Every test uses throwaway homes under os.tmpdir(); the only test that reads
// the real config dir is the dry-run purity test (read-only, hash before/after).
//
// Run: node --test tests/e2e/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX = path.join(REPO, 'tui', 'index.mjs');
const NODE = process.execPath;
const SPAWN_TIMEOUT = 180_000;
// npm-installed CLIs are .cmd shims on Windows; CreateProcess cannot run them
// directly, so route exactly those through cmd.exe (same as the product does).
const SHIMS = new Set(['opencode', 'npm', 'npx', 'yarn', 'pnpm']);
const STEP_STATUSES = new Set(['pending', 'running', 'ok', 'skipped', 'failed', 'would-do', 'blocked']);

// ---------------------------------------------------------------------------
// Helpers (test infrastructure only - no product code)
// ---------------------------------------------------------------------------

function makeTmp(prefix = 'kraken-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Spawn a command with stdin closed (stdio 'ignore') unless input is given. */
function run(cmd, args = [], opts = {}) {
  let realCmd = cmd;
  let realArgs = args;
  if (process.platform === 'win32' && SHIMS.has(cmd)) {
    realCmd = process.env.ComSpec || 'cmd.exe';
    realArgs = ['/d', '/s', '/c', [cmd, ...args].join(' ')];
  }
  const env = { ...process.env };
  for (const [k, v] of Object.entries(opts.env || {})) {
    if (v === undefined) delete env[k];
    else env[k] = String(v);
  }
  const hasInput = opts.input !== undefined;
  const started = Date.now();
  const res = spawnSync(realCmd, realArgs, {
    cwd: opts.cwd || REPO,
    env,
    stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    input: hasInput ? opts.input : undefined,
    timeout: opts.timeout ?? SPAWN_TIMEOUT,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    code: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error,
    elapsedMs: Date.now() - started,
  };
}

function combined(res) {
  return `${res.stdout}\n${res.stderr}`;
}

function tail(res, lines = 40) {
  const all = combined(res).replace(/\r/g, '').trimEnd().split('\n');
  return all.slice(-lines).join('\n');
}

function assertExit(res, expected, label) {
  if (res.code !== expected) {
    assert.fail(
      `${label}: expected exit ${expected}, got ${res.code}` +
        (res.signal ? ` (signal ${res.signal})` : '') +
        `\n--- output tail ---\n${tail(res)}`,
    );
  }
}

/** { relPath: sha256 } for every regular file under root. */
function hashTree(root) {
  const files = {};
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) files[r] = sha256(fs.readFileSync(abs));
    }
  };
  walk(root, '');
  return files;
}

function diffTrees(a, b) {
  return {
    added: Object.keys(b).filter((k) => !(k in a)),
    removed: Object.keys(a).filter((k) => !(k in b)),
    changed: Object.keys(a).filter((k) => k in b && a[k] !== b[k]),
  };
}

function assertSameTree(a, b, label) {
  const d = diffTrees(a, b);
  const fmt = (list) => list.slice(0, 25).join(', ') + (list.length > 25 ? `, ... (${list.length} total)` : '');
  assert.ok(
    d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0,
    `${label}: tree differs\n  added:    ${fmt(d.added)}\n  removed:  ${fmt(d.removed)}\n  changed:  ${fmt(d.changed)}`,
  );
}

function expandTilde(p, home) {
  if (typeof p !== 'string') return p;
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

function walkAllFiles(root) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) visit(abs);
      else if (ent.isFile()) out.push(abs);
    }
  };
  visit(root);
  return out;
}

/** Parse the rendered opencode.jsonc (rendering removes comments -> strict JSON). */
function readRenderedConfig(configDir) {
  const file = path.join(configDir, 'opencode.jsonc');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function providerIds(parsed) {
  return Object.keys(parsed.providers || parsed.provider || {});
}

function mcpServerIds(parsed) {
  return Object.keys((parsed.mcp && parsed.mcp.servers) || {});
}

// ---------------------------------------------------------------------------
// AC-001 - entry points: install.ps1 + install.sh, same engine, POSIX sanity,
//          PowerShell dry-run works, install.sh refuses MSYS unless forced.
// ---------------------------------------------------------------------------
test('AC-001 entry points exist, share the same engine and guard MSYS', { timeout: 300_000 }, () => {
  const ps1 = path.join(REPO, 'install.ps1');
  const sh = path.join(REPO, 'install.sh');
  assert.ok(fs.statSync(ps1).isFile(), 'install.ps1 must exist');
  assert.ok(fs.statSync(sh).isFile(), 'install.sh must exist');

  const shText = fs.readFileSync(sh, 'utf8');
  const ps1Text = fs.readFileSync(ps1, 'utf8');

  // POSIX shebang.
  const shebang = shText.split(/\r?\n/)[0];
  assert.match(shebang, /^#!\/(?:usr\/)?bin\/(?:env\s+)?(?:sh|bash|dash)\b/, `install.sh shebang is not POSIX: ${shebang}`);

  // Both entry points hand off to the SAME engine path.
  const engineRefs = (text) => [...text.matchAll(/tui[\\/]index\.mjs/g)].map((m) => m[0].replace(/\\/g, '/'));
  const fromSh = new Set(engineRefs(shText));
  const fromPs1 = new Set(engineRefs(ps1Text));
  assert.deepEqual([...fromSh], ['tui/index.mjs'], 'install.sh must reference tui/index.mjs');
  assert.deepEqual([...fromPs1], ['tui/index.mjs'], 'install.ps1 must reference tui/index.mjs');

  // POSIX syntax check (stdin form keeps the WSL/Windows path boundary out of it).
  const syntax = run('bash', ['-n'], { input: shText, timeout: 60_000 });
  assertExit(syntax, 0, 'bash -n install.sh');

  // PowerShell bootstrap dry-run from a throwaway cwd (so its default report
  // lands in the sandbox, never in the repo).
  const tmp = makeTmp();
  const psDry = run(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '--dry-run'],
    { cwd: tmp, timeout: 240_000 },
  );
  assertExit(psDry, 0, 'powershell install.ps1 --dry-run');

  // install.sh must refuse to pretend Git Bash/MSYS is a POSIX target.
  // On a Linux-kernel bash (WSL here) uname does not say MINGW/MSYS, so the
  // MSYS kernel is simulated with a uname shim on PATH - the same signal the
  // script actually inspects. MSYSTEM is set too, as requested.
  const shimDir = path.join(tmp, 'shims');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'uname'), '#!/bin/sh\necho MINGW64_NT-10.0-19045\n');
  fs.writeFileSync(path.join(shimDir, 'node'), '#!/bin/sh\nif [ "$1" = "-p" ]; then echo 24; else echo FAKE_NODE_STUB; fi\n');
  const msysPrelude = 'chmod +x shims/* 2>/dev/null; PATH="$PWD/shims:$PATH"; export PATH; export MSYSTEM=MINGW64; ';

  const refused = run('bash', ['-c', `${msysPrelude}sh -s -- --help`], { cwd: tmp, input: shText, timeout: 60_000 });
  const refusedOut = combined(refused);
  assert.notEqual(refused.code, 0, `install.sh must refuse MSYS; got exit 0\n${refusedOut}`);
  assert.match(refusedOut, /Git Bash\/MSYS is not a POSIX target/i, `expected the MSYS refusal message\n${refusedOut}`);

  // Positive control: forced run proceeds (fake node proves the shim works).
  const forced = run('bash', ['-c', `${msysPrelude}KRAKEN_ALLOW_GITBASH=1 sh -s -- --help`], {
    cwd: tmp,
    input: shText,
    timeout: 60_000,
  });
  assertExit(forced, 0, 'install.sh forced under simulated MSYS');
  assert.match(combined(forced), /FAKE_NODE_STUB/, 'forced install.sh did not reach node');

  // Informational: MSYSTEM alone on this Linux kernel.
  const msystemOnly = run('bash', ['-c', 'MSYSTEM=MINGW64 sh -s -- --help'], { input: shText, timeout: 60_000 });
  if (msystemOnly.code === 0) {
    console.log('[i] MSYSTEM-only run on a Linux-kernel bash did not refuse (expected: uname says Linux); the uname shim above exercises the real MSYS path.');
  }
});

// ---------------------------------------------------------------------------
// AC-002 control - the decisive attribution evidence: the real config dir
// churns while NO installer runs. state/live/** (live-guard per-session
// telemetry) and state/lane/** (lane-health cross-session event log) are
// written by the live harness of OTHER sessions. This control waits 2 x 8 s
// and hashes in between; any churn must stay inside those telemetry dirs
// (a config edit here would be a real finding, so that part is asserted).
// ---------------------------------------------------------------------------
test('AC-002 control: config dir churns without the installer', { timeout: 120_000 }, async () => {
  const realHome = process.env.KRAKEN_HOME_OVERRIDE || os.homedir();
  const realConfig = process.env.OPENCODE_CONFIG_DIR
    ? path.resolve(process.env.OPENCODE_CONFIG_DIR)
    : path.join(realHome, '.config', 'opencode');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let prev = hashTree(realConfig);
  const windows = [];
  for (let i = 0; i < 2; i += 1) {
    await sleep(8000);
    const next = hashTree(realConfig);
    windows.push(diffTrees(prev, next));
    prev = next;
  }
  const churn = windows.flatMap((d) => [
    ...d.added.map((k) => `+ ${k}`),
    ...d.removed.map((k) => `- ${k}`),
    ...d.changed.map((k) => `~ ${k}`),
  ]);
  if (churn.length > 0) {
    console.log(`[CONTROL PROVEN] no installer ran, yet the config dir churned: ${churn.length} path(s) in 2 x 8 s`);
  } else {
    console.log('[i] CONTROL: no churn observed in this 2 x 8 s window (ambient activity is intermittent)');
  }
  for (const line of churn) console.log(`  ${line}`);
  for (const d of windows) {
    for (const k of [...d.added, ...d.removed, ...d.changed]) {
      assert.match(k, /^state\/(live|lane)\//, `without any installer running, a non-telemetry path changed: ${k}`);
    }
  }
});

// ---------------------------------------------------------------------------
// AC-002 - dry-run purity + report completeness.
//
// Purity is measured on the REAL config dir. Two runtime telemetry dirs are
// written by the live harness of OTHER sessions:
//   state/live/**  - live-guard per-session files (fileFor(sessionID) writes
//                    <sessionID>.json with calls/heavy/tools counters);
//   state/lane/**  - lane-health's cross-session event log (lane-events.jsonl).
// The purity assertion excludes exactly those two prefixes and is otherwise
// exact: full hash sets are compared, every differing path is listed, no
// *.bak-* may appear, installer-managed paths are asserted byte-identical,
// and each excluded change is proven harness-owned from its content (session
// telemetry fields / JSONL session-agent-type events that never mention the
// installer). The separate control test above shows the churn happens with
// no installer running at all.
// ---------------------------------------------------------------------------
test('AC-002 dry-run is pure and writes a fully populated would-do report', { timeout: 240_000 }, () => {
  const realHome = process.env.KRAKEN_HOME_OVERRIDE || os.homedir();
  const realConfig = process.env.OPENCODE_CONFIG_DIR
    ? path.resolve(process.env.OPENCODE_CONFIG_DIR)
    : path.join(realHome, '.config', 'opencode');
  assert.ok(fs.statSync(realConfig).isDirectory(), `real config dir must exist: ${realConfig}`);

  const before = hashTree(realConfig);
  const tmp = makeTmp();
  const reportPath = path.join(tmp, 'r.json');
  const res = run(NODE, [INDEX, '--dry-run', '--report', reportPath], {
    env: { KRAKEN_HOME_OVERRIDE: undefined },
    timeout: 180_000,
  });
  const after = hashTree(realConfig);

  assertExit(res, 0, 'node tui/index.mjs --dry-run --report <tmp>/r.json');
  assert.ok(fs.existsSync(reportPath), `dry-run did not write the report: ${reportPath}`);
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

  // --- 1. list every differing path as evidence ---------------------------
  const d = diffTrees(before, after);
  const allDiff = [
    ...d.added.map((k) => `+ ${k}`),
    ...d.removed.map((k) => `- ${k}`),
    ...d.changed.map((k) => `~ ${k}`),
  ];
  console.log(`[i] full-tree diff after dry-run: ${allDiff.length} path(s)`);
  for (const line of allDiff) console.log(`  ${line}`);

  // --- 2. a dry-run must never create a backup ----------------------------
  const baks = (tree) => Object.keys(tree).filter((k) => /\.bak-/.test(k));
  const newBaks = baks(after).filter((k) => !baks(before).includes(k));
  assert.deepEqual(newBaks, [], 'a dry-run must never create a *.bak-* file');

  // --- 3. exact purity outside the two runtime telemetry dirs ------------
  // state/live/** (live-guard) and state/lane/** (lane-health) are the only
  // exclusions; the control test above proves they churn without the installer.
  const TELEMETRY = ['state/live/', 'state/lane/'];
  const isTelemetry = (k) => TELEMETRY.some((p) => k.startsWith(p));
  const outside = (tree) => Object.fromEntries(Object.entries(tree).filter(([k]) => !isTelemetry(k)));
  const outsideDiff = diffTrees(outside(before), outside(after));
  assert.deepEqual(
    outsideDiff,
    { added: [], removed: [], changed: [] },
    `dry-run changed the real config dir outside ${TELEMETRY.join(' + ')}:\n` +
      `  added:   ${outsideDiff.added.join(', ') || '(none)'}\n` +
      `  removed: ${outsideDiff.removed.join(', ') || '(none)'}\n` +
      `  changed: ${outsideDiff.changed.join(', ') || '(none)'}`,
  );

  // The installer-managed locations must be byte-identical (explicit form of
  // the same predicate, so a regression names the location directly).
  for (const prefix of ['state/install/', 'plugins/', 'agents/', 'skills/', 'mcp/', 'docs/', 'scripts/']) {
    const hit = [...d.added, ...d.removed, ...d.changed].filter((k) => k.startsWith(prefix));
    assert.deepEqual(hit, [], `installer-managed path changed during dry-run: ${prefix} -> ${hit.join(', ')}`);
  }
  assert.deepEqual(
    [...d.added, ...d.removed, ...d.changed].filter((k) => k === 'opencode.jsonc'),
    [],
    'opencode.jsonc changed during dry-run',
  );

  // --- 4. prove every excluded change is harness-owned -------------------
  // (a) state/live/ses_*.json = live-guard session telemetry: filename stem is
  //     the sessionID and the content carries live-guard's counters.
  for (const k of [...d.added, ...d.changed].filter((p) => p.startsWith('state/live/'))) {
    if (!/^state\/live\/ses_[A-Za-z0-9_-]+\.json$/.test(k)) {
      console.log(`[i] ${k}: live-harness telemetry file (not a session json; content not asserted)`);
      continue;
    }
    const telemetry = JSON.parse(fs.readFileSync(path.join(realConfig, k), 'utf8'));
    assert.equal(telemetry.sessionID, path.basename(k, '.json'), `${k}: sessionID must equal the filename stem`);
    for (const field of ['epoch', 'calls', 'heavy', 'tools']) {
      assert.ok(telemetry[field] !== undefined, `${k}: missing live-guard telemetry field '${field}'`);
    }
    console.log(
      `[i] ${k}: live-guard session telemetry (sessionID=${telemetry.sessionID}, calls=${telemetry.calls}, heavy=${telemetry.heavy}) - written on tool calls, not by the installer`,
    );
  }
  // (b) state/lane/lane-events.jsonl = lane-health JSONL: every line is a
  //     session/agent/type event; none may name the installer or its report.
  const laneRel = 'state/lane/lane-events.jsonl';
  if (d.added.includes(laneRel) || d.changed.includes(laneRel)) {
    const lines = fs
      .readFileSync(path.join(realConfig, laneRel), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim());
    assert.ok(lines.length > 0, `${laneRel}: empty`);
    const samples = [];
    lines.forEach((raw, i) => {
      let ev;
      try {
        ev = JSON.parse(raw);
      } catch {
        // Only a partially flushed trailing append is tolerated.
        if (i === lines.length - 1) {
          console.log(`[i] ${laneRel}: last line is a partial append (ignored)`);
          return;
        }
        assert.fail(`${laneRel}: line ${i + 1} is not JSON: ${raw.slice(0, 120)}`);
      }
      for (const field of ['session', 'agent', 'type']) {
        assert.ok(ev[field] !== undefined, `${laneRel}: line ${i + 1} missing '${field}'`);
      }
      assert.ok(!raw.includes('install-report.json'), `${laneRel}: references the installer report`);
      assert.ok(!/kraken-e2e/i.test(raw), `${laneRel}: references the installer sandbox`);
      for (const actor of ['agent', 'session', 'lane', 'provider']) {
        if (typeof ev[actor] === 'string') {
          assert.ok(!/^(preflight|harness|providers)$/i.test(ev[actor]), `${laneRel}: installer step id '${ev[actor]}' used as actor`);
        }
      }
      if (samples.length < 2) samples.push(raw.length > 220 ? `${raw.slice(0, 220)}...` : raw);
    });
    console.log(`[i] ${laneRel}: ${lines.length} JSONL event(s), all with session/agent/type; examples:`);
    for (const s of samples) console.log(`    ${s}`);
  }

  // --- 5. report contents -----------------------------------------------
  assert.equal(report.mode, 'dry-run', 'report.mode');
  assert.ok(Array.isArray(report.steps) && report.steps.length >= 8, `expected >= 8 steps, got ${report.steps?.length}`);
  const ids = new Set();
  for (const step of report.steps) {
    assert.ok(step.id, 'every step needs an id');
    assert.ok(!ids.has(step.id), `duplicate step id: ${step.id}`);
    ids.add(step.id);
    assert.ok(STEP_STATUSES.has(step.status), `step ${step.id} has invalid status '${step.status}'`);
    // GOAL non-negotiable #4: "the report marks each step would-do".
    assert.equal(step.status, 'would-do', `dry-run must mark every step would-do; step '${step.id}' is '${step.status}'`);
  }
});

// ---------------------------------------------------------------------------
// AC-003 - throwaway-HOME install produces the full config tree, and
//          `opencode debug config` parses it.
// ---------------------------------------------------------------------------
test('AC-003 throwaway-home install produces plugins, agents, skills, MCPs and a parseable config', { timeout: 300_000 }, () => {
  const tmp = makeTmp();
  const res = run(NODE, [INDEX, '--home', tmp, '--yes'], { timeout: 180_000 });
  assertExit(res, 0, `node tui/index.mjs --home ${tmp} --yes`);

  const cfgDir = path.join(tmp, '.config', 'opencode');
  const namedPlugins = [
    'factory',
    'memory',
    'router',
    'models',
    'live-guard',
    'deepai',
    'capability-ledger',
    'freellmapi',
    'project-guard',
  ];
  const installedPlugins = namedPlugins.filter((p) => fs.existsSync(path.join(cfgDir, 'plugins', `${p}.js`)));
  assert.ok(installedPlugins.length >= 9, `expected >= 9 named plugins, found ${installedPlugins.length}: ${installedPlugins.join(', ')}`);
  for (const p of namedPlugins) assert.ok(fs.existsSync(path.join(cfgDir, 'plugins', `${p}.js`)), `missing plugin ${p}.js`);

  for (const agent of ['build', 'test', 'verify', 'research', 'criticize']) {
    assert.ok(fs.existsSync(path.join(cfgDir, 'agents', `${agent}.md`)), `missing role agent ${agent}.md`);
  }

  for (const bundle of ['Research', 'Quality', 'Design', 'Browser', 'Infra']) {
    const dir = path.join(cfgDir, 'skills', bundle);
    assert.ok(fs.statSync(dir).isDirectory(), `missing skill bundle dir skills/${bundle}`);
    const skills = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    assert.ok(skills.length > 0, `skill bundle ${bundle} is empty`);
  }

  const parsed = readRenderedConfig(cfgDir);
  const servers = mcpServerIds(parsed);
  for (const server of ['Browse', 'SearXNG', 'Graphify', 'Docker', 'Hermes']) {
    assert.ok(servers.includes(server), `rendered opencode.jsonc is missing MCP server '${server}' (have: ${servers.join(', ')})`);
  }

  // The AC command: opencode itself must accept the produced config.
  const dbg = run('opencode', ['debug', 'config'], {
    env: { OPENCODE_CONFIG_DIR: cfgDir },
    timeout: 180_000,
  });
  assertExit(dbg, 0, `OPENCODE_CONFIG_DIR=${cfgDir} opencode debug config`);
  assert.doesNotThrow(() => JSON.parse(dbg.stdout), `opencode debug config did not emit parseable JSON:\n${tail(dbg)}`);
});

// ---------------------------------------------------------------------------
// AC-004 - manifest completeness + verify mode + drift detection.
// ---------------------------------------------------------------------------
test('AC-004 manifest covers every vendored file and verify detects a flipped byte', { timeout: 240_000 }, () => {
  const manifestFile = path.join(REPO, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.ok(Array.isArray(manifest.entries), 'manifest.entries must be an array');
  assert.ok(manifest.entries.length >= 90, `expected >= 90 entries, got ${manifest.entries.length}`);

  for (const entry of manifest.entries) {
    for (const field of ['path', 'origin', 'sha256', 'size']) {
      assert.ok(entry[field] !== undefined && entry[field] !== null, `${entry.path || '?'}: missing ${field}`);
    }
    const file = path.join(REPO, 'vendor', entry.path);
    assert.ok(fs.existsSync(file), `vendored file missing: ${entry.path}`);
    const buf = fs.readFileSync(file);
    assert.equal(buf.length, entry.size, `${entry.path}: size`);
    assert.equal(sha256(buf), entry.sha256, `${entry.path}: sha256`);
  }

  const ok = run(NODE, [INDEX, '--verify-manifest']);
  assertExit(ok, 0, 'node tui/index.mjs --verify-manifest');

  const victimRel = manifest.entries[0].path;
  const victim = path.join(REPO, 'vendor', victimRel);
  const original = fs.readFileSync(victim);
  const copy = path.join(makeTmp(), 'victim.orig');
  fs.writeFileSync(copy, original);
  try {
    const tampered = Buffer.from(original);
    tampered[0] = tampered[0] ^ 0xff;
    fs.writeFileSync(victim, tampered);
    const bad = run(NODE, [INDEX, '--verify-manifest']);
    assert.notEqual(bad.code, 0, `--verify-manifest must fail on drift\n${tail(bad)}`);
    const normalized = victimRel.replace(/\//g, '[\\\\/]');
    assert.match(combined(bad), new RegExp(normalized), `drift output must name ${victimRel}\n${tail(bad)}`);
  } finally {
    fs.copyFileSync(copy, victim);
  }
  const restored = run(NODE, [INDEX, '--verify-manifest']);
  assertExit(restored, 0, 'node tui/index.mjs --verify-manifest after restore');
});

// ---------------------------------------------------------------------------
// AC-005 - no secret literal anywhere in the repo/reports, but the rendered
//          throwaway config DOES carry the literal key (V2 cannot template).
// ---------------------------------------------------------------------------
const SECRET_PATTERNS = [
  { name: 'sk-or-v1', re: /\bsk-or-v1-[A-Za-z0-9_-]{24,}/g },
  { name: 'sk-', re: /\bsk-[A-Za-z0-9_-]{24,}/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'freellmapi', re: /\bfreellmapi-[A-Za-z0-9_-]{24,}/g },
];
const UUID_KEY_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const KEY_CONTEXT_RE = /(api[-_]?key|apikey|token|secret|password)/i;

/** Scan text with this suite's own patterns; returns safe hit descriptors. */
function scanText(text) {
  const hits = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) hits.push({ pattern: name, line: i + 1, length: m[0].length });
    }
    if (KEY_CONTEXT_RE.test(line)) {
      UUID_KEY_RE.lastIndex = 0;
      for (const m of line.matchAll(UUID_KEY_RE)) hits.push({ pattern: 'uuid-key', line: i + 1, length: m[0].length });
    }
  });
  return hits;
}

test('AC-005 no secret literals in repo/reports while the rendered config keeps the key literal', { timeout: 300_000 }, () => {
  // 1) Whole-repo scan with this suite's OWN patterns (>= 24 chars after known
  //    prefixes). The suite's own pattern definitions cannot match because
  //    their regex syntax is shorter than the 24-char minimum - no path
  //    allowlist is used.
  const repoHits = [];
  for (const file of walkAllFiles(REPO)) {
    const text = fs.readFileSync(file).toString('utf8');
    for (const hit of scanText(text)) repoHits.push({ file: path.relative(REPO, file), ...hit });
  }
  assert.deepEqual(
    repoHits.map((h) => `${h.file}:${h.line} ${h.pattern} (len ${h.length})`),
    [],
    'secret-literal hits in the repo',
  );

  // 2) Real install with one synthetic, provider-shaped key: the rendered
  //    config must contain it literally (OpenCode V2 has no env templating),
  //    while the report must not.
  const deepaiKey = crypto.randomUUID();
  const tmp = makeTmp();
  const res = run(NODE, [INDEX, '--home', tmp, '--yes'], {
    env: { KRAKEN_DEEPAI_KEY: deepaiKey },
    timeout: 180_000,
  });
  console.log(`[i] keyed install exit=${res.code} (${res.elapsedMs}ms) - provider probe may legitimately fail offline`);

  const cfgDir = path.join(tmp, '.config', 'opencode');
  const renderedPath = path.join(cfgDir, 'opencode.jsonc');
  assert.ok(fs.existsSync(renderedPath), 'rendered opencode.jsonc missing');
  const rendered = fs.readFileSync(renderedPath, 'utf8');
  assert.ok(rendered.includes(deepaiKey), 'rendered opencode.jsonc must contain the provided key literally');

  const reportPath = path.join(cfgDir, 'state', 'install', 'install-report.json');
  assert.ok(fs.existsSync(reportPath), 'install report missing');
  const reportText = fs.readFileSync(reportPath, 'utf8');
  assert.ok(!reportText.includes(deepaiKey), 'install-report.json must not contain the key literal (expected [REDACTED] or absent)');
  const report = JSON.parse(reportText);
  assert.equal(report.secretScan?.hits, 0, 'the product\'s own report secret scan must report 0 hits');
  assert.deepEqual(scanText(reportText), [], 'report matches this suite\'s secret patterns');
});

// ---------------------------------------------------------------------------
// AC-006 - non-interactive --yes install with all five env keys: no prompts,
//          all provider ids rendered, restricted secrets store, and a live
//          chat/completions check per configured provider (401-class with
//          synthetic keys; the real FreeLLMAPI key must pass a one-token call).
// ---------------------------------------------------------------------------
test('AC-006 non-interactive install with five env keys renders all providers and stores secrets restricted', { timeout: 420_000 }, () => {
  const keys = {
    tokenrouter: `sk-tr-${crypto.randomBytes(20).toString('hex')}`,
    openrouter: `sk-or-v1-${crypto.randomBytes(20).toString('hex')}`,
    'deepai-free': crypto.randomUUID(),
    freepi: crypto.randomBytes(20).toString('hex'),
    freellmapi: `freellmapi-${crypto.randomBytes(16).toString('hex')}`,
  };
  const tmp = makeTmp();
  const res = run(NODE, [INDEX, '--home', tmp, '--yes'], {
    env: {
      KRAKEN_TOKENROUTER_KEY: keys.tokenrouter,
      KRAKEN_OPENROUTER_KEY: keys.openrouter,
      KRAKEN_DEEPAI_KEY: keys['deepai-free'],
      KRAKEN_FREEPI_TOKEN: keys.freepi,
      KRAKEN_FREELMAPI_KEY: keys.freellmapi,
    },
    timeout: 180_000,
  });

  // Collect every defect instead of stopping at the first one.
  const problems = [];
  if (res.code !== 0) {
    const verdictLine = (res.stdout.match(/VERDICT:.*/g) || []).slice(-1)[0] || tail(res, 6);
    problems.push(`install exit code ${res.code}, expected 0 (${verdictLine.trim()})`);
  }

  const stdout = res.stdout;
  if (/\[Y\/n\]/.test(stdout)) problems.push('stdout contains an interactive [Y/n] prompt');
  if (/\(y\/n\)/i.test(stdout)) problems.push('stdout contains an interactive (y/n) prompt');
  if (/Enter key \(input hidden\)/.test(stdout)) problems.push('stdout contains the masked-key menu');
  if (/\bkey:\s*$/m.test(stdout)) problems.push('stdout contains a masked key prompt');

  const cfgDir = path.join(tmp, '.config', 'opencode');
  const renderedPath = path.join(cfgDir, 'opencode.jsonc');
  let parsed = null;
  if (!fs.existsSync(renderedPath)) {
    problems.push(`rendered config missing: ${renderedPath}`);
  } else {
    parsed = readRenderedConfig(cfgDir);
    const ids = providerIds(parsed);
    for (const id of ['tokenrouter', 'openrouter', 'deepai-free', 'freepi', 'freellmapi']) {
      if (!ids.includes(id)) problems.push(`rendered config is missing provider '${id}' (have: ${ids.join(', ')})`);
    }
  }

  // --- provider liveness: a chat/completions check per configured provider,
  //     which must be a 401-class failure for synthetic keys (not just /models).
  const reportPath = path.join(cfgDir, 'state', 'install', 'install-report.json');
  if (!fs.existsSync(reportPath)) {
    problems.push(`install report missing: ${reportPath}`);
  } else {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const providersStep = (report.steps || []).find((s) => s.id === 'providers');
    const checks = (providersStep && providersStep.checks) || [];
    const isChat = (c) => /chat[\/.]completions/i.test(`${c.name || ''} ${c.command || ''}`);
    const chatChecks = checks.filter(isChat);
    console.log(
      `[i] providers checks: ${checks.map((c) => `${c.name}=>${c.status}${c.reason ? ` (${c.reason})` : ''}`).join(' | ') || '(none)'}`,
    );
    const configured = parsed ? providerIds(parsed) : [];
    for (const id of configured) {
      const block = ((parsed && (parsed.providers || parsed.provider)) || {})[id] || {};
      const baseURL = String((block.settings && block.settings.baseURL) || '');
      let host = '';
      try {
        host = baseURL ? new URL(baseURL).host : '';
      } catch {
        host = '';
      }
      const related = chatChecks.filter((c) => {
        const text = `${c.name || ''} ${c.command || ''}`.toLowerCase();
        return text.includes(id.toLowerCase()) || (host && text.includes(host.toLowerCase()));
      });
      if (related.length === 0) {
        problems.push(
          `no chat/completions liveness check recorded for configured provider '${id}' (providers checks: ${checks.map((c) => c.name).join(' | ') || '(none)'})`,
        );
      }
    }
    for (const c of chatChecks) {
      if (c.status !== 'fail') {
        problems.push(`chat/completions check '${c.name}' is '${c.status}' with a synthetic key, expected a 401-class failure`);
      } else if (
        !(c.exitCode === 401 || /401|403|unauthorized|invalid.*(api )?key|authentication/i.test(`${c.reason || ''} ${c.outputHead || ''}`))
      ) {
        problems.push(`chat/completions check '${c.name}' did not report a 401-class failure: exit=${c.exitCode} reason=${c.reason}`);
      }
    }
  }

  const storePath = path.join(cfgDir, 'state', 'secrets', 'providers.json');
  if (!fs.existsSync(storePath)) {
    problems.push(`secrets store missing: ${storePath}`);
  } else {
    const storeText = fs.readFileSync(storePath, 'utf8');
    for (const [name, value] of Object.entries(keys)) {
      if (!storeText.includes(value)) problems.push(`secrets store does not persist the ${name} key`);
    }
    if (process.platform === 'win32') {
      console.log('[SKIP] mode 600 check on Windows (POSIX mode bits are not meaningful); inspecting the ACL instead');
      const acl = spawnSync('icacls', [storePath], { encoding: 'utf8', windowsHide: true });
      if (acl.error || acl.status !== 0) {
        console.log('[SKIP] icacls could not inspect the secrets store ACL');
      } else {
        const aclText = `${acl.stdout}${acl.stderr}`;
        if (/\(I\)/.test(aclText)) problems.push(`secrets store ACL still has inherited entries:\n${aclText}`);
        if (/BUILTIN\\Users|Everyone|Authenticated Users/i.test(aclText)) problems.push(`secrets store ACL is not user-only:\n${aclText}`);
      }
    } else {
      const mode = fs.statSync(storePath).mode & 0o777;
      if (mode !== 0o600) problems.push(`secrets store mode must be 600, got ${mode.toString(8)}`);
    }
  }

  // --- real-key liveness: the machine's FreeLLMAPI key must make the
  //     one-token call through the local gateway (127.0.0.1:31416) pass.
  //     The key is read from the machine secrets store at runtime and is
  //     NEVER printed. Only FreeLLMAPI is exercised: it is the only provider
  //     asserted on here and the call is local/zero-cost.
  const realHome = process.env.KRAKEN_HOME_OVERRIDE || os.homedir();
  const realConfig = process.env.OPENCODE_CONFIG_DIR
    ? path.resolve(process.env.OPENCODE_CONFIG_DIR)
    : path.join(realHome, '.config', 'opencode');
  const realStore = path.join(realConfig, 'state', 'secrets', 'providers.json');
  let realKey = null;
  if (fs.existsSync(realStore)) {
    try {
      const store = JSON.parse(fs.readFileSync(realStore, 'utf8'));
      const entry = (store.providers || {}).freellmapi;
      realKey = (entry && (entry.token || entry.key)) || null;
    } catch {
      realKey = null;
    }
  }
  if (!realKey) {
    console.log(`[SKIP] no FreeLLMAPI key in the machine secrets store (${realStore}) - cannot prove the one-token live call`);
  } else {
    const tmp2 = makeTmp();
    const res2 = run(NODE, [INDEX, '--home', tmp2, '--yes'], {
      // Accept both spellings while the build decides on the canonical name.
      env: { KRAKEN_FREELMAPI_KEY: realKey, KRAKEN_FREELLMAPI_KEY: realKey },
      timeout: 180_000,
    });
    const report2Path = path.join(tmp2, '.config', 'opencode', 'state', 'install', 'install-report.json');
    if (!fs.existsSync(report2Path)) {
      problems.push(`real-key install wrote no report (exit ${res2.code})`);
    } else {
      const report2 = JSON.parse(fs.readFileSync(report2Path, 'utf8'));
      const step2 = (report2.steps || []).find((s) => s.id === 'providers');
      const checks2 = (step2 && step2.checks) || [];
      const check = checks2.find(
        (c) => /chat[\/.]completions/i.test(`${c.name || ''} ${c.command || ''}`) && /freellmapi|31416/i.test(`${c.name || ''} ${c.command || ''}`),
      );
      if (!check) {
        problems.push(`real-key install recorded no FreeLLMAPI chat/completions check (checks: ${checks2.map((c) => c.name).join(' | ') || '(none)'})`);
      } else if (check.status === 'pass') {
        console.log('[ok] FreeLLMAPI one-token live call PASSED with the machine key');
      } else if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network error|socket hang up|timed? ?out/i.test(`${check.reason || ''} ${check.outputHead || ''}`)) {
        console.log(`[SKIP] FreeLLMAPI gateway unreachable (127.0.0.1:31416): ${check.reason || check.outputHead}`);
      } else {
        problems.push(`FreeLLMAPI one-token live call failed with the machine key: status=${check.status} reason=${check.reason}`);
      }
    }
  }

  assert.deepEqual(problems, [], `AC-006 defects:\n${problems.map((p) => ` - ${p}`).join('\n')}`);
});

// ---------------------------------------------------------------------------
// AC-007 - rollback restores every seeded file byte-for-byte and removes the
//          files the installer created.
// ---------------------------------------------------------------------------
test('AC-007 rollback restores the seeded tree by sha256 and deletes created files', { timeout: 360_000 }, () => {
  const tmp = makeTmp();
  const cfgDir = path.join(tmp, '.config', 'opencode');
  fs.mkdirSync(path.join(cfgDir, 'plugins'), { recursive: true });
  const marker = 'KRAKEN-E2E-SEEDED-MARKER';
  fs.writeFileSync(
    path.join(cfgDir, 'opencode.jsonc'),
    `// ${marker}\n{\n  "$schema": "https://opencode.ai/config.json",\n  "seededMarker": "${marker}"\n}\n`,
  );
  const pluginSrc = path.join(REPO, 'vendor', 'harness', 'plugins', 'factory.js');
  fs.writeFileSync(path.join(cfgDir, 'plugins', 'factory.js'), fs.readFileSync(pluginSrc, 'utf8') + `\n// ${marker}-modified\n`);
  fs.writeFileSync(path.join(cfgDir, 'keep-me.txt'), `${marker} unrelated file\n`);

  const seeded = hashTree(cfgDir);
  const install = run(NODE, [INDEX, '--home', tmp, '--yes'], { timeout: 180_000 });
  console.log(`[i] seeded install exit=${install.code} (${install.elapsedMs}ms)`);

  const reportPath = path.join(cfgDir, 'state', 'install', 'install-report.json');
  assert.ok(fs.existsSync(reportPath), 'install report missing - rollback has nothing to read');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

  const rollback = run(NODE, [INDEX, '--rollback', '--home', tmp, '--report', reportPath], { timeout: 120_000 });
  assertExit(rollback, 0, `node tui/index.mjs --rollback --home ${tmp} --report <install report>`);
  assert.match(combined(rollback), /restored \d+ file\(s\)/, 'rollback must state what it restored');

  const after = hashTree(cfgDir);
  for (const [rel, hash] of Object.entries(seeded)) {
    assert.ok(rel in after, `seeded file disappeared after rollback: ${rel}`);
    assert.equal(after[rel], hash, `seeded file not byte-identical after rollback: ${rel}`);
  }

  const created = [];
  for (const step of report.steps) {
    for (const action of step.actions || []) {
      if (action.type === 'write' && action.status === 'ok' && !action.backupPath && action.path) created.push(action.path);
    }
  }
  assert.ok(created.length > 0, 'expected the install report to record installer-created files');
  for (const p of created) {
    const abs = expandTilde(p, tmp);
    assert.ok(!fs.existsSync(abs), `installer-created file still present after rollback: ${p}`);
  }
});

// ---------------------------------------------------------------------------
// AC-008 - README documents install (both OSes), verify, rollback and >= 5
//          failure modes; command blocks name real commands (3 spot checks).
// ---------------------------------------------------------------------------
test('AC-008 README covers install/verify/rollback/failure modes and its commands exist', { timeout: 180_000 }, () => {
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');

  assert.ok(/install\.ps1/.test(readme), 'README must show the Windows install command');
  assert.ok(/install\.sh/.test(readme), 'README must show the POSIX install command');
  assert.match(readme, /##\s*Verify it yourself/i, 'README must have a verify section');
  assert.match(readme, /##\s*Rollback/i, 'README must have a rollback section');

  const rows = readme
    .split(/\r?\n/)
    .filter((line) => /^\|\s*[^|]+\|/.test(line))
    .filter((line) => !/^\|\s*:?-{3,}/.test(line) && !/^\|\s*Failure\s*\|/i.test(line));
  assert.ok(rows.length >= 5, `README must document >= 5 failure modes, found ${rows.length}`);
  console.log(`[i] README failure modes: ${rows.length}`);

  // Every fenced block that claims a command must start with a real command name.
  const known = new Set(['node', 'powershell', 'sh', 'bash', 'opencode', 'npm', 'npx', 'winget', 'curl']);
  const blocks = [...readme.matchAll(/```[a-zA-Z]*\r?\n([\s\S]*?)```/g)].map((m) => m[1].trim()).filter(Boolean);
  assert.ok(blocks.length > 0, 'expected command blocks in README');
  for (const block of blocks) {
    for (const line of block.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const first = t.split(/\s+/)[0];
      assert.ok(known.has(first), `README code block line does not start with a known command: ${t}`);
    }
  }

  // Spot-check three documented commands by asking them for help.
  const engineHelp = run(NODE, [INDEX, '--help'], { timeout: 60_000 });
  assertExit(engineHelp, 0, 'node tui/index.mjs --help');
  for (const flag of ['--dry-run', '--verify-manifest', '--rollback']) {
    assert.ok(engineHelp.stdout.includes(flag), `engine --help does not mention ${flag}`);
  }
  const psHelp = run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), '-Help'], {
    timeout: 60_000,
  });
  assertExit(psHelp, 0, 'install.ps1 -Help');
  assert.match(combined(psHelp), /Usage:/, 'install.ps1 -Help must print usage');
  const ocHelp = run('opencode', ['--help'], { timeout: 60_000 });
  assertExit(ocHelp, 0, 'opencode --help');
});

// ---------------------------------------------------------------------------
// Idempotency - install twice: second run changes nothing and says so.
// ---------------------------------------------------------------------------
test('idempotency: second install changes nothing and reports 0 writes', { timeout: 480_000 }, () => {
  const tmp = makeTmp();
  const first = run(NODE, [INDEX, '--home', tmp, '--yes'], { timeout: 180_000 });
  assertExit(first, 0, 'first install');
  const cfgDir = path.join(tmp, '.config', 'opencode');
  const EXCLUDE = 'state/install/install-report.json';
  const tree1 = hashTree(cfgDir);
  delete tree1[EXCLUDE];

  const second = run(NODE, [INDEX, '--home', tmp, '--yes'], { timeout: 180_000 });
  assertExit(second, 0, 'second install');
  const tree2 = hashTree(cfgDir);
  delete tree2[EXCLUDE];
  assertSameTree(tree1, tree2, 'second install must not change the config tree');

  const report = JSON.parse(fs.readFileSync(path.join(cfgDir, EXCLUDE), 'utf8'));
  assert.equal(report.summary?.wrote, 0, `second install must write 0 files, report says ${report.summary?.wrote}`);
  const changed = report.steps.flatMap((s) => (s.actions || []).filter((a) => a.type === 'write' && a.status === 'ok'));
  assert.deepEqual(changed.map((a) => a.path), [], 'second install must have no successful write actions');
});

// ---------------------------------------------------------------------------
// Rollback safety - a report for a different config dir must be refused.
// ---------------------------------------------------------------------------
test('rollback refuses a report whose config-dir fingerprint does not match', { timeout: 120_000 }, () => {
  const tmp = makeTmp();
  const cfgDir = path.join(tmp, '.config', 'opencode');
  fs.mkdirSync(cfgDir, { recursive: true });
  const victim = path.join(cfgDir, 'plugins', 'must-not-be-deleted.js');
  fs.mkdirSync(path.dirname(victim), { recursive: true });
  fs.writeFileSync(victim, '// untouched\n');

  const foreign = path.join(tmp, 'somewhere-else');
  const foreignHash = crypto
    .createHash('sha256')
    .update(foreign.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
    .digest('hex');
  const reportPath = path.join(tmp, 'foreign-report.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schema: 1,
        mode: 'install',
        targetHome: '~',
        targetConfigDir: '~/.config/opencode',
        targetConfigHash: foreignHash,
        steps: [
          {
            id: 'harness',
            actions: [{ type: 'write', path: victim.replace(/\\/g, '/'), status: 'ok', backupPath: null }],
          },
        ],
      },
      null,
      2,
    ),
  );

  const res = run(NODE, [INDEX, '--rollback', '--home', tmp, '--report', reportPath], { timeout: 60_000 });
  assert.notEqual(res.code, 0, `rollback must refuse a mismatched report\n${tail(res)}`);
  assert.match(combined(res), /mismatch/i, `rollback refusal must explain the mismatch\n${tail(res)}`);
  assert.ok(fs.existsSync(victim), 'rollback must not delete anything when it refuses');
});
