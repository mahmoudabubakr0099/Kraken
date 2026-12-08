// Step 2 - OpenCode CLI: detect, and offer the npm install when missing.
import { runCmd, recordCheck, recordAction, detectCli } from './_common.mjs';

export const id = 'opencode';
export const num = 2;
export const title = 'OpenCode CLI';
export const explain = 'Detect the OpenCode CLI; install it only when missing and allowed.';
export const readOnly = false;

const INSTALL_ARGS = ['install', '-g', 'opencode-ai'];

function detect(ctx) {
  const res = detectCli(ctx, 'opencode', ['--version']);
  ctx.detect.opencode = res.result;
  return res;
}

function networkInstallAllowed(ctx) {
  return ctx.flags.yes ? ctx.env.KRAKEN_ALLOW_NETWORK_INSTALL === '1' : ctx.interactive;
}

export async function plan(ctx) {
  const res = detect(ctx);
  recordCheck(ctx, ctx.step, {
    name: 'opencode --version',
    command: 'opencode --version',
    exitCode: res.exitCode,
    status: res.found ? 'pass' : 'skip',
    reason: res.found ? null : 'not installed',
    outputHead: res.version,
  });
  if (res.found) return { status: 'ok', reason: null };
  if (networkInstallAllowed(ctx)) {
    recordAction(ctx.step, {
      type: 'install',
      path: 'npm i -g opencode-ai',
      status: 'would-do',
      detail: 'install OpenCode CLI',
    });
    return { status: 'would-do', reason: 'opencode missing; npm install planned' };
  }
  recordAction(ctx.step, {
    type: 'install',
    path: 'npm i -g opencode-ai',
    status: 'skipped',
    detail: 'network install not permitted in --yes mode (set KRAKEN_ALLOW_NETWORK_INSTALL=1)',
  });
  // OpenCode is required for the stack and nobody declined it in --yes mode.
  return { status: 'skipped', reason: 'opencode missing; run: npm i -g opencode-ai', fatal: true };
}

export async function apply(ctx) {
  const first = detect(ctx);
  if (first.found) {
    recordCheck(ctx, ctx.step, {
      name: 'opencode --version',
      command: 'opencode --version',
      exitCode: first.exitCode,
      status: 'pass',
      outputHead: first.version,
    });
    return { status: 'ok', reason: null };
  }
  recordCheck(ctx, ctx.step, {
    name: 'opencode --version',
    command: 'opencode --version',
    exitCode: first.exitCode,
    status: 'skip',
    reason: 'not installed before install attempt',
    outputHead: first.result.stderr || first.result.stdout,
  });
  if (!networkInstallAllowed(ctx)) {
    recordAction(ctx.step, {
      type: 'install',
      path: 'npm i -g opencode-ai',
      status: 'skipped',
      detail: 'network install not permitted in --yes mode (set KRAKEN_ALLOW_NETWORK_INSTALL=1)',
    });
    return { status: 'skipped', reason: 'opencode missing; run: npm i -g opencode-ai' };
  }
  if (ctx.interactive && !ctx.flags.yes) {
    const ok = await ctx.prompt.confirm({ message: 'OpenCode is not installed. Run npm i -g opencode-ai now?', default: false });
    if (ok !== true) {
      recordAction(ctx.step, { type: 'install', path: 'npm i -g opencode-ai', status: 'skipped', detail: 'declined by user' });
      return { status: 'skipped', reason: 'declined' };
    }
  }
  const install = runCmd(ctx, 'npm', INSTALL_ARGS, { timeoutMs: 300000 });
  recordAction(ctx.step, {
    type: 'install',
    path: 'npm i -g opencode-ai',
    status: install.exitCode === 0 ? 'ok' : 'failed',
    detail: install.exitCode === 0 ? 'installed' : `npm exit ${install.exitCode}`,
  });
  const after = detect(ctx);
  recordCheck(ctx, ctx.step, {
    name: 'opencode --version (after install)',
    command: 'opencode --version',
    exitCode: after.exitCode,
    status: after.found ? 'pass' : 'fail',
    reason: after.found ? null : `opencode still not runnable after npm install (${(install.stderr || '').split('\n')[0]})`,
    outputHead: after.version || install.stderr,
  });
  return after.found
    ? { status: 'ok', reason: null, fatal: false }
    : { status: 'failed', reason: 'opencode still missing after npm install', fatal: true };
}
