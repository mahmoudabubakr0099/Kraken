import fs from 'node:fs';
import path from 'node:path';

const cache = new Map();
const TTL_MS = 60000;

function readHead(gitDir) {
  const headFile = path.join(gitDir, 'HEAD');
  const head = fs.readFileSync(headFile, 'utf8').trim();

  if (!head.startsWith('ref:')) {
    return { branch: '(detached)', sha: head.slice(0, 7) };
  }

  const ref = head.slice(4).trim();
  let sha = null;
  try {
    sha = fs.readFileSync(path.join(gitDir, ref), 'utf8').trim();
  } catch {
    sha = null;
  }

  return {
    branch: ref.replace(/^refs\/heads\//, ''),
    sha: sha ? sha.slice(0, 7) : null,
  };
}

function resolveGitDir(dir) {
  const gitPath = path.join(dir, '.git');
  const stat = fs.statSync(gitPath);

  if (stat.isDirectory()) return gitPath;

  // Worktrees and submodules store a pointer file: "gitdir: <path>".
  const match = fs.readFileSync(gitPath, 'utf8').match(/gitdir:\s*(.+)/);
  return match ? path.resolve(dir, match[1].trim()) : null;
}

function readPackageName(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg.name || null;
  } catch {
    return null;
  }
}

/**
 * Git + package metadata for a compose working directory. Purely cosmetic:
 * the dashboard never writes to the repo.
 */
export function repoInfo(dir) {
  if (!dir) return null;

  const key = dir.toLowerCase();
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.value;

  let value = null;
  try {
    const gitDir = resolveGitDir(dir);
    if (gitDir) {
      value = { ...readHead(gitDir), packageName: readPackageName(dir) };
    }
  } catch {
    value = null;
  }

  cache.set(key, { at: Date.now(), value });
  return value;
}
