// Minimal JSONC support: strip // and /* */ comments outside strings, then
// optionally drop trailing commas before JSON.parse.
//
// This is deliberately a small scanner, not a YAML/JSON5 parser: installer
// configs only need comments removed, and the rendered template is strict
// JSON to begin with.

/**
 * Remove // line comments and /* block comments *\/ from JSONC text.
 * Comment markers inside JSON strings are preserved verbatim.
 */
export function stripJsonComments(text) {
  if (typeof text !== 'string') throw new TypeError('stripJsonComments: text must be a string');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1; // consume the closing '/'
      continue;
    }
    out += ch;
  }
  return out;
}

/** Remove trailing commas before ] or } (outside strings). */
export function stripTrailingCommas(text) {
  if (typeof text !== 'string') throw new TypeError('stripTrailingCommas: text must be a string');
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === ']' || text[j] === '}') continue; // drop the comma
    }
    out += ch;
  }
  return out;
}

/**
 * Parse JSONC text. Throws SyntaxError with the underlying JSON message when
 * the document is still invalid after comment/trailing-comma removal.
 */
export function parseJsonc(text) {
  const cleaned = stripTrailingCommas(stripJsonComments(text));
  return JSON.parse(cleaned);
}

/** Validate JSONC without returning the parsed value (throws on invalid). */
export function assertJsonc(text) {
  parseJsonc(text);
  return true;
}
