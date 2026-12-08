import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Kraken router: pick the model, watch the limit, fail over, record the truth.
//
// The harness now has several free surfaces that behave nothing alike:
//   freepi        OpenAI-compatible /v1 on a bearer JWT, daily dollar cap,
//                 ONE request at a time (learned from its 429 text)
//   deepai-free   OpenAI-compatible shape on the DeepAI Code lane, `Api-Key`
//                 header, zero-cost models, no published rate limit
//   freellmapi    a local router on 127.0.0.1 that fans out to dozens of
//                 providers and reports its own health
//   tokenrouter / openrouter  keys already in opencode.jsonc, limits unknown
//
// This plugin does not pretend to know a limit it has not read. Unknown is
// reported as null. Health is probed live, cached, and injected into every
// session (normal and factory) so the choice is made from evidence.

const CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode")
const STATE = path.join(CONFIG, "state")
const SECRETS = path.join(STATE, "secrets", "providers.json")
const LIMITS = path.join(STATE, "router-limits.json")
const POLICY = path.join(STATE, "router-policy.json")
const EVENTS = path.join(STATE, "router-events.jsonl")
const DEEPAI_CATALOG = path.join(STATE, "deepai-catalog.json")
const FREEPI_CATALOG = path.join(STATE, "freepi-models.json")
const FREELMAPI_CATALOG = path.join(STATE, "freellmapi-models.json")

const FREEPI_BASE = "https://api.freepi.ai/v1"
const DEEPAI_BASE = "https://api.deepai.org/deepai_code"
const DEEPAI_LANE = process.env.DEEPAI_CODE_LANE || "9"
const FREEPI_CLIENT = "0.6.30"
const FREELM_BASE = process.env.FREELMAPI_BASE || "http://127.0.0.1:31416/v1"

function now() { return new Date().toISOString() }
function today() { return new Date().toISOString().slice(0, 10) }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n")
}
function appendEvent(e) {
  try {
    fs.mkdirSync(path.dirname(EVENTS), { recursive: true })
    fs.appendFileSync(EVENTS, JSON.stringify(e) + "\n")
  } catch {}
}

function secrets() { return readJson(SECRETS, { providers: {} }).providers || {} }
function freepiToken() { return process.env.FREEPI_TOKEN || secrets().freepi?.token || null }
function deepaiKey() { return process.env.DEEPAI_API_KEY || secrets().deepai?.key || null }
function freelmKey() { return process.env.FREELMAPI_KEY || secrets().freellmapi?.token || null }

const DEFAULT_POLICY = {
  version: 3,
  note: "Ordered preferences per task class. The router walks the list, skips anything unhealthy or out of quota, and falls back to any healthy model.",
  classes: {
    // FreeLLMAPI sits late in each list: it is a router itself, so it is the
    // right place to end up when the direct providers are saturated, not the
    // path to take first.
    reasoning: ["deepai-free/claude-haiku-5-5", "freepi/glm-5.3-flash", "deepai-free/gpt-6-luna", "freepi/deepseek-v4.1-flash", "deepai-free/deepseek-v4.1-flash", "freellmapi/auto:smart"],
    coding: ["freepi/deepseek-v4.1-flash", "deepai-free/deepseek-v4.1-flash", "freepi/glm-5.3-flash", "deepai-free/qwen-3.8-flash", "freepi/solar-mini-4", "freellmapi/deepseek-v4-flash", "freellmapi/auto:smart"],
    cheap: ["freepi/ling-3.0-flash", "freepi/hy4-flash", "deepai-free/glm-5.3-flash", "freepi/particle", "freellmapi/auto:fast"],
    vision: ["deepai-free/qwen-3.8-flash", "deepai-free/glm-5.3-flash", "deepai-free/deepseek-v4.1-flash", "freellmapi/auto:smart"],
    long: ["freepi/particle", "freepi/glm-5.3-flash", "deepai-free/glm-5.3-flash", "freellmapi/nemotron-3.5-lightning", "freellmapi/deepseek-v4-flash"],
  },
}
function policy() {
  const p = readJson(POLICY, null)
  // A policy file written by an older router is missing providers that have
  // since been added; upgrade it in place (keeping a copy) instead of silently
  // routing as if FreeLLMAPI did not exist.
  if (p && p.classes && p.version === DEFAULT_POLICY.version) return p
  if (p && p.classes) {
    try { fs.copyFileSync(POLICY, POLICY.replace(/\.json$/, `.v${p.version || 0}.json`)) } catch {}
  }
  try { writeJson(POLICY, DEFAULT_POLICY) } catch {}
  return DEFAULT_POLICY
}

function modelIndex() {
  const out = {}
  for (const m of readJson(DEEPAI_CATALOG, {}).models || []) {
    if (str(m.theosPerRequest) !== "0" || m.premier) continue
    out[`deepai-free/${m.id}`] = { provider: "deepai-free", id: m.id, name: m.name, ctx: m.contextWindow || 320000, reasoning: !!m.reasoning, vision: (m.input || []).includes("image") }
  }
  for (const m of readJson(FREEPI_CATALOG, {}).models || []) {
    if (!["free", "free_unlimited"].includes(m.access)) continue
    out[`freepi/${m.id}`] = { provider: "freepi", id: m.id, name: m.name, ctx: 420000, reasoning: true, vision: false, access: m.access }
  }
  // FreeLLMAPI fronts hundreds of upstream models, so only its router aliases
  // and the curated names are addressable from here.
  const FREELM_CURATED = {
    "auto": 200000, "auto:fast": 128000, "auto:smart": 200000,
    "deepseek-v4-flash": 800000, "nemotron-3.5-lightning": 838860,
    "nemotron-3.5-super-vl": 800000, "nemotron-3-ultra-550b": 800000,
    "qwen3.8-27b": 209600, "qwen3.7-flash": 209715,
    "gemma-4-31b": 209715, "gpt-oss-120b": 104857, "llama-3.3-70b": 104857,
  }
  const fl = readJson(FREELMAPI_CATALOG, {})
  const byId = Object.fromEntries((fl.models || []).map((m) => [m.id, m]))
  for (const [id, ctx] of Object.entries(FREELM_CURATED)) {
    const row = byId[id] || {}
    out[`freellmapi/${id}`] = {
      provider: "freellmapi", id, name: row.name || id,
      ctx: row.context_window || row.context_length || ctx,
      reasoning: false, vision: false, via: "local router",
    }
  }
  return out
}
function str(v) { return v === undefined || v === null ? "" : String(v) }

async function withTimeout(ms, fn) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), ms)
  try { return await fn(c.signal) } finally { clearTimeout(t) }
}

async function probeFreepi() {
  const token = freepiToken()
  if (!token) return { status: "unconfigured", hint: "no JWT; run free-pi-cli once to sign in" }
  const res = await withTimeout(20000, (signal) => fetch("https://api.freepi.ai/me/stats", {
    headers: { Authorization: `Bearer ${token}`, "x-client-version": FREEPI_CLIENT }, signal,
  }))
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return { status: "degraded", code: res.status, error: body.error || body.message || null }
  return {
    status: "ok",
    tier: body.tier,
    capUSD: body.cap_usd_today,
    spentUSD: body.spent_usd_today,
    remainingUSD: body.remaining_usd_today,
    creditUSD: body.credit_usd,
    limits: { concurrency: 1, note: "backend returns 'one request at a time' when pressed" },
  }
}

async function probeDeepAI() {
  const key = deepaiKey()
  if (!key) return { status: "unconfigured", hint: "no key; deepai_configure" }
  const res = await withTimeout(20000, (signal) => fetch("https://api.deepai.org/get_usage_summary", {
    headers: { "Api-Key": key }, signal,
  }))
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return { status: "degraded", code: res.status, error: body.status || body.err || null }
  const free = modelIndex()
  return {
    status: "ok",
    plan: body.plan,
    isPro: !!body.is_pro,
    credits: body.credits_remaining,
    limits: { publishedRateLimit: null, note: "no requests/second or concurrency published; lane header must match the current DeepAI Code build" },
    freeModels: Object.keys(free).filter((k) => k.startsWith("deepai-free/")).length,
  }
}

async function probeFreeLLM() {
  const key = freelmKey()
  const res = await withTimeout(8000, (signal) => fetch(FREELM_BASE.replace(/\/v1$/, "") + "/v1/models", {
    headers: key ? { Authorization: `Bearer ${key}` } : {}, signal,
  })).catch((e) => ({ ok: false, offline: true, error: String(e?.message || e) }))
  if (res.offline) return { status: "offline", hint: "FreeLLMAPI is not running on " + FREELM_BASE, expected: true }
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return { status: "degraded", code: res.status }
  let ready = null
  try {
    const r2 = await withTimeout(8000, (signal) => fetch(FREELM_BASE.replace(/\/v1$/, "") + "/v1/models?execution_status=ready", {
      headers: key ? { Authorization: `Bearer ${key}` } : {}, signal,
    }))
    if (r2.ok) ready = ((await r2.json().catch(() => ({}))).data || []).length
  } catch {}
  return { status: "ok", models: (body.data || []).length, readyNow: ready, demonstrates: "local fan-out router over many free providers" }
}

async function health(refresh) {
  const cached = readJson(LIMITS, { providers: {} })
  const age = cached.checkedAt ? Date.now() - Date.parse(cached.checkedAt) : Infinity
  if (!refresh && age < 10 * 60 * 1000) return cached
  const [freepi, deepai, freellmapi] = await Promise.allSettled([probeFreepi(), probeDeepAI(), probeFreeLLM()])
  const pick = (r) => (r.status === "fulfilled" ? r.value : { status: "error", error: String(r.reason).slice(0, 200) })
  const out = { checkedAt: now(), providers: { freepi: pick(freepi), "deepai-free": pick(deepai), freellmapi: pick(freellmapi) } }
  writeJson(LIMITS, out)
  return out
}

function healthy(h, provider) {
  const p = h.providers?.[provider]
  return p?.status === "ok"
}

function quotaPressure(h, provider) {
  const p = h.providers?.[provider]
  if (!p || p.remainingUSD === undefined || p.remainingUSD === null) return 0
  if (!p.capUSD) return 0
  return Math.max(0, Math.min(1, 1 - p.remainingUSD / p.capUSD))
}

function choose(h, { task = "coding", minContext = 0, needVision = false, exclude = [] } = {}) {
  const pol = policy()
  const index = modelIndex()
  const preferred = pol.classes[task] || pol.classes.coding || []
  const reasons = []
  const candidates = []
  const push = (id, why, rank) => {
    const m = index[id]
    if (!m) { reasons.push(`${id}: not in catalog`); return }
    if (exclude.includes(m.provider)) { reasons.push(`${id}: provider excluded`); return }
    if (!healthy(h, m.provider)) { reasons.push(`${id}: ${m.provider} is ${h.providers?.[m.provider]?.status || "unknown"}`); return }
    if (m.ctx < minContext) { reasons.push(`${id}: context ${m.ctx} < ${minContext}`); return }
    if (needVision && !m.vision) { reasons.push(`${id}: no vision`); return }
    candidates.push({ id, provider: m.provider, model: m.id, ctx: m.ctx, pressure: quotaPressure(h, m.provider), rank })
  }
  preferred.forEach((id, i) => push(id, "policy", i))
  // Fallback: anything healthy, cheapest pressure first, so a task never fails
  // because the preferred list was all exhausted.
  for (const id of Object.keys(index)) if (!preferred.includes(id)) push(id, "fallback", preferred.length + 1)
  candidates.sort((a, b) => (a.rank - b.rank) || (a.pressure - b.pressure))
  return { pick: candidates[0] || null, plan: candidates.slice(0, 6), reasons: reasons.slice(0, 12) }
}

async function chat({ provider, model, prompt, system, maxTokens = 800, timeoutMs = 90000 }) {
  const started = Date.now()
  const headers = { "Content-Type": "application/json" }
  let url
  if (provider === "freepi") {
    url = `${FREEPI_BASE}/chat/completions`
    Object.assign(headers, { Authorization: `Bearer ${freepiToken()}`, "x-client-version": FREEPI_CLIENT, "x-session-id": "kraken-router" })
  } else if (provider === "deepai-free") {
    url = `${DEEPAI_BASE}/chat/completions`
    Object.assign(headers, { "Api-Key": deepaiKey(), "X-DeepAI-Code-Theos": DEEPAI_LANE })
  } else if (provider === "freellmapi") {
    url = `${FREELM_BASE}/chat/completions`
    const k = freelmKey()
    if (k) headers.Authorization = `Bearer ${k}`
  } else {
    return { ok: false, error: "UNKNOWN_PROVIDER", provider }
  }
  const messages = system ? [{ role: "system", content: system }, { role: "user", content: prompt }] : [{ role: "user", content: prompt }]
  const res = await withTimeout(timeoutMs, (signal) => fetch(url, {
    method: "POST", headers, signal,
    body: JSON.stringify({ model, messages, stream: false, max_tokens: maxTokens }),
  }))
  const text = await res.text()
  let body = {}
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 400) } }
  const ms = Date.now() - started
  if (!res.ok) {
    const msg = str(body.error?.message || body.err || body.status || text.slice(0, 160))
    return {
      ok: false, provider, model, status: res.status, ms,
      error: res.status === 429 ? "RATE_LIMITED" : [401, 402, 403].includes(res.status) ? "AUTH_OR_PLAN" : res.status === 426 ? "LANE_STALE" : "PROVIDER_ERROR",
      message: msg,
    }
  }
  const content = body.choices?.[0]?.message?.content
  return { ok: true, provider, model, ms, content, servedModel: body.model, usage: body.usage || null }
}

function todaySpend() {
  const events = []
  try {
    for (const line of fs.readFileSync(EVENTS, "utf8").split("\n")) {
      if (!line.trim()) continue
      try { events.push(JSON.parse(line)) } catch {}
    }
  } catch {}
  const d = today()
  const mine = events.filter((e) => (e.at || "").slice(0, 10) === d)
  return { calls: mine.length, failures: mine.filter((e) => !e.ok).length }
}

function injectText() {
  const h = readJson(LIMITS, null)
  if (!h) return null
  const age = Date.now() - Date.parse(h.checkedAt || 0)
  if (!Number.isFinite(age) || age > 24 * 3600 * 1000) return null
  const parts = []
  const fp = h.providers?.freepi
  if (fp?.status === "ok") parts.push(`free-pi ${fp.remainingUSD !== undefined ? `$${Number(fp.remainingUSD).toFixed(3)}/$${fp.capUSD} left today` : "ok"} · 1 request at a time`)
  else if (fp) parts.push(`free-pi ${fp.status}`)
  const da = h.providers?.["deepai-free"]
  if (da?.status === "ok") parts.push(`deepai-free ${da.freeModels} zero-cost models · plan ${da.plan}`)
  else if (da) parts.push(`deepai-free ${da.status}`)
  const fl = h.providers?.freellmapi
  if (fl?.status === "ok") parts.push(`freellmapi ${fl.models} models${fl.readyNow != null ? ` (${fl.readyNow} ready)` : ""}`)
  else if (fl?.status === "offline") parts.push("freellmapi offline (start the desktop app)")
  if (!parts.length) return null
  const spend = todaySpend()
  const pol = policy()
  return [
    "KRAKEN ROUTER (live, " + h.checkedAt.slice(0, 16).replace("T", " ") + "Z)",
    parts.join(" · "),
    `today: ${spend.calls} routed calls, ${spend.failures} failed.`,
    "Two ways to use these, both native: delegate a whole task with subagent(model: \"provider/model\") — or the named agents free-fast, free-coder, free-reason, free-long, free-router — and take a single answer with router_chat, which fails over and records the outcome. Use router_choose first when the task class is unclear. Refresh limits with router_health(refresh:true); never assume a limit it reports as null.",
    "Media and search live on the local FreeLLMAPI gateway, not DeepAI: freellmapi_image, freellmapi_video, freellmapi_speech, freellmapi_search, freellmapi_embed. Image works keyless via pollinations (1 per 45s, watermarked); video needs a NovAI or HuggingFace key. Call freellmapi_status before promising media.",
    "Preferences: " + Object.entries(pol.classes).map(([k, v]) => `${k}→${v[0]}`).join(", "),
  ].join("\n")
}

export default {
  id: "kraken-router",
  async setup(ctx) {
    await ctx.session.hook("context", async (event) => {
      try {
        if (!Array.isArray(event?.system)) return
        const text = injectText()
        if (text) event.system.push({ type: "text", text })
      } catch {}
    })

    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options: { codemode: true }, execute })
      const out = (obj) => ({ content: JSON.stringify(obj) })

      add("router_health", "Probe every model provider live and record what it reports: free-pi's remaining daily dollars, DeepAI's plan and zero-cost model count, whether FreeLLMAPI is running. Cached ten minutes unless refresh is true. An unreported limit stays null.", {
        type: "object",
        properties: { refresh: { type: "boolean" } },
        additionalProperties: false,
      }, async (input) => out(await health(!!input.refresh)))

      add("router_choose", "Choose the best healthy model for a task class, honouring the editable policy in state/router-policy.json. Returns the pick, an ordered fallback plan, and why each rejected candidate was rejected. Makes no model call. Pass the pick to subagent(model) or router_chat.", {
        type: "object",
        properties: {
          task: { type: "string", enum: ["reasoning", "coding", "cheap", "vision", "long"] },
          minContext: { type: "integer" },
          needVision: { type: "boolean" },
          excludeProviders: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      }, async (input) => {
        const h = await health(false)
        const r = choose(h, { task: input.task || "coding", minContext: input.minContext || 0, needVision: !!input.needVision, exclude: input.excludeProviders || [] })
        return out({ ...r, checkedAt: h.checkedAt })
      })

      add("router_chat", "Ask one model directly through the router: builds the candidate chain from the policy, calls each in turn until one answers, and records the outcome. Use for a second opinion, a summarisation, or any call the main session should not spend its own model on.", {
        type: "object",
        properties: {
          prompt: { type: "string" },
          system: { type: "string" },
          task: { type: "string", enum: ["reasoning", "coding", "cheap", "vision", "long"] },
          maxTokens: { type: "integer" },
          provider: { type: "string", description: "force a provider, skipping selection" },
          model: { type: "string", description: "force a model id (requires provider)" },
        },
        required: ["prompt"],
        additionalProperties: false,
      }, async (input) => {
        const h = await health(false)
        let chain
        if (input.provider && input.model) chain = [{ provider: input.provider, model: input.model }]
        else {
          const r = choose(h, { task: input.task || "coding" })
          chain = r.plan.map((c) => ({ provider: c.provider, model: c.model }))
          if (!chain.length) return out({ ok: false, error: "NO_HEALTHY_MODEL", health: h.providers, reasons: r.reasons })
        }
        const attempts = []
        // Reasoning models spend completion tokens on thinking first: at
        // max_tokens 20 a reasoning model returns empty content after burning
        // the budget. Floor it so a caller cannot silently get "".
        const budget = Math.max(256, input.maxTokens || 800)
        for (const c of chain.slice(0, 4)) {
          const res = await chat({ ...c, prompt: input.prompt, system: input.system, maxTokens: budget })
          appendEvent({ at: now(), provider: res.provider, model: res.model, ok: res.ok, error: res.error || null, ms: res.ms })
          attempts.push({ provider: res.provider, model: res.model, ok: res.ok, status: res.status, error: res.error, ms: res.ms })
          if (res.ok) {
            if (res.provider === "freepi") await health(true)
            return out({ ok: true, content: res.content, servedBy: `${res.provider}/${res.model}`, servedModel: res.servedModel, usage: res.usage, attempts })
          }
          if (res.error === "LANE_STALE" || res.error === "AUTH_OR_PLAN") {
            // Do not grind through the rest of a provider that just refused us.
            await health(true)
            return out({ ok: false, error: res.error, message: res.message, attempts })
          }
        }
        return out({ ok: false, error: "ALL_FAILED", attempts })
      })

      add("router_limits", "Show what each provider publishes about its own limits, plus today's routed calls. Distinguishes published caps from unknown ones instead of inventing a number.", {
        type: "object",
        properties: {},
        additionalProperties: false,
      }, async () => {
        const h = await health(false)
        return out({
          checkedAt: h.checkedAt,
          providers: h.providers,
          learned: {
            freepi: "daily dollar cap by tier (read from /me/stats); one concurrent request, surfaced as a 429 body; 3,995 credits quoted in its 429 text",
            "deepai-free": "per-model theos cost in the catalog (0 = free lane); no rate limit published; lane header must match the current DeepAI Code build",
            freellmapi: "media and search route through the same key: image (Cloudflare FLUX, Pollinations, ElectronHub, NovAI), video (NovAI), TTS, transcription, embeddings, web search. GET /v1/models?execution_status=ready shows what can answer right now; X-Fallback-Trail names every failed hop",
            tokenrouter: null,
            openrouter: null,
          },
          today: todaySpend(),
          policy: policy().classes,
        })
      })
    })
  },
}
