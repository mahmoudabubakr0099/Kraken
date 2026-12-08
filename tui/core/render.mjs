// Token rendering with per-context escaping.
//
// Templates contain {{TOKEN}} or {{SECRET:name}} placeholders. Unknown or
// unresolved tokens are a hard error (fail closed) so a half-rendered config
// can never be written to disk.
//
// Escaping matters: values are inserted into JSON strings, so JSON templates
// must use renderJsonTemplate() which JSON-escapes every value.

export class RenderError extends Error {
  constructor(token) {
    super(`unresolved template token: {{${token}}}`);
    this.name = 'RenderError';
    this.token = token;
  }
}

const TOKEN_RE = /\{\{([A-Za-z0-9_]+)(?::([A-Za-z0-9_.-]+))?\}\}/g;

function lookup(token, secret, vars) {
  if (token === 'SECRET') {
    const secrets = vars.secrets || {};
    const value = secrets[secret];
    if (value === undefined || value === null || value === '') throw new RenderError(`SECRET:${secret}`);
    return value;
  }
  if (secret !== undefined) throw new RenderError(`${token}:${secret}`);
  const value = vars[token];
  if (value === undefined || value === null) throw new RenderError(token);
  return value;
}

function renderWith(text, vars, escape) {
  if (typeof text !== 'string') throw new TypeError('render: text must be a string');
  return text.replace(TOKEN_RE, (_match, token, secret) => {
    const value = lookup(token, secret, vars);
    return escape(String(value));
  });
}

/** Render a plain-text template. Values are inserted verbatim. */
export function renderText(text, vars = {}) {
  return renderWith(text, vars, (v) => v);
}

/**
 * Render a JSONC template. Values are escaped for a JSON string context:
 * JSON.stringify(value).slice(1, -1), i.e. quotes and backslashes are escaped
 * but the surrounding quotes are kept in the template.
 */
export function renderJsonTemplate(text, vars = {}) {
  return renderWith(text, vars, (v) => JSON.stringify(v).slice(1, -1));
}

/** Tokens left in a rendered string (defense in depth before writing). */
export function findUnresolvedTokens(text) {
  const out = [];
  if (typeof text !== 'string') return out;
  for (const m of text.matchAll(TOKEN_RE)) out.push(m[0]);
  return out;
}

/** Throw when a rendered document still contains any {{TOKEN}}. */
export function assertFullyRendered(text) {
  const left = findUnresolvedTokens(text);
  if (left.length > 0) throw new RenderError(left[0].slice(2, -2));
  return true;
}
