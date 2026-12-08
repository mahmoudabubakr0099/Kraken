// Rollback planning and application from an install report.
import fs from 'node:fs';
import path from 'node:path';
import { sha256File, isFile } from './fsx.mjs';

/**
 * Build a rollback plan from a report.
 *   write action with backupPath -> restore that backup
 *   write action without backup -> delete the installer-created file
 * Deduplicated by path (last action wins), sorted by path.
 * Returns [{ path, backupPath, sha256Before, action: 'restore'|'delete' }].
 */
export function planRollback(report) {
  if (!report || !Array.isArray(report.steps)) throw new Error('planRollback: invalid report');
  const byPath = new Map();
  for (const step of report.steps) {
    for (const action of step.actions || []) {
      if (action.type !== 'write' || !action.path) continue;
      if (action.backupPath) {
        byPath.set(action.path, {
          path: action.path,
          backupPath: action.backupPath,
          // sha256Before is the hash of the file that existed before the
          // install (action.sha256 is the hash of the NEW content and must
          // never be used for the restore comparison).
          sha256Before: action.sha256Before ?? null,
          action: 'restore',
        });
      } else {
        byPath.set(action.path, {
          path: action.path,
          backupPath: null,
          sha256Before: null,
          action: 'delete',
        });
      }
    }
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Apply a rollback plan.
 * Restores backups (verifying sha256 against the recorded pre-install hash)
 * and deletes installer-created files.
 * Returns { restored: [path], deleted: [path],
 *           mismatches: [{ path, expected, actual }] }.
 */
export function applyRollback(plan) {
  if (!Array.isArray(plan)) throw new Error('applyRollback: plan must be an array');
  const restored = [];
  const deleted = [];
  const mismatches = [];
  for (const item of plan) {
    if (!item || !item.path) continue;
    if (item.action === 'restore') {
      if (!item.backupPath || !isFile(item.backupPath)) {
        mismatches.push({ path: item.path, expected: item.sha256Before, actual: null });
        continue;
      }
      fs.mkdirSync(path.dirname(item.path), { recursive: true });
      fs.copyFileSync(item.backupPath, item.path);
      restored.push(item.path);
      const actual = sha256File(item.path);
      if (item.sha256Before && actual !== item.sha256Before) {
        mismatches.push({ path: item.path, expected: item.sha256Before, actual });
      }
    } else if (item.action === 'delete') {
      try {
        fs.rmSync(item.path, { force: true });
        deleted.push(item.path);
      } catch {
        mismatches.push({ path: item.path, expected: null, actual: 'undeletable' });
      }
    }
  }
  return { restored, deleted, mismatches };
}
