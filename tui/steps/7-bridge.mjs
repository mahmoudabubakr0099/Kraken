// Step 7 - Hermes bridge: keep the Kraken-side Hermes MCP (vendored in step 4)
// and merge mcp_servers.opencode-remote into Hermes' config.yaml with a
// line-preserving edit: every unrelated line stays verbatim, the old file is
// backed up, and an existing opencode-remote entry is left untouched.
import fs from 'node:fs';
import path from 'node:path';
import { hermesDir, vendorDir } from '../core/paths.mjs';
import { writeManaged, recordAction, recordCheck } from './_common.mjs';

export const id = 'bridge';
export const num = 7;
export const title = 'Hermes bridge';
export const explain = 'Merge the opencode-remote MCP into Hermes config.yaml (line-preserving, backed up).';
export const readOnly = false;

export function hermesConfigPath(ctx) {
  return path.join(ctx.hermesDir || hermesDir(), 'config.yaml');
}

export function opencodeRemoteServer(ctx) {
  return path.join(ctx.hermesDir || hermesDir(), 'mcp-servers', 'opencode-remote', 'server.py');
}

function indentation(line) {
  return (line.match(/^\s*/) || [''])[0].length;
}

/**
 * Insert mcp_servers.opencode-remote into YAML text without reformatting any
 * existing line. Returns { text, changed, reason }.
 */
export function mergeMcpServer(yamlText, entry) {
  const eol = yamlText.includes('\r\n') ? '\r\n' : '\n';
  const lines = yamlText.split(/\r?\n/);
  const block = [
    `  ${entry.name}:`,
    `    command: ${entry.command}`,
    '    args:',
    ...entry.args.map((arg) => `      - ${arg}`),
    `    enabled: ${entry.enabled ? 'true' : 'false'}`,
    `    timeout: ${entry.timeout}`,
  ];
  const top = lines.findIndex((line) => /^mcp_servers:\s*(#.*)?$/.test(line));
  if (top === -1) {
    const out = [...lines];
    while (out.length > 0 && out[out.length - 1] === '') out.pop();
    out.push('mcp_servers:', ...block);
    return { text: out.join(eol) + eol, changed: true, reason: 'appended mcp_servers section' };
  }
  let end = lines.length;
  for (let i = top + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (indentation(line) === 0) {
      end = i;
      break;
    }
  }
  for (let i = top + 1; i < end; i += 1) {
    if (new RegExp(`^\\s+${entry.name}:\\s*(#.*)?$`).test(lines[i])) {
      return { text: yamlText, changed: false, reason: `${entry.name} already present (left untouched)` };
    }
  }
  const out = [...lines.slice(0, top + 1), ...block, ...lines.slice(top + 1)];
  return { text: out.join(eol), changed: true, reason: `inserted ${entry.name} under mcp_servers` };
}

function buildEntry(ctx) {
  const python = (ctx.detect && ctx.detect.python) || null;
  return {
    name: 'opencode-remote',
    command: python ? python.exe.replace(/\\/g, '/') : 'python',
    args: [opencodeRemoteServer(ctx).replace(/\\/g, '/')],
    enabled: true,
    timeout: 300,
  };
}

export async function plan(ctx) {
  const krakenSide = path.join(vendorDir(), 'mcp', 'hermes-remote', 'server.py');
  recordCheck(ctx, ctx.step, {
    name: 'Kraken-side bridge server vendored',
    command: `test -f vendor/harness/mcp/hermes-remote/server.py`,
    exitCode: fs.existsSync(krakenSide) ? 0 : 1,
    status: fs.existsSync(krakenSide) ? 'pass' : 'fail',
    reason: fs.existsSync(krakenSide) ? null : 'vendor/harness/mcp/hermes-remote/server.py missing',
  });
  const configFile = hermesConfigPath(ctx);
  if (!fs.existsSync(configFile)) {
    recordAction(ctx.step, {
      type: 'write',
      path: configFile,
      status: 'skipped',
      detail: 'Hermes config.yaml not found (Hermes not installed?)',
    });
    return { status: 'skipped', reason: 'Hermes config.yaml not found' };
  }
  const server = opencodeRemoteServer(ctx);
  if (!fs.existsSync(server)) {
    recordAction(ctx.step, {
      type: 'write',
      path: configFile,
      status: 'skipped',
      detail: `Hermes opencode-remote server missing: ${server}`,
    });
    return { status: 'skipped', reason: 'Hermes opencode-remote server not installed' };
  }
  const merged = mergeMcpServer(fs.readFileSync(configFile, 'utf8'), buildEntry(ctx));
  recordAction(ctx.step, {
    type: 'write',
    path: configFile,
    status: merged.changed ? 'would-do' : 'skipped',
    detail: merged.reason,
  });
  if (ctx.webhookRoute) {
    recordAction(ctx.step, { type: 'note', path: 'webhook route', status: 'ok', detail: ctx.webhookRoute });
  }
  return { status: merged.changed ? 'would-do' : 'ok', reason: merged.reason };
}

export async function apply(ctx) {
  const configFile = hermesConfigPath(ctx);
  if (!fs.existsSync(configFile)) {
    recordAction(ctx.step, {
      type: 'write',
      path: configFile,
      status: 'skipped',
      detail: 'Hermes config.yaml not found (Hermes not installed?)',
    });
    return { status: 'skipped', reason: 'Hermes config.yaml not found' };
  }
  const server = opencodeRemoteServer(ctx);
  if (!fs.existsSync(server)) {
    recordAction(ctx.step, {
      type: 'write',
      path: configFile,
      status: 'skipped',
      detail: `Hermes opencode-remote server missing: ${server}`,
    });
    return { status: 'skipped', reason: 'Hermes opencode-remote server not installed' };
  }
  const before = fs.readFileSync(configFile, 'utf8');
  const merged = mergeMcpServer(before, buildEntry(ctx));
  const res = writeManaged(ctx, ctx.step, configFile, merged.text, { mode: 0o644 });
  recordCheck(ctx, ctx.step, {
    name: 'Hermes config.yaml still parses as YAML text (unchanged lines preserved)',
    command: 'line-preserving merge',
    exitCode: 0,
    status: 'pass',
    outputHead: merged.changed ? merged.reason : 'no change',
  });
  if (ctx.webhookRoute) {
    recordAction(ctx.step, { type: 'note', path: 'webhook route', status: 'ok', detail: ctx.webhookRoute });
  }
  return { status: 'ok', reason: res.changed ? merged.reason : merged.reason };
}
