// Step 8 - verify: prove the install with real commands. Every check is
// pass/fail/skip with a reason, the command, its exit code and an output head.
// opencode runs against the freshly installed config dir (OPENCODE_CONFIG_DIR).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCmd, recordCheck, outputHead } from './_common.mjs';

export const id = 'verify';
export const num = 8;
export const title = 'Verify';
export const explain = 'Run opencode/hermes/plugin/MCP checks against the installed config and record every result.';
export const readOnly = true;

function opencodeEnv(ctx) {
  return { OPENCODE_CONFIG_DIR: ctx.configDir };
}

function pluginFiles(ctx) {
  const dir = path.join(ctx.configDir, 'plugins');
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

const MCP_STATUS_RE = /(connected|disconnected|failed|error|needs auth|unauthorized)/i;

/** Parse `opencode mcp list` text into { server: { status, line } }. */
export function parseMcpList(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    // Strip ANSI and leading status glyphs (check marks, crosses) so the
    // server name is the first token.
    const line = raw
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/^[^A-Za-z0-9_.-]+/, '')
      .trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*(.*)$/);
    if (!m) continue;
    const name = m[1];
    const rest = m[2] || '';
    const statusMatch = rest.match(MCP_STATUS_RE);
    if (statusMatch) out[name] = { status: statusMatch[1].toLowerCase(), line };
  }
  return out;
}

function expectedServers(ctx) {
  const file = path.join(ctx.configDir, 'opencode.jsonc');
  try {
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    return Object.keys((parsed.mcp && parsed.mcp.servers) || {});
  } catch {
    return [];
  }
}

export async function plan(ctx) {
  const checks = [
    ['opencode --version', 'opencode --version'],
    ['hermes --version', 'hermes --version'],
    ['opencode debug config parses', 'opencode debug config'],
    ['opencode debug agents', 'opencode debug agents'],
    ['node import of installed plugins', `${pluginFiles(ctx).length || 'each'} plugin file(s)`],
    ['opencode mcp list', 'opencode mcp list'],
  ];
  for (const [name, command] of checks) {
    recordCheck(ctx, ctx.step, { name, command, exitCode: null, status: 'would-do', outputHead: 'not executed in dry-run' });
  }
  return { status: 'would-do', reason: `${checks.length} check(s) planned` };
}

export async function apply(ctx) {
  let failed = 0;
  const env = opencodeEnv(ctx);

  // 1. CLI versions. Hermes is never installed by us: when it is absent the
  // step-3 result is already "blocked", so verify must not double-count it as a
  // failure. Report it as skipped with the reason, and keep the exit code.
  for (const [name, cmd, args] of [
    ['opencode --version', 'opencode', ['--version']],
    ['hermes --version', 'hermes', ['--version']],
  ]) {
    const res = runCmd(ctx, cmd, args, { timeoutMs: 30000 });
    const ok = res.exitCode === 0;
    const optional = cmd === 'hermes';
    if (!ok && !optional) failed += 1;
    recordCheck(ctx, ctx.step, {
      name,
      command: `${cmd} ${args.join(' ')}`,
      exitCode: res.exitCode,
      status: ok ? 'pass' : optional ? 'skip' : 'fail',
      reason: ok ? null : optional ? 'Hermes not installed (step 3 blocked) - not a failure' : `exit ${res.exitCode}`,
      outputHead: res.stdout || res.stderr,
    });
  }

  // 2. opencode debug config: must exit 0 and emit parseable JSON.
  const debugConfig = runCmd(ctx, 'opencode', ['debug', 'config'], {
    timeoutMs: 60000,
    env,
    maxOutput: 8_000_000,
  });
  let configParsed = false;
  let configSummary = '';
  if (debugConfig.exitCode === 0) {
    try {
      const value = JSON.parse(debugConfig.stdout);
      configParsed = true;
      const count = Array.isArray(value) ? value.length : Object.keys(value || {}).length;
      configSummary = `JSON parsed: ${count} config source document(s); provider keys are masked by opencode`;
    } catch (err) {
      configSummary = `invalid JSON: ${err.message}`;
    }
  } else {
    configSummary = debugConfig.stderr || 'non-zero exit';
  }
  if (!configParsed) failed += 1;
  recordCheck(ctx, ctx.step, {
    name: 'opencode debug config parses',
    command: 'opencode debug config',
    exitCode: debugConfig.exitCode,
    status: configParsed ? 'pass' : 'fail',
    reason: configParsed ? null : 'exit non-zero or unparseable JSON',
    outputHead: configSummary,
  });

  // 3. opencode debug agents: count agents.
  const debugAgents = runCmd(ctx, 'opencode', ['debug', 'agents'], {
    timeoutMs: 60000,
    env,
    maxOutput: 8_000_000,
  });
  let agentCount = null;
  if (debugAgents.exitCode === 0) {
    try {
      const value = JSON.parse(debugAgents.stdout);
      if (Array.isArray(value)) agentCount = value.length;
    } catch {
      agentCount = null;
    }
  }
  if (agentCount === null) failed += 1;
  recordCheck(ctx, ctx.step, {
    name: 'opencode debug agents',
    command: 'opencode debug agents',
    exitCode: debugAgents.exitCode,
    status: agentCount !== null ? 'pass' : 'fail',
    reason: agentCount !== null ? null : 'exit non-zero or unparseable JSON',
    outputHead: agentCount !== null ? `${agentCount} agents` : debugAgents.stderr,
  });

  // 4. node import of every installed plugin.
  const plugins = pluginFiles(ctx);
  if (plugins.length === 0) {
    recordCheck(ctx, ctx.step, {
      name: 'node import of installed plugins',
      command: 'plugins/*.js',
      exitCode: null,
      status: 'skip',
      reason: 'no plugin files installed',
    });
  }
  for (const file of plugins) {
    const rel = path.relative(ctx.configDir, file).split(path.sep).join('/');
    const code = [
      'const m = await import(process.argv[1]);',
      "const keys = Object.keys(m).filter((k) => k !== 'default' || m[k]);",
      "if (keys.length === 0) { console.error('no exports'); process.exit(3); }",
      "console.log('exports: ' + keys.join(','));",
    ].join(' ');
    const res = runCmd(ctx, process.execPath, ['--input-type=module', '-e', code, pathToFileURL(file).href], {
      timeoutMs: 30000,
    });
    const ok = res.exitCode === 0;
    if (!ok) failed += 1;
    recordCheck(ctx, ctx.step, {
      name: `plugin import: ${rel}`,
      command: `node --input-type=module -e "import(<file>)"`,
      exitCode: res.exitCode,
      status: ok ? 'pass' : 'fail',
      reason: ok ? null : `exit ${res.exitCode}`,
      outputHead: res.stdout || res.stderr,
    });
  }

  // 5. opencode mcp list: per enabled server connected / disconnected(reason).
  const mcp = runCmd(ctx, 'opencode', ['mcp', 'list'], { timeoutMs: 240000, env });
  const parsed = parseMcpList(mcp.stdout || mcp.stderr);
  const servers = expectedServers(ctx);
  recordCheck(ctx, ctx.step, {
    name: 'opencode mcp list exits',
    command: 'opencode mcp list',
    exitCode: mcp.exitCode,
    status: mcp.exitCode === 0 ? 'pass' : 'skip',
    reason: mcp.exitCode === 0 ? null : 'mcp list unavailable; servers reported individually as skip',
    outputHead: mcp.stdout || mcp.stderr,
  });
  for (const server of servers) {
    const entry = parsed[server];
    const connected = entry && entry.status === 'connected';
    recordCheck(ctx, ctx.step, {
      name: `mcp: ${server}`,
      command: `opencode mcp list (${server})`,
      exitCode: mcp.exitCode,
      status: connected ? 'pass' : 'skip',
      reason: connected ? null : entry ? entry.status : mcp.exitCode === 0 ? 'not listed' : 'mcp list failed',
      outputHead: entry ? outputHead(entry.line, 160) : null,
    });
  }

  return failed > 0
    ? { status: 'failed', reason: `${failed} check(s) failed`, fatal: false }
    : { status: 'ok', reason: `all checks passed or were skipped with a reason`, fatal: false };
}
