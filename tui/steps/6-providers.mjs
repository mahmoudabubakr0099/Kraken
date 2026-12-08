// Step 6 - providers: collect keys (masked prompt or env/store), persist every
// env-provided key to the restricted secrets store, then probe EXACTLY what
// step 5 rendered into opencode.jsonc: GET <baseURL>/models for catalog
// reachability and a one-token POST <baseURL>/chat/completions per provider.
// Zero-cost requests only; keys and header values are never logged.
import fs from 'node:fs';
import path from 'node:path';
import { setKey, saveStore, secretFor, secretStoreName } from '../core/secrets.mjs';
import { recordAction, recordCheck, scrubSecrets } from './_common.mjs';

export const id = 'providers';
export const num = 6;
export const title = 'Free providers';
export const explain =
  'Collect provider keys (masked), store them restricted, and probe /models + one-token chat/completions.';

export const readOnly = false;

const PROVIDERS = [
  { id: 'tokenrouter', label: 'TokenRouter', baseURL: 'https://api.tokenrouter.com/v1', envHint: 'KRAKEN_TOKENROUTER_KEY' },
  { id: 'openrouter', label: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', envHint: 'KRAKEN_OPENROUTER_KEY' },
  { id: 'deepai-free', label: 'DeepAI Code', baseURL: 'https://api.deepai.org/deepai_code', envHint: 'KRAKEN_DEEPAI_KEY' },
  { id: 'freepi', label: 'free-pi', baseURL: 'https://api.freepi.ai/v1', envHint: 'KRAKEN_FREEPI_KEY' },
  { id: 'freellmapi', label: 'FreeLLMAPI', baseURL: 'http://127.0.0.1:31416/v1', envHint: 'KRAKEN_FREELMAPI_KEY' },
];

function knownProvider(id) {
  return PROVIDERS.find((provider) => provider.id === id) || null;
}

function stripSlash(baseURL) {
  return String(baseURL || '').replace(/\/+$/, '');
}

/**
 * baseURL already carries its version segment (/v1, /deepai_code, ...), so the
 * catalog lives at exactly <baseURL>/models - never a guessed /v1 in between.
 */
export function modelsUrl(baseURL) {
  return `${stripSlash(baseURL)}/models`;
}

/** baseURL + /chat/completions (the baseURL already carries its version segment). */
export function chatUrl(baseURL) {
  return `${stripSlash(baseURL)}/chat/completions`;
}

/** Human classification for a failed probe HTTP status. */
export function classifyStatus(status) {
  if (status === 401 || status === 403) return 'invalid or expired key';
  if (status === 404) return 'model or endpoint not found';
  if (status === 429) return 'rate limited';
  if (typeof status === 'number' && status >= 500) return 'provider unavailable';
  return null;
}

function keyFor(ctx, provider) {
  const key = secretFor(provider.id, { env: ctx.env, store: ctx.secrets });
  if (key && ctx.secretValues) ctx.secretValues.set(provider.id, key);
  return key;
}

async function collectInteractive(ctx) {
  const collected = [];
  for (const provider of PROVIDERS) {
    if (keyFor(ctx, provider)) continue;
    if (!ctx.interactive || !ctx.prompt) continue;
    const choice = await ctx.prompt.select({
      title: `${provider.label}: no key found (${provider.envHint})`,
      options: [{ label: 'Skip' }, { label: 'Enter key (input hidden)' }],
    });
    if (choice.cancelled || choice.index === 0) continue;
    const value = await ctx.prompt.password({ message: `${provider.label} key:` });
    if (value) {
      collected.push({ provider, value });
      if (ctx.secretValues) ctx.secretValues.set(provider.id, value);
    }
  }
  return collected;
}

/**
 * Persist interactive keys AND every key that came from the environment, so
 * <configDir>/state/secrets/providers.json is complete after an --yes install.
 * The file is written 600 + ACL-restricted; values never reach an action.
 */
function persist(ctx, collected) {
  const entries = new Map();
  for (const { provider, value } of collected) entries.set(provider.id, value);
  for (const provider of PROVIDERS) {
    const value = secretFor(provider.id, { env: ctx.env });
    if (value) entries.set(provider.id, value);
  }
  if (entries.size === 0) return null;
  for (const [providerId, value] of entries) {
    setKey(ctx.secrets, secretStoreName(providerId), value);
    if (ctx.secretValues) ctx.secretValues.set(providerId, value);
  }
  const res = saveStore(ctx.secrets, { configDir: ctx.configDir, restrictOpts: ctx.restrictOpts || {} });
  recordAction(ctx.step, {
    type: 'write',
    path: res.path,
    status: 'ok',
    detail: `secrets store saved (${entries.size} key(s), restricted: ${res.restricted ? res.restricted.ok : 'unknown'})`,
  });
  return res;
}

/**
 * Read the provider blocks step 5 rendered into <configDir>/opencode.jsonc and
 * return exactly what is configured: baseURL, apiKey, headers and the first
 * model id. Missing baseURL falls back to the provider's documented endpoint.
 */
export function configuredProviders(ctx) {
  const file = path.join(ctx.configDir, 'opencode.jsonc');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const blocks = parsed.providers || parsed.provider || {};
  const out = [];
  for (const [providerId, block] of Object.entries(blocks)) {
    const settings = (block && block.settings) || {};
    const known = knownProvider(providerId);
    const baseURL = stripSlash(settings.baseURL || (known && known.baseURL) || '');
    if (!baseURL) continue;
    const apiKey = typeof settings.apiKey === 'string' ? settings.apiKey : null;
    const headers = block && block.headers && typeof block.headers === 'object' ? { ...block.headers } : {};
    const modelIds = Object.keys((block && block.models) || {});
    const firstId = modelIds[0] || null;
    const firstModel = firstId ? block.models[firstId] : null;
    // The id sent to the API is modelID when the block declares one
    // (openrouter "free" -> "openrouter/free"), otherwise the models key.
    const model = firstModel && typeof firstModel.modelID === 'string' && firstModel.modelID
      ? firstModel.modelID
      : firstId;
    out.push({ id: providerId, label: (block && block.name) || (known && known.label) || providerId, baseURL, apiKey, headers, model });
  }
  return out;
}

function requestHeaders(entry, kind) {
  const headers = { ...entry.headers };
  if (entry.apiKey && !headers.Authorization && !headers['Api-Key']) headers.Authorization = `Bearer ${entry.apiKey}`;
  if (kind === 'chat') headers['Content-Type'] = 'application/json';
  return headers;
}

/** Scrub anything key-shaped out of a response body head (<= 200 chars). */
export function scrubBodyHead(text, ctx = {}) {
  let out = scrubSecrets(String(text || ''), ctx);
  out = out
    .replace(/\bsk-or-v1-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bfreellmapi-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 200 ? `${out.slice(0, 200)}...` : out;
}

async function probe(ctx, entry, kind) {
  const url = kind === 'chat' ? chatUrl(entry.baseURL) : modelsUrl(entry.baseURL);
  const timeout = kind === 'chat' ? ctx.chatTimeoutMs || 8000 : ctx.probeTimeoutMs || 5000;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const init = { method: kind === 'chat' ? 'POST' : 'GET', headers: requestHeaders(entry, kind) };
  if (kind === 'chat') {
    init.body = JSON.stringify({
      model: entry.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    });
  }
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) });
    const text = await res.text().catch(() => '');
    return { ok: Boolean(res.ok), status: res.status, url, bodyHead: scrubBodyHead(text, ctx) };
  } catch (err) {
    return { ok: false, status: null, url, bodyHead: '', error: err };
  }
}

function failureReason(result) {
  if (result.status === null) {
    const code = (result.error && result.error.cause && result.error.cause.code) || (result.error && result.error.name) || 'network error';
    return `provider unavailable (${code})`;
  }
  const classification = classifyStatus(result.status);
  return classification ? `${classification} (HTTP ${result.status})` : `HTTP ${result.status}`;
}

export async function plan(ctx) {
  let configured = 0;
  for (const provider of PROVIDERS) {
    const key = keyFor(ctx, provider);
    if (!key) {
      recordAction(ctx.step, {
        type: 'probe',
        path: provider.id,
        status: 'skipped',
        detail: `no key (${provider.envHint})`,
      });
      continue;
    }
    configured += 1;
    recordAction(ctx.step, {
      type: 'probe',
      path: modelsUrl(provider.baseURL),
      status: 'would-do',
      detail: `GET ${modelsUrl(provider.baseURL)} (5s) + POST ${chatUrl(provider.baseURL)} one-token chat (8s)`,
    });
  }
  return {
    status: configured > 0 ? 'would-do' : 'skipped',
    reason: configured > 0 ? `${configured} provider(s) would be probed` : 'no provider keys available',
  };
}

export async function apply(ctx) {
  const collected = await collectInteractive(ctx);
  persist(ctx, collected);

  const entries = configuredProviders(ctx);
  const configured = entries.length;
  let chatFailed = 0;
  const failedProviders = [];

  // A key with no rendered block means step 5 and step 6 disagree: probe
  // nothing silently, record a failed (non-fatal) check instead.
  const renderedIds = new Set(entries.map((entry) => entry.id));
  for (const provider of PROVIDERS) {
    const key = keyFor(ctx, provider);
    if (!key || renderedIds.has(provider.id)) continue;
    recordCheck(ctx, ctx.step, {
      name: `${provider.id} rendered provider block`,
      command: `providers.${provider.id} in opencode.jsonc`,
      exitCode: null,
      status: 'fail',
      reason: 'a key is configured but opencode.jsonc has no rendered block for this provider',
      outputHead: null,
    });
    chatFailed += 1;
    failedProviders.push(`${provider.id}: no rendered provider block`);
  }

  for (const entry of entries) {
    if (!entry.model) {
      recordCheck(ctx, ctx.step, {
        name: `${entry.id} chat/completions`,
        command: `POST ${chatUrl(entry.baseURL)}`,
        exitCode: null,
        status: 'fail',
        reason: 'no model configured for this provider',
        outputHead: null,
      });
      chatFailed += 1;
      failedProviders.push(`${entry.id}: no model configured`);
      continue;
    }
    if (entry.apiKey && ctx.secretValues) ctx.secretValues.set(entry.id, entry.apiKey);

    const catalog = await probe(ctx, entry, 'models');
    recordCheck(ctx, ctx.step, {
      name: `${entry.id} /models`,
      command: `GET ${catalog.url}`,
      exitCode: catalog.status,
      status: catalog.ok ? 'pass' : 'fail',
      reason: catalog.ok ? null : failureReason(catalog),
      outputHead: catalog.bodyHead || (catalog.ok ? 'models endpoint reachable' : null),
    });

    const chat = await probe(ctx, entry, 'chat');
    recordCheck(ctx, ctx.step, {
      name: `${entry.id} chat/completions`,
      command: `POST ${chat.url}`,
      exitCode: chat.status,
      status: chat.ok ? 'pass' : 'fail',
      reason: chat.ok ? null : failureReason(chat),
      outputHead: chat.bodyHead || null,
    });
    recordAction(ctx.step, {
      type: 'probe',
      path: chat.url,
      status: chat.ok ? 'ok' : 'failed',
      detail: chat.ok ? 'one-token chat call passed' : failureReason(chat),
    });
    if (!chat.ok) {
      chatFailed += 1;
      failedProviders.push(`${entry.id}: ${failureReason(chat)}`);
    }
  }

  if (chatFailed > 0) {
    return {
      status: 'failed',
      reason: `${chatFailed} provider chat probe(s) failed: ${failedProviders.join('; ')}`,
      fatal: false,
    };
  }
  if (configured === 0) return { status: 'skipped', reason: 'no provider keys available', fatal: false };
  return { status: 'ok', reason: `${configured} provider(s) answered the one-token chat call`, fatal: false };
}
