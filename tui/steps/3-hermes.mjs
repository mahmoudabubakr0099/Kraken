// Step 3 - Hermes Agent: detect only. There is no vendored Hermes installer,
// so a missing Hermes is reported as blocked with the official install path.
import { detectCli, recordAction, recordCheck } from './_common.mjs';

export const id = 'hermes';
export const num = 3;
export const title = 'Hermes Agent';
export const explain = 'Detect Hermes Agent; a missing install is reported as blocked, never faked.';
export const readOnly = true;

const URL = 'https://hermes-agent.nousresearch.com';

export function installCommand(platform = process.platform) {
  return platform === 'win32'
    ? `powershell -c "iex (irm ${URL}/install.ps1)"`
    : `curl -fsSL ${URL}/install.sh | bash`;
}

function detect(ctx) {
  const res = detectCli(ctx, 'hermes', ['--version']);
  ctx.detect.hermes = res.result;
  recordCheck(ctx, ctx.step, {
    name: 'hermes --version',
    command: 'hermes --version',
    exitCode: res.exitCode,
    status: res.found ? 'pass' : 'skip',
    reason: res.found ? null : 'hermes not found on PATH',
    outputHead: res.version || res.result.stderr,
  });
  if (res.found) return { status: 'ok', reason: null };
  recordAction(ctx.step, {
    type: 'install',
    path: installCommand(ctx.platform),
    status: 'skipped',
    detail: `documented install: ${URL}`,
  });
  return {
    status: 'blocked',
    reason: `Hermes missing. Install: ${installCommand(ctx.platform)} (${URL})`,
  };
}

export async function plan(ctx) {
  return detect(ctx);
}

export async function apply(ctx) {
  return detect(ctx);
}
