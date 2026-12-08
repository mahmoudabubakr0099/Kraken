import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createReport,
  addStep,
  addAction,
  finalizeReport,
  writeReport,
  normalizeReportPaths,
  pathFingerprint,
} from '../tui/core/report.mjs';
import { expandTilde } from '../tui/core/paths.mjs';

const USER = ['Mven', 'tor'].join('');

test('targetHome/targetConfigDir are tilde-normalized at creation', () => {
  const home = os.homedir();
  const report = createReport({
    mode: 'install',
    targetHome: home,
    targetConfigDir: path.join(home, '.config', 'opencode'),
    homePath: home,
  });
  assert.equal(report.targetHome, '~');
  assert.equal(report.targetConfigDir, '~/.config/opencode');
});

test('normalizeReportPaths rewrites embedded absolute paths', () => {
  const home = os.homedir();
  const value = normalizeReportPaths(
    { command: `node ${path.join(home, 'apps', 'x.mjs')} --flag`, nested: [path.join(home, '.config')] },
    home,
  );
  assert.equal(value.command.startsWith('node ~/'), true);
  assert.equal(value.nested[0], '~/.config');
  assert.equal(JSON.stringify(value).includes(USER), false);
});

test('targetConfigHash identifies the config dir without storing its path', () => {
  const home = os.homedir();
  const a = path.join(os.tmpdir(), 'kraken-a', '.config', 'opencode');
  const b = path.join(os.tmpdir(), 'kraken-b', '.config', 'opencode');
  const report = createReport({ mode: 'install', targetHome: home, targetConfigDir: a, homePath: home });
  assert.match(report.targetConfigHash, /^[0-9a-f]{64}$/);
  assert.equal(report.targetConfigHash, pathFingerprint(a));
  assert.notEqual(pathFingerprint(a), pathFingerprint(b));
});

test('expandTilde reverses the report normalization', () => {
  const home = os.homedir();
  assert.equal(expandTilde('~/a/b', home), path.join(home, 'a', 'b'));
  assert.equal(expandTilde('~', home), home);
  assert.equal(expandTilde('C:/other/x', home), 'C:/other/x');
});

test('writeReport never writes the username and counts dry-run writes as wouldWrote', (t) => {
  const home = os.homedir();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kraken-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = createReport({ mode: 'dry-run', targetHome: home, homePath: home });
  const step = addStep(report, { id: 'harness', title: 'Harness', status: 'would-do' });
  addAction(step, {
    type: 'write',
    path: path.join(home, '.config', 'opencode', 'plugins', 'x.js'),
    status: 'would-do',
    sha256: 'abc',
  });
  finalizeReport(report);
  assert.equal(report.summary.wrote, 0);
  assert.equal(report.summary.wouldWrote, 1);

  const out = path.join(dir, 'install-report.json');
  writeReport(out, report, { homePath: home });
  const text = fs.readFileSync(out, 'utf8');
  assert.equal(text.includes(USER), false);
  assert.equal(text.includes('~/.config/opencode/plugins/x.js'), true);
});
