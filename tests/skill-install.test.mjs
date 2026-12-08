import test from 'node:test';
import assert from 'node:assert/strict';
import { findSkill, describe, defaultTargetDir } from '../tui/core/skills.mjs';

const INDEX = [
  { id: 'grill-me', repo: 'mattpocock/skills', license: 'MIT', description: 'Interview the user about a plan.', path: 'mattpocock_skills/skills/productivity/grill-me' },
  { id: 'triage', repo: 'mattpocock/skills', license: 'MIT', description: 'Triage issues.', path: 'mattpocock_skills/skills/engineering/triage' },
  { id: 'triage', repo: 'obra/superpowers', license: 'MIT', description: 'Duplicate id in another repo.', path: 'obra_superpowers/skills/triage' },
  { id: 'seo-ahrefs', repo: 'AgriciDaniel/claude-seo', license: 'MIT', description: 'Ahrefs analyst.', path: 'AgriciDaniel_claude-seo/skills/seo-ahrefs' },
];

test('exact id resolves', () => {
  const r = findSkill(INDEX, 'grill-me');
  assert.equal(r.match.repo, 'mattpocock/skills');
});

test('id present in two repos is an error with candidates, never a guess', () => {
  const r = findSkill(INDEX, 'triage');
  assert.ok(r.error);
  assert.equal(r.candidates.length, 2);
});

test('unique substring resolves', () => {
  const r = findSkill(INDEX, 'ahrefs');
  assert.equal(r.match.id, 'seo-ahrefs');
});

test('ambiguous substring lists candidates', () => {
  const r = findSkill(INDEX, 'tri');
  assert.ok(r.error);
  assert.equal(r.candidates.length, 2);
});

test('unknown name is an error, not an empty install', () => {
  const r = findSkill(INDEX, 'does-not-exist');
  assert.match(r.error, /no skill named/);
});

test('empty query is rejected', () => {
  assert.equal(findSkill(INDEX, '   ').error, 'empty query');
});

test('describe names repo and license', () => {
  const line = describe(INDEX[0]);
  assert.match(line, /mattpocock\/skills/);
  assert.match(line, /MIT/);
});

test('target dir is under skills/Claude', () => {
  const dir = defaultTargetDir('/home/x/.config/opencode', INDEX[0]);
  assert.match(dir.replace(/\\/g, '/'), /skills\/Claude\/grill-me$/);
});
