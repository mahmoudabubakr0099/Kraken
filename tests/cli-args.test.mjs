import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs, modeOf, defaultReportPath, resolvePaths, UsageError } from '../tui/index.mjs';

test('parseArgs reads boolean and value flags', () => {
  const flags = parseArgs(['--dry-run', '--yes', '--home', 'C:/tmp/home', '--no-color']);
  assert.equal(flags.dryRun, true);
  assert.equal(flags.yes, true);
  assert.equal(flags.home, 'C:/tmp/home');
  assert.equal(flags.noColor, true);
  assert.equal(flags.rollback, false);
});

test('parseArgs accepts --flag=value form', () => {
  const flags = parseArgs(['--home=C:/tmp/h', '--report=out.json']);
  assert.equal(flags.home, 'C:/tmp/h');
  assert.equal(flags.report, 'out.json');
});

test('parseArgs rejects unknown flags and missing values', () => {
  assert.throws(() => parseArgs(['--nope']), (err) => err instanceof UsageError && /unknown flag/.test(err.message));
  assert.throws(() => parseArgs(['--home']), (err) => err instanceof UsageError && /requires a value/.test(err.message));
  assert.throws(() => parseArgs(['--home', '--yes']), UsageError);
});

test('modeOf rejects conflicting modes and defaults to install', () => {
  assert.equal(modeOf(parseArgs([])), 'install');
  assert.equal(modeOf(parseArgs(['--dry-run'])), 'dry-run');
  assert.equal(modeOf(parseArgs(['--rollback', '--force'])), 'rollback');
  assert.throws(() => modeOf(parseArgs(['--dry-run', '--rollback'])), UsageError);
});

test('defaultReportPath follows the contract', () => {
  const cfg = path.join('C:', 'tmp', '.config', 'opencode');
  assert.equal(defaultReportPath('dry-run', cfg, 'C:/work'), path.join('C:/work', 'install-report.json'));
  assert.equal(
    defaultReportPath('install', cfg),
    path.join(cfg, 'state', 'install', 'install-report.json'),
  );
});

test('resolvePaths sandboxes --home and honours --config-dir', () => {
  const sandbox = resolvePaths({ home: 'C:/tmp/home', configDir: null });
  assert.equal(sandbox.configDir, path.join(path.resolve('C:/tmp/home'), '.config', 'opencode'));
  const explicit = resolvePaths({ home: 'C:/tmp/home', configDir: 'C:/tmp/other' });
  assert.equal(explicit.configDir, path.resolve('C:/tmp/other'));
});
