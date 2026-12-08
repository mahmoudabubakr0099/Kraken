#!/usr/bin/env node
// Kraken installer orchestrator: argument/env parsing, mode dispatch,
// step execution, report writing, rollback and manifest verification.
//
// Modes: install (default) | --dry-run | --verify-manifest | --rollback |
//        --doctor | --print-plan   plus --version / --help.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { repoRoot, home as resolveHome, hermesDir, normalizeTildes, expandTilde } from './core/paths.mjs';
import { loadIndex, findSkill, describe, sourceDir, cloneCommand, defaultTargetDir, scratchDir } from './core/skills.mjs';
import { loadStore } from './core/secrets.mjs';
import { createReport, addStep, finalizeReport, writeReport, pathFingerprint } from './core/report.mjs';
import { readManifest, verifyManifest } from './core/manifest.mjs';
import { planRollback, applyRollback } from './core/rollback.mjs';
import {
  PromptSession,
  Spinner,
  colorEnabled,
  renderStepList,
  renderSummary,
  verdict,
  stepLine,
  ttyKeySource,
} from './ui.mjs';
import { runCmd } from './steps/_common.mjs';
import * as stepPreflight from './steps/1-preflight.mjs';
import * as stepOpencode from './steps/2-opencode.mjs';
import * as stepHermes from './steps/3-hermes.mjs';
import * as stepHarness from './steps/4-harness.mjs';
import * as stepConfig from './steps/5-config.mjs';
import * as stepProviders from './steps/6-providers.mjs';
import * as stepBridge from './steps/7-bridge.mjs';
import * as stepVerify from './steps/8-verify.mjs';

export const STEPS = [
  stepPreflight,
  stepOpencode,
  stepHermes,
  stepHarness,
  stepConfig,
  stepProviders,
  stepBridge,
  stepVerify,
];

const DEFAULT_CHANNEL_ID = '-1005612806855';

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

class InterruptError extends Error {
  constructor() {
    super('interrupted');
    this.name = 'InterruptError';
  }
}

export function usage() {
  return [
    'Kraken installer',
    '',
    'Usage: node tui/index.mjs [mode] [options]',
    '',
    'Modes:',
    '  (none)             interactive install (the default)',
    '  --dry-run          detect + print every intended write; touches nothing',
    '  --verify-manifest  re-hash vendored files against manifest.json',
    '  --rollback         restore the tree recorded by the last install report',
    '  --doctor           print environment diagnostics; writes nothing',
    '  --print-plan       print the numbered step plan without executing it',
    '  --skill-list [q]   list catalogued skills (272, not vendored), optional filter',
    '  --skill-install <id>  enable one catalogued skill into skills/Claude/<id>',
    '',
    'Options:',
    '  --yes              non-interactive: never prompt',
    '  --home <dir>       sandbox HOME (config dir becomes <dir>/.config/opencode)',
    '  --config-dir <dir> explicit target config dir (overrides --home)',
    '  --report <path>    report path (dry-run default: ./install-report.json)',
    '  --force            with --rollback: restore even if the report targets another config dir',
    '  --bridge-webhook <route>  Hermes webhook route (default: template value)',
    '  --no-color         disable ANSI colors',
    '  --force-posix      allow running from Git Bash/MSYS',
    '  --version          print the installer version',
    '  --help             print this help',
    '',
    'Environment: OPENCODE_CONFIG_DIR, KRAKEN_HOME_OVERRIDE, KRAKEN_<PROVIDER>_KEY,',
    '  KRAKEN_NONINTERACTIVE=1, NO_COLOR=1, KRAKEN_ALLOW_NETWORK_INSTALL=1',
  ].join('\n');
}

function version() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot(), 'package.json'), 'utf8'));
    return `${pkg.name || 'kraken-installer'} ${pkg.version || '0.0.0'}`;
  } catch {
    return 'kraken-installer 0.0.0';
  }
}

/** Parse argv into flags. Throws UsageError on unknown/malformed flags. */
export function parseArgs(argv = []) {
  const flags = {
    dryRun: false,
    yes: false,
    home: null,
    configDir: null,
    report: null,
    verifyManifest: false,
    rollback: false,
    force: false,
    doctor: false,
    noColor: false,
    forcePosix: false,
    printPlan: false,
    version: false,
    help: false,
    bridgeWebhook: null,
  };
  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? null : arg.slice(eq + 1);
    const value = () => {
      if (inlineValue !== null) {
        if (inlineValue === '') throw new UsageError(`${name} requires a value`);
        return inlineValue;
      }
      i += 1;
      if (i >= args.length || args[i].startsWith('--')) throw new UsageError(`${name} requires a value`);
      return args[i];
    };
    switch (name) {
      case '--dry-run': flags.dryRun = true; break;
      case '--yes': case '-y': flags.yes = true; break;
      case '--home': flags.home = value(); break;
      case '--config-dir': flags.configDir = value(); break;
      case '--report': flags.report = value(); break;
      case '--verify-manifest': flags.verifyManifest = true; break;
      case '--rollback': flags.rollback = true; break;
      case '--skill-install': flags.skillInstall = value(); break;
      case '--skill-list':
        // optional filter: --skill-list seo  /  --skill-list=seo  /  bare flag
        flags.skillList = inlineValue !== null
          ? inlineValue
          : (i + 1 < args.length && !args[i + 1].startsWith('-') ? args[(i += 1)] : true);
        break;
      case '--force': flags.force = true; break;
      case '--doctor': flags.doctor = true; break;
      case '--no-color': flags.noColor = true; break;
      case '--force-posix': flags.forcePosix = true; break;
      case '--print-plan': flags.printPlan = true; break;
      case '--open-keys': flags.openKeys = true; break;
      case '--bridge-webhook': flags.bridgeWebhook = value(); break;
      case '--version': case '-v': flags.version = true; break;
      case '--help': case '-h': flags.help = true; break;
      default:
        throw new UsageError(`unknown flag: ${arg}`);
    }
  }
  return flags;
}

/** Resolve the single mode selected by the flags. */
export function modeOf(flags) {
  const modes = [];
  if (flags.dryRun) modes.push('dry-run');
  if (flags.verifyManifest) modes.push('verify');
  if (flags.rollback) modes.push('rollback');
  if (flags.doctor) modes.push('doctor');
  if (flags.printPlan) modes.push('print-plan');
  if (flags.skillInstall) modes.push('skill-install');
  if (flags.skillList) modes.push('skill-list');
  if (modes.length > 1) throw new UsageError(`choose one mode: ${modes.join(', ')}`);
  return modes[0] || 'install';
}

/** Resolve effective home + config dir. --home sandboxes both. */
export function resolvePaths(flags, env = process.env, cwd = process.cwd(), platform = process.platform) {
  const homeDir = path.resolve(flags.home || env.KRAKEN_HOME_OVERRIDE || resolveHome(env, platform));
  let configDir;
  if (flags.configDir) configDir = path.resolve(flags.configDir);
  else if (flags.home) configDir = path.join(homeDir, '.config', 'opencode');
  else if (env.OPENCODE_CONFIG_DIR) configDir = path.resolve(env.OPENCODE_CONFIG_DIR);
  else configDir = path.join(homeDir, '.config', 'opencode');
  return { home: homeDir, configDir, cwd };
}

/** Default report path per the CLI contract. */
export function defaultReportPath(mode, configDir, cwd = process.cwd()) {
  if (mode === 'dry-run') return path.join(cwd, 'install-report.json');
  return path.join(configDir, 'state', 'install', 'install-report.json');
}

function makePrompt(interactive, color, keySource, onInterrupt) {
  if (!interactive) return { prompt: null, keySource: null };
  const source = keySource || ttyKeySource(process.stdin, { onInterrupt });
  return {
    prompt: new PromptSession({ keys: source, output: process.stdout, color }),
    keySource: source,
  };
}

function makeContext(opts) {
  const { flags, mode, env, platform, cwd, color, interactive, prompt, keySource } = opts;
  const { home, configDir } = resolvePaths(flags, env, cwd, platform);
  const hermesHome = flags.home
    ? platform === 'win32'
      ? path.join(home, 'AppData', 'Local', 'hermes')
      : path.join(home, '.hermes')
    : hermesDir(env, platform);
  return {
    mode,
    flags,
    env,
    platform,
    cwd,
    repoRoot: repoRoot(),
    home,
    configDir,
    hermesDir: hermesHome,
    reportPath: flags.report
      ? path.resolve(cwd, flags.report)
      : defaultReportPath(mode, configDir, cwd),
    interactive,
    prompt,
    keySource,
    color,
    dryRun: mode === 'dry-run',
    secrets: loadStore(configDir),
    secretValues: new Map(),
    detect: {},
    channelId: env.KRAKEN_CHANNEL_ID || DEFAULT_CHANNEL_ID,
    webhookRoute: flags.bridgeWebhook || null,
    report: null,
    step: null,
    interrupted: false,
    restrictOpts: {},
    startedAt: Date.now(),
  };
}

function print(ctx, line = '') {
  process.stdout.write(`${line}\n`);
}

function marker(status) {
  const map = {
    pending: '[ ]',
    running: '[>>]',
    ok: '[ok]',
    skipped: '[--]',
    failed: '[!!]',
    'would-do': '[..]',
    blocked: '[!!]',
  };
  return map[status] || '[ ]';
}

/**
 * GOAL non-negotiable #4: in dry-run the report marks EVERY step 'would-do'
 * (a step that would genuinely do nothing still gets would-do plus a reason).
 * 'skipped' is only meaningful outside dry-run. The detection outcome stays
 * visible in the step's checks and reason.
 */
export function dryRunStatus(_status) {
  return 'would-do';
}

/** Compact detection summary from a step's recorded checks (dry-run reason). */
function detectedSummary(stepReport) {
  const parts = [];
  for (const check of stepReport.checks || []) {
    if (!check.outputHead) continue;
    const value = String(check.outputHead).replace(/\r/g, '').split('\n')[0].trim();
    if (!value) continue;
    parts.push(`${check.name}: ${value.slice(0, 60)}`);
    if (parts.length >= 3) break;
  }
  return parts.join(', ');
}

async function runSteps(ctx) {
  const spinnerEnabled = Boolean(process.stdout.isTTY) && ctx.mode === 'install' && !ctx.interactive;
  const spinner = new Spinner({ enabled: spinnerEnabled });
  for (const step of STEPS) {
    if (ctx.interrupted) throw new InterruptError();
    const stepReport = addStep(ctx.report, {
      id: step.id,
      title: step.title,
      explain: step.explain,
      status: 'running',
      readOnly: step.readOnly,
    });
    ctx.step = stepReport;
    if (spinnerEnabled) spinner.start(`${step.num}. ${step.title}`);
    let result;
    try {
      result = ctx.dryRun ? await step.plan(ctx) : await step.apply(ctx);
    } catch (err) {
      result = {
        status: 'failed',
        reason: err && err.message ? err.message : String(err),
        // An exception is a real failure (render/parse/copy errors are fatal);
        // a step can opt out with `fatalOnError = false`.
        fatal: step.fatalOnError !== false,
      };
    } finally {
      if (spinnerEnabled) spinner.stop('');
    }
    const rawStatus = result && result.status ? result.status : 'ok';
    stepReport.status = ctx.dryRun ? dryRunStatus(rawStatus) : rawStatus;
    if (result && result.reason) stepReport.reason = result.reason;
    stepReport.fatal = Boolean(result && result.fatal);
    stepReport.readOnly =
      result && result.readOnly !== undefined ? Boolean(result.readOnly) : Boolean(step.readOnly);
    if (ctx.dryRun) {
      const detail = stepReport.reason || detectedSummary(stepReport) || 'nothing to write';
      stepReport.reason =
        stepReport.readOnly && !/^read-only:/.test(detail) ? `read-only: ${detail}` : detail;
    }
    print(ctx, stepLine(stepReport, { color: ctx.color }));
  }
  return ctx.report;
}

/**
 * Exit code contract: 1 only for a fatal failed step or any blocked step.
 * Non-fatal failures (provider probes, verify checks, bridge skips, ...) are
 * warnings and keep the exit code at 0.
 */
export function exitCodeFor(report) {
  const steps = (report && report.steps) || [];
  if (steps.some((s) => s.status === 'blocked')) return 1;
  if (steps.some((s) => s.status === 'failed' && s.fatal)) return 1;
  return 0;
}

async function runInstall(ctx) {
  print(ctx, `Kraken installer - ${ctx.mode === 'dry-run' ? 'DRY RUN (nothing is written)' : 'install'}`);
  // Tilde is only meaningful against the real user home. Inside a --home
  // sandbox, printing "~" hid where the files actually went (WSL test showed
  // "home: ~" while writing to /tmp/kh), so show the absolute path instead.
  const tildeBase = ctx.flags.home ? null : resolveHome(ctx.env, ctx.platform);
  const showPath = (p) => (tildeBase ? normalizeTildes(p, tildeBase) : p);
  print(ctx, `  home:       ${showPath(ctx.home)}`);
  print(ctx, `  config dir: ${showPath(ctx.configDir)}`);
  print(ctx, `  report:     ${showPath(ctx.reportPath)}`);
  print(ctx, '');
  print(ctx, 'Steps:');
  print(ctx, renderStepList(STEPS.map((s) => ({ num: s.num, title: s.title, explain: s.explain, status: 'pending' }))));
  print(ctx, '');

  if (ctx.mode === 'install' && !ctx.flags.yes) {
    if (!ctx.interactive) {
      print(ctx, '[!!] --yes is required in non-interactive install mode');
      return 2;
    }
    const ok = await ctx.prompt.confirm({ message: `Install into ${normalizeTildes(ctx.configDir, ctx.home)}?`, default: true });
    if (ok !== true) {
      print(ctx, '[--] cancelled - nothing was written');
      return 0;
    }
  }

  ctx.report = createReport({
    mode: ctx.mode,
    targetHome: ctx.home,
    targetConfigDir: ctx.configDir,
    homePath: ctx.home,
    platform: ctx.platform,
  });
  await runSteps(ctx);
  if (ctx.interrupted) throw new InterruptError();
  finalizeReport(ctx.report);
  writeReport(ctx.reportPath, ctx.report, { homePath: ctx.home });

  print(ctx, '');
  for (const line of renderSummary(ctx.report, { color: ctx.color, elapsedMs: Date.now() - ctx.startedAt })) {
    print(ctx, line);
  }
  print(ctx, verdict(ctx.report, ctx.mode));
  print(ctx, `Report: ${ctx.flags.home ? ctx.reportPath : normalizeTildes(ctx.reportPath, resolveHome(ctx.env, ctx.platform))}`);
  if (ctx.mode === 'install') printNextSteps(ctx);
  return exitCodeFor(ctx.report);
}

// Where each provider's key comes from, and how to add it afterwards. Printed at
// the end of a real install so the user is sent to the right page and told the
// exact place the key belongs - the installer never asks for keys it cannot use.
const KEY_LINKS = [
  { id: 'deepai-free', label: 'DeepAI Code', url: 'https://deepai.org/dashboard', env: 'KRAKEN_DEEPAI_KEY', gain: 'DeepAI Code lane + media tools' },
  { id: 'openrouter', label: 'OpenRouter', url: 'https://openrouter.ai/keys', env: 'KRAKEN_OPENROUTER_KEY', gain: 'free-tier OpenRouter models' },
  { id: 'tokenrouter', label: 'TokenRouter', url: 'https://www.tokenrouter.com/', env: 'KRAKEN_TOKENROUTER_KEY', gain: 'TokenRouter models (this harness main lane)' },
  { id: 'freellmapi', label: 'FreeLLMAPI (local app)', url: 'http://127.0.0.1:31416', env: 'KRAKEN_FREELLMAPI_KEY', gain: '326 upstream models, media, search' },
  { id: 'freepi', label: 'free-pi', url: 'https://api.freepi.ai/v1', env: 'KRAKEN_FREEPI_KEY', gain: 'small free models, 1 request at a time' },
];

function openUrl(ctx, url) {
  try {
    const cmd = ctx.platform === 'win32' ? 'cmd' : ctx.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = ctx.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    return runCmd(ctx, cmd, args, { timeoutMs: 5000 }).exitCode === 0;
  } catch {
    return false;
  }
}

function printNextSteps(ctx) {
  print(ctx, '');
  print(ctx, 'Next steps - API keys (all optional, skip the ones you do not use)');
  for (const [i, link] of KEY_LINKS.entries()) {
    print(ctx, `  ${i + 1}. ${link.label} - create a key: ${link.url}`);
    print(ctx, `     gains: ${link.gain}`);
    if (ctx.flags.openKeys) openUrl(ctx, link.url);
  }
  print(ctx, '');
  print(ctx, 'Where a key goes, in order of preference:');
  print(ctx, '  a. Re-run the installer and paste it at step 6 (masked prompt).');
  print(ctx, `  b. Export ${KEY_LINKS.map((l) => l.env).join(' / ')} before running.`);
  print(ctx, `  c. It is stored at: ${path.join(ctx.configDir, 'state', 'secrets', 'providers.json')} (restricted ACL).`);
  print(ctx, `Providers are rendered into: ${path.join(ctx.configDir, 'opencode.jsonc')} (block "providers").`);
  if (!ctx.flags.openKeys) print(ctx, 'Tip: add --open-keys to open these pages in your browser.');
}


// ---------------------------------------------------------------- skill library
// The reel's 272 skills are catalogued in data/skill-index.json but not vendored.
// These two commands make one of them live without shipping 131 MB.

function skillIndexPath(ctx) {
  const local = path.join(ctx.configDir, 'skill-library', 'index.json');
  const shipped = path.join(ctx.repoRoot, 'data', 'skill-index.json');
  if (fs.existsSync(shipped)) return shipped;
  if (fs.existsSync(local)) return local;
  return null;
}

function runSkillList(ctx) {
  const file = skillIndexPath(ctx);
  if (!file) {
    print(ctx, '[!!] no skill index found (data/skill-index.json missing)');
    return 1;
  }
  const skills = loadIndex(file);
  const q = String(ctx.flags.skillList === true ? '' : ctx.flags.skillList || '').toLowerCase();
  const rows = q ? skills.filter((s) => `${s.id} ${s.repo} ${s.description}`.toLowerCase().includes(q)) : skills;
  print(ctx, `${rows.length} of ${skills.length} skills${q ? ` matching "${q}"` : ''}:`);
  for (const s of rows.slice(0, 200)) print(ctx, `  ${describe(s)}`);
  if (rows.length > 200) print(ctx, `  ... ${rows.length - 200} more; narrow the query`);
  print(ctx, '');
  print(ctx, 'Enable one:  node tui/index.mjs --skill-install <id>');
  return 0;
}


function findSkillDir(root, id) {
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    if (entries.some((e) => e.isFile() && e.name === 'SKILL.md') && path.basename(cur) === id) return cur;
    for (const e of entries) if (e.isDirectory() && e.name !== '.git') stack.push(path.join(cur, e.name));
  }
  return null;
}

function runSkillInstall(ctx) {
  const file = skillIndexPath(ctx);
  if (!file) {
    print(ctx, '[!!] no skill index found (data/skill-index.json missing)');
    return 1;
  }
  const found = findSkill(loadIndex(file), ctx.flags.skillInstall);
  if (found.error) {
    print(ctx, `[!!] ${found.error}`);
    for (const c of found.candidates || []) print(ctx, `     ${c}`);
    return 2;
  }
  const skill = found.match;
  const target = defaultTargetDir(ctx.configDir, skill);
  if (fs.existsSync(path.join(target, 'SKILL.md')) && !ctx.flags.force) {
    print(ctx, `[ok] ${skill.id} already installed at ${target}`);
    print(ctx, '     re-run with --force to overwrite');
    return 0;
  }

  let { dir } = sourceDir(skill, { configDir: ctx.configDir });
  let tmp = null;
  if (!dir) {
    tmp = scratchDir(skill);
    fs.rmSync(tmp, { recursive: true, force: true });
    const { cmd, args } = cloneCommand(skill, tmp);
    print(ctx, `[..] ${skill.repo} not local; cloning (shallow)...`);
    const res = runCmd(ctx, cmd, args, { timeoutMs: 180000 });
    if (res.exitCode !== 0) {
      print(ctx, `[!!] clone failed: ${(res.stderr || res.stdout || '').split('\n')[0]}`);
      return 1;
    }
    // The index path is relative to the local library root, which carries a
    // repo-name segment (mattpocock_skills/...). Inside a fresh clone that
    // segment is the checkout itself, so drop it and fall back to a search.
    const rel = skill.path.split('/').slice(1).join('/');
    dir = path.join(tmp, rel);
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
      const hit = findSkillDir(tmp, skill.id);
      if (hit) dir = hit;
    }
  }
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    print(ctx, `[!!] ${skill.path} has no SKILL.md in ${skill.repo}`);
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    return 1;
  }
  if (fs.existsSync(target)) {
    const backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.cpSync(target, backup, { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
    print(ctx, `[ok] previous copy backed up to ${backup}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(dir, target, { recursive: true });
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  print(ctx, `[ok] ${skill.id} installed -> ${target}`);
  print(ctx, `     ${skill.repo} (${skill.license || 'no license'})`);
  print(ctx, '     Restart OpenCode or start a new session to load it.');
  return 0;
}

function runVerifyManifest(ctx) {
  const manifestFile = path.join(ctx.repoRoot, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    print(ctx, '[!!] manifest.json missing; run: node tools/vendor.mjs');
    return 1;
  }
  const manifest = readManifest(manifestFile);
  const result = verifyManifest(manifest, path.join(ctx.repoRoot, 'vendor'));
  for (const drift of result.drift) print(ctx, `[!!] drift: ${drift.path} (expected ${drift.expected.slice(0, 12)}..., got ${drift.actual.slice(0, 12)}...)`);
  for (const missing of result.missing) print(ctx, `[!!] missing: ${missing}`);
  if (result.ok) {
    print(ctx, `[ok] manifest verified: ${result.checked} file(s), no drift`);
    return 0;
  }
  print(ctx, `[!!] manifest FAILED: ${result.checked} checked, ${result.drift.length} drift, ${result.missing.length} missing`);
  return 1;
}

function runRollback(ctx) {
  const reportFile = ctx.flags.report
    ? path.resolve(ctx.cwd, ctx.flags.report)
    : path.join(ctx.configDir, 'state', 'install', 'install-report.json');
  if (!fs.existsSync(reportFile)) {
    print(ctx, `[!!] no install report at ${normalizeTildes(reportFile, ctx.home)}`);
    return 1;
  }
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const active = normalizeTildes(ctx.configDir, ctx.home);
  let target = report.targetConfigDir || null;
  if (!target && report.targetHome) {
    const homeAbs = String(report.targetHome).startsWith('~')
      ? path.join(ctx.home, String(report.targetHome).replace(/^~[\\/]?/, ''))
      : String(report.targetHome);
    target = normalizeTildes(path.join(homeAbs, '.config', 'opencode'), ctx.home);
  }
  const activeFingerprint = pathFingerprint(ctx.configDir, ctx.platform);
  const hashedMismatch = Boolean(report.targetConfigHash && report.targetConfigHash !== activeFingerprint);
  const wrongTarget = report.targetConfigHash
    ? hashedMismatch
    : Boolean(target && target !== active);
  if (wrongTarget && !ctx.flags.force) {
    print(ctx, `[!!] rollback target mismatch: report is for ${target || 'another config dir'}, active config dir is ${active}`);
    if (hashedMismatch) {
      print(ctx, `     config-dir fingerprints differ: report ${report.targetConfigHash.slice(0, 12)} != active ${activeFingerprint.slice(0, 12)}`);
    }
    print(ctx, '     re-run with --force to restore into the active config dir anyway');
    return 1;
  }
  const plan = planRollback(report).map((item) => ({
    ...item,
    path: expandTilde(item.path, ctx.home),
    backupPath: item.backupPath ? expandTilde(item.backupPath, ctx.home) : item.backupPath,
  }));
  const result = applyRollback(plan);
  print(ctx, `[ok] restored ${result.restored.length} file(s)`);
  print(ctx, `[ok] deleted ${result.deleted.length} file(s)`);
  if (result.mismatches.length > 0) {
    for (const mismatch of result.mismatches) {
      print(ctx, `[!!] mismatch: ${normalizeTildes(mismatch.path, ctx.home)} expected=${mismatch.expected ?? 'none'} actual=${mismatch.actual ?? 'missing'}`);
    }
    return 1;
  }
  print(ctx, '[ok] every restored file matches its recorded pre-install sha256');
  return 0;
}

async function runDoctor(ctx) {
  const fakeStep = { id: 'doctor', title: 'Doctor', explain: '', actions: [], checks: [] };
  ctx.step = fakeStep;
  const detection = stepPreflight.detect(ctx);
  print(ctx, 'Kraken doctor');
  print(ctx, `  node:   ${process.version}`);
  print(ctx, `  repo:   ${normalizeTildes(ctx.repoRoot, ctx.home)}`);
  print(ctx, `  home:   ${normalizeTildes(ctx.home, ctx.home)}`);
  print(ctx, `  config: ${normalizeTildes(ctx.configDir, ctx.home)}`);
  print(ctx, '');
  for (const check of fakeStep.checks) {
    print(ctx, `${check.status === 'pass' ? '[ok]' : check.status === 'fail' ? '[!!]' : '[--]'} ${check.name}: ${check.reason || check.outputHead || ''}`);
  }
  return detection.hardFail ? 1 : 0;
}

async function runPrintPlan(ctx) {
  print(ctx, 'Kraken installer plan');
  for (const step of STEPS) {
    const item = { id: step.id, title: step.title, explain: step.explain, status: 'pending', actions: [], checks: [] };
    ctx.step = item;
    const result = await step.plan(ctx);
    item.status = result && result.status ? result.status : 'ok';
    if (result && result.reason) item.reason = result.reason;
    print(ctx, stepLine(item, { color: ctx.color }));
  }
  return 0;
}

/**
 * Entry point. Returns the process exit code.
 * opts: { env, platform, cwd, keySource }
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`[!!] ${err.message}\n\n${usage()}\n`);
      return 2;
    }
    throw err;
  }
  if (flags.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`${version()} (node ${process.version})\n`);
    return 0;
  }
  let mode;
  try {
    mode = modeOf(flags);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`[!!] ${err.message}\n\n${usage()}\n`);
      return 2;
    }
    throw err;
  }
  const interactive =
    mode === 'install' &&
    !flags.yes &&
    !env.KRAKEN_NONINTERACTIVE &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const color = colorEnabled({ noColor: flags.noColor, env, stream: process.stdout });
  const interruptRef = { fn: null };
  const { prompt, keySource } = makePrompt(interactive, color, opts.keySource, () => {
    if (interruptRef.fn) interruptRef.fn();
  });
  const ctx = makeContext({ flags, mode, env, platform, cwd, color, interactive, prompt, keySource });

  const onSigint = () => {
    ctx.interrupted = true;
    if (ctx.prompt) ctx.prompt.cancel();
    if (!ctx.step) {
      print(ctx, '\n[!!] interrupted - safe to re-run');
      process.exit(130);
    }
  };
  interruptRef.fn = onSigint;
  process.on('SIGINT', onSigint);
  try {
    if (mode === 'verify') return runVerifyManifest(ctx);
    if (mode === 'rollback') return runRollback(ctx);
    if (mode === 'doctor') return await runDoctor(ctx);
    if (mode === 'print-plan') return await runPrintPlan(ctx);
    if (mode === 'skill-list') return runSkillList(ctx);
    if (mode === 'skill-install') return runSkillInstall(ctx);
    return await runInstall(ctx);
  } catch (err) {
    if (err instanceof InterruptError || ctx.interrupted) {
      print(ctx, '');
      print(ctx, '[!!] interrupted - safe to re-run (nothing outside the config dir was touched)');
      if (ctx.report && ctx.report.steps.length > 0) {
        finalizeReport(ctx.report);
        try {
          writeReport(ctx.reportPath, ctx.report, { homePath: ctx.home });
        } catch { /* best effort */ }
      }
      return 130;
    }
    print(ctx, `[!!] ${err && err.message ? err.message : String(err)}`);
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
    if (ctx.prompt) ctx.prompt.close();
    if (ctx.keySource && typeof ctx.keySource.dispose === 'function') ctx.keySource.dispose();
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
