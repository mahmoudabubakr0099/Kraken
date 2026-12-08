// skill-install: enable one of the catalogued skills from the reel library.
//
// The library (272 skills, 131 MB) is deliberately not vendored. This module
// works from a small index (data/skill-index.json) and, when the local library
// is absent, clones just the one source repo it needs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function loadIndex(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(doc.skills)) throw new Error(`${file}: no skills array`);
  return doc.skills;
}

/** Exact id first, then a unique substring. Returns {match} or {error, candidates}. */
export function findSkill(skills, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { error: 'empty query' };
  const exact = skills.filter((s) => String(s.id).toLowerCase() === q);
  if (exact.length === 1) return { match: exact[0] };
  if (exact.length > 1) {
    const byRepo = exact.map((s) => `${s.repo}:${s.id}`);
    return { error: `"${query}" exists in ${exact.length} repos`, candidates: byRepo };
  }
  const partial = skills.filter((s) => String(s.id).toLowerCase().includes(q));
  if (partial.length === 1) return { match: partial[0] };
  if (partial.length > 1) {
    return { error: `"${query}" matches ${partial.length} skills`, candidates: partial.map((s) => `${s.repo}:${s.id}`) };
  }
  return { error: `no skill named "${query}"` };
}

export function describe(skill) {
  const desc = (skill.description || '').replace(/\s+/g, ' ').slice(0, 100);
  return `${skill.id}  (${skill.repo}, ${skill.license || 'no license'})  ${desc}`;
}

/** Where the skill source can be read from right now: local library or a clone. */
export function sourceDir(skill, { configDir, libraryDir }) {
  const local = path.join(libraryDir || path.join(configDir, 'skill-library'), skill.path);
  if (fs.existsSync(path.join(local, 'SKILL.md'))) return { dir: local, cloned: false };
  return { dir: null, cloned: false, needsClone: true };
}

export function cloneCommand(skill, dest) {
  // Shallow clone of the single repo; --filter keeps it small where supported.
  return {
    cmd: 'git',
    args: ['clone', '--depth', '1', '--filter=blob:none', `https://github.com/${skill.repo}.git`, dest],
  };
}

export function defaultTargetDir(configDir, skill) {
  return path.join(configDir, 'skills', 'Claude', skill.id);
}

export function scratchDir(skill) {
  return path.join(os.tmpdir(), `kraken-skill-${String(skill.id).replace(/[^a-zA-Z0-9._-]/g, '_')}`);
}
