// Step 5 - config: render vendor/templates/opencode.jsonc.template into
// <configDir>/opencode.jsonc. Provider blocks without a key are dropped and
// recorded; the rendered document is JSONC-validated before it is written and
// the file is ACL-restricted because OpenCode V2 cannot template env vars.
import fs from 'node:fs';
import path from 'node:path';
import { templatesDir } from '../core/paths.mjs';
import { parseJsonc } from '../core/jsonc.mjs';
import { renderJsonTemplate, findUnresolvedTokens } from '../core/render.mjs';
import { secretFor } from '../core/secrets.mjs';
import { hashContent, renderVars, writeManaged, recordAction, recordCheck } from './_common.mjs';

export const id = 'config';
export const num = 5;
export const title = 'OpenCode config';
export const explain = 'Render opencode.jsonc from the template, validate it, back up the old one and lock it down.';
export const readOnly = false;

const SECRET_RE = /\{\{SECRET:([A-Za-z0-9_.-]+)\}\}/g;

function secretNamesIn(block) {
  const names = new Set();
  for (const m of JSON.stringify(block).matchAll(SECRET_RE)) names.add(m[1]);
  return [...names];
}

function loadTemplate() {
  return JSON.parse(fs.readFileSync(path.join(templatesDir(), 'opencode.jsonc.template'), 'utf8'));
}

/** Build the config that WOULD be written, plus the list of dropped providers. */
export function prepare(ctx) {
  const cfg = loadTemplate();
  const dropped = [];
  const secrets = {};

  if (ctx.webhookRoute && cfg.mcp && cfg.mcp.servers && cfg.mcp.servers.Hermes) {
    cfg.mcp.servers.Hermes.environment = cfg.mcp.servers.Hermes.environment || {};
    cfg.mcp.servers.Hermes.environment.HERMES_WEBHOOK_ROUTE = ctx.webhookRoute;
  }

  const python = ctx.detect && ctx.detect.python;
  for (const [name, server] of Object.entries((cfg.mcp && cfg.mcp.servers) || {})) {
    const command = Array.isArray(server.command) ? server.command : null;
    if (!command) continue;
    const pythonIndex = command.findIndex((part) => part === '{{PYTHON_EXE_WIN}}');
    if (pythonIndex === -1) continue;
    if (!python) {
      delete cfg.mcp.servers[name];
      dropped.push({ kind: 'mcp', name, reason: 'python not found' });
      continue;
    }
    command[pythonIndex] = python.launcher;
    if (!python.hasPyLauncher) {
      const dash3 = command.indexOf('-3', pythonIndex);
      if (dash3 !== -1) command.splice(dash3, 1);
    }
  }

  for (const [provider, block] of Object.entries(cfg.providers || {})) {
    const names = secretNamesIn(block);
    let missing = null;
    const found = {};
    for (const name of names) {
      const value = secretFor(name, { env: ctx.env, store: ctx.secrets });
      if (!value) {
        missing = name;
        break;
      }
      found[name] = value;
    }
    if (missing) {
      delete cfg.providers[provider];
      dropped.push({ kind: 'provider', name: provider, reason: `no key for ${missing}` });
    } else {
      Object.assign(secrets, found);
    }
  }
  return { cfg, dropped, secrets };
}

/** Render + validate in memory. Returns { rendered, parsed, dropped }. */
export function renderConfig(ctx) {
  const { cfg, dropped, secrets } = prepare(ctx);
  const template = JSON.stringify(cfg, null, 2) + '\n';
  const rendered = renderJsonTemplate(template, { ...renderVars(ctx), secrets });
  const left = findUnresolvedTokens(rendered);
  if (left.length > 0) throw new Error(`unresolved template token in opencode.jsonc: ${left[0]}`);
  const parsed = parseJsonc(rendered);
  return { rendered, parsed, dropped };
}

function recordDropped(ctx, dropped) {
  for (const item of dropped) {
    recordAction(ctx.step, {
      type: 'skip',
      path: item.kind === 'provider' ? `providers.${item.name}` : `mcp.servers.${item.name}`,
      status: 'skipped',
      detail: item.reason,
    });
  }
}

function recordValidation(ctx, parsed, rendered) {
  const providers = Object.keys(parsed.providers || {}).length;
  const servers = Object.keys((parsed.mcp && parsed.mcp.servers) || {}).length;
  recordCheck(ctx, ctx.step, {
    name: 'rendered opencode.jsonc parses as JSONC',
    command: 'parseJsonc(rendered)',
    exitCode: 0,
    status: 'pass',
    outputHead: `${rendered.length} bytes, ${providers} provider(s), ${servers} mcp server(s)`,
  });
}

export async function plan(ctx) {
  const { rendered, parsed, dropped } = renderConfig(ctx);
  recordDropped(ctx, dropped);
  recordValidation(ctx, parsed, rendered);
  const dest = path.join(ctx.configDir, 'opencode.jsonc');
  const same = fs.existsSync(dest) && hashContent(fs.readFileSync(dest)) === hashContent(rendered);
  recordAction(ctx.step, {
    type: 'write',
    path: dest,
    status: same ? 'skipped' : 'would-do',
    sha256: hashContent(rendered),
    detail: same ? 'identical' : 'would write + backup + ACL',
  });
  return { status: same ? 'ok' : 'would-do', reason: `${Object.keys(parsed.providers || {}).length} provider(s)` };
}

export async function apply(ctx) {
  const { rendered, parsed, dropped } = renderConfig(ctx);
  recordDropped(ctx, dropped);
  recordValidation(ctx, parsed, rendered);
  const dest = path.join(ctx.configDir, 'opencode.jsonc');
  const res = writeManaged(ctx, ctx.step, dest, rendered, { mode: 0o600, restrict: true });
  recordCheck(ctx, ctx.step, {
    name: 'ACL restricted',
    command: 'icacls/chmod 600',
    exitCode: res.restricted ? (res.restricted.ok ? 0 : 1) : 0,
    status: res.restricted && !res.restricted.ok ? 'fail' : 'pass',
    reason: res.restricted && !res.restricted.ok ? res.restricted.detail : null,
    outputHead: res.restricted ? res.restricted.detail : 'no change needed',
  });
  return {
    status: res.status === 'failed' ? 'failed' : 'ok',
    fatal: res.status === 'failed',
    reason: `${Object.keys(parsed.providers || {}).length} provider(s), ${dropped.length} dropped`,
  };
}
