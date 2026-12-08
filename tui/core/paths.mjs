// Cross-platform path resolution for the Kraken installer.
// Pure Node stdlib. All functions accept injectable inputs so they can be
// tested without touching the real user environment.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repository root (the checkout that contains tui/, tools/, vendor/). */
export function repoRoot() {
  return path.resolve(HERE, '..', '..');
}

/**
 * User home directory.
 * Precedence: KRAKEN_HOME_OVERRIDE, then USERPROFILE on win32 / HOME elsewhere.
 */
export function home(env = process.env, platform = process.platform) {
  const override = env.KRAKEN_HOME_OVERRIDE;
  if (override) return override;
  const native = platform === 'win32' ? env.USERPROFILE : env.HOME;
  return native || os.homedir();
}

/**
 * OpenCode config directory.
 * opts.home (sandbox) wins, then OPENCODE_CONFIG_DIR, then <home>/.config/opencode.
 */
export function configDir(opts = {}, env = process.env, platform = process.platform) {
  if (opts.home) return path.join(opts.home, '.config', 'opencode');
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR;
  return path.join(home(env, platform), '.config', 'opencode');
}

/** Hermes Agent home: %LOCALAPPDATA%/hermes on Windows, ~/.hermes elsewhere. */
export function hermesDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home(env, platform), 'AppData', 'Local');
    return path.join(local, 'hermes');
  }
  return path.join(home(env, platform), '.hermes');
}

/** Vendored harness tree (read-only copy shipped by this installer). */
export function vendorDir() {
  return path.join(repoRoot(), 'vendor', 'harness');
}

/** Vendored templates (opencode.jsonc.template etc.). */
export function templatesDir() {
  return path.join(repoRoot(), 'vendor', 'templates');
}

/**
 * Expand a leading '~' back to the given home directory (reports store paths
 * tilde-normalized). Non-tilde paths pass through unchanged.
 */
export function expandTilde(p, homePath = home()) {
  if (typeof p !== 'string') return p;
  if (p === '~') return homePath;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homePath, p.slice(2));
  return p;
}

/**
 * Convert an absolute path under the user home into '~/...' form.
 * Used for manifest origins and evidence so the username never lands in
 * repo files. Slashes are normalized to '/'. Already-tilde paths pass through.
 */
export function normalizeTildes(p, homePath = home()) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return p.replace(/\\/g, '/');
  const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const target = norm(p);
  const base = norm(homePath);
  const caseFold = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
  const t = caseFold(target);
  const b = caseFold(base);
  if (t === b) return '~';
  if (t.startsWith(b + '/')) return '~' + target.slice(base.length);
  return target;
}
