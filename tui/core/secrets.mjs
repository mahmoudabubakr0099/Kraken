// Secrets store + literal scanning.
//
// On-disk schema (learned from the live harness, values never copied):
//   <configDir>/state/secrets/providers.json
//   { "version": 1,
//     "providers": {
//       "<name>": { "key"|"token": "...", "baseURL": "...", "fingerprint": "...",
//                   "addedAt": "...", "source": "...", "note": "..." } } }
// Existing entries keep their field names ("key" for deepai, "token" for
// freepi/freellmapi). Values are never logged or returned by redact().
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, setRestricted } from './fsx.mjs';

export const REDACTED = '[REDACTED]';

/** Always-safe replacement for a secret value. */
export function redact(_value) {
  return REDACTED;
}

export function storePath(configDir) {
  return path.join(configDir, 'state', 'secrets', 'providers.json');
}

/** Load the store. Missing file -> empty store. Never includes values in errors. */
export function loadStore(configDir) {
  const file = storePath(configDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { version: 1, providers: {} };
    throw new Error(`secrets store unreadable: ${file}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`secrets store is not valid JSON: ${file}`);
  }
  if (!data || typeof data !== 'object') throw new Error(`secrets store has invalid shape: ${file}`);
  if (!data.providers || typeof data.providers !== 'object') data.providers = {};
  if (!data.version) data.version = 1;
  return data;
}

/** Read a provider key/token from the store (either field name). */
export function getKey(store, name) {
  const entry = store && store.providers ? store.providers[name] : undefined;
  if (!entry) return null;
  if (typeof entry.key === 'string' && entry.key) return entry.key;
  if (typeof entry.token === 'string' && entry.token) return entry.token;
  return null;
}

/** Set a key, preserving the entry's existing field name and metadata. */
export function setKey(store, name, value) {
  if (!store.providers) store.providers = {};
  const entry = store.providers[name] || {};
  const field = entry.token !== undefined && entry.key === undefined ? 'token' : 'key';
  entry[field] = value;
  store.providers[name] = entry;
  return store;
}

/**
 * Persist the store atomically with restricted permissions.
 * Returns { path, restricted } and never echoes values.
 */
export function saveStore(store, opts = {}) {
  if (!opts.configDir) throw new Error('saveStore: configDir is required');
  const file = storePath(opts.configDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  const restricted = setRestricted(file, opts.restrictOpts || {});
  return { path: file, restricted };
}

/**
 * Provider-specific env spellings accepted in addition to the generic
 * KRAKEN_<NAME>_KEY / <NAME>_API_KEY / ... convention. FreeLLMAPI ships as
 * both "freellmapi" and "freelmapi" in the wild (README/help use the single-L
 * spelling), so every documented variant resolves the same key.
 */
export const ENV_ALIASES = Object.freeze({
  freellmapi: ['KRAKEN_FREELMAPI_KEY', 'KRAKEN_FREELLMAPI_KEY', 'FREELMAPI_KEY', 'FREELLMAPI_KEY'],
});

/**
 * Resolve a key by name: provider aliases first, then KRAKEN_<NAME>_KEY,
 * KRAKEN_<NAME>_TOKEN, <NAME>_API_KEY, <NAME>_TOKEN (uppercase,
 * non-alphanumeric -> '_'), then the secrets store.
 * Returns the value string or null. Callers must never print the result.
 */
export function resolveKey(name, opts = {}) {
  const env = opts.env || process.env;
  const norm = String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const aliases = ENV_ALIASES[name] || ENV_ALIASES[norm.toLowerCase()] || [];
  for (const candidate of [
    ...aliases,
    `KRAKEN_${norm}_KEY`,
    `KRAKEN_${norm}_TOKEN`,
    `${norm}_API_KEY`,
    `${norm}_TOKEN`,
  ]) {
    const value = env[candidate];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  if (opts.store) return getKey(opts.store, name);
  return null;
}

/**
 * Template secret id -> secrets-store provider name.
 * The vendored template speaks provider ids from opencode.jsonc
 * ({{SECRET:deepai-free}}), while the store is keyed by the harness provider
 * names (providers.deepai). Unknown ids are a hard error.
 */
export const SECRET_PROVIDER_ALIASES = Object.freeze({
  'deepai-free': 'deepai',
  deepai: 'deepai',
  freepi: 'freepi',
  freellmapi: 'freellmapi',
  tokenrouter: 'tokenrouter',
  openrouter: 'openrouter',
});

/** Canonical store name for a template secret id (throws when unknown). */
export function secretStoreName(name) {
  const mapped = SECRET_PROVIDER_ALIASES[name];
  if (!mapped) throw new Error(`unknown secret provider: ${name}`);
  return mapped;
}

/** Resolve a template secret id ({SECRET:name}) from env or the store. */
export function secretFor(name, opts = {}) {
  const storeName = secretStoreName(name);
  return resolveKey(storeName, opts);
}

// ---------------------------------------------------------------------------
// Secret-literal scanning
// ---------------------------------------------------------------------------

export const SECRET_PATTERNS = ['sk-or-v1', 'sk-', 'jwt', 'freellmapi', 'uuid', 'assignment'];

const PATTERNS = [
  { name: 'sk-or-v1', re: /\bsk-or-v1-[A-Za-z0-9_-]{16,}/g },
  { name: 'sk-', re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'freellmapi', re: /\bfreellmapi-[A-Za-z0-9_-]{8,}/g },
  {
    name: 'uuid',
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  },
];

const ASSIGNMENT_RE =
  /(?:api[_-]?key|apikey|token|secret|password)\s*[:=]\s*["'`]([A-Za-z0-9_./+=-]{20,})["'`]/gi;

const PLACEHOLDER_RE =
  /^(?:\{\{.*\}\}|<[^>]*>|\[REDACTED\]|\[redacted[^\]]*\]|your[-_ ]?(?:api[-_ ]?)?key[-_ ]?here|your[-_ ]?api[-_ ]?key|changeme|change[-_ ]?me|placeholder|example|redacted|xxx+|\*+|\.{3})$/i;

function isPlaceholder(value) {
  if (!value) return true;
  if (value.includes('{{') || value.includes('<') || value.includes('>')) return true;
  return PLACEHOLDER_RE.test(value.trim());
}

function looksHighEntropy(value) {
  if (value.length < 20) return false;
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('http') || value.startsWith('/')) return false;
  if (/^[a-z0-9-]+$/i.test(value) && !/[0-9]/.test(value)) return false;
  return true;
}

/**
 * Scan text for secret literals. Returns [{ pattern, index, length }] with the
 * pattern name only -- matched values are never returned.
 * Placeholders such as {{SECRET:x}}, 'your-key-here', 'changeme' and
 * '<redacted>' are ignored.
 */
export function secretLiteralScan(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  // Blank out template placeholders while keeping offsets stable.
  const masked = text.replace(/\{\{[^}]*\}\}/g, (m) => ' '.repeat(m.length));
  const hits = [];
  const seen = new Set();
  const add = (pattern, index, length) => {
    const key = `${pattern}:${index}:${length}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ pattern, index, length });
  };
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of masked.matchAll(re)) add(name, m.index, m[0].length);
  }
  ASSIGNMENT_RE.lastIndex = 0;
  for (const m of masked.matchAll(ASSIGNMENT_RE)) {
    const value = m[1];
    if (isPlaceholder(value)) continue;
    if (!looksHighEntropy(value)) continue;
    add('assignment', m.index + m[0].indexOf(value), value.length);
  }
  return hits.sort((a, b) => a.index - b.index);
}

/** True when text contains at least one secret literal. */
export function hasSecretLiteral(text) {
  return secretLiteralScan(text).length > 0;
}
