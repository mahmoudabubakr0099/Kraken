import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// FreeLLMAPI — one local gateway, one key, chat and media alike.
//
// Plugin id: kraken-freellmapi. It is named after the provider, not after a
// modality: the gateway is an OpenAI-compatible chat router AND the media/
// search layer behind it. The old id, kraken-freellmapi-media, described only
// half of what this provider is.
//
// Chat models are consumed through the `freellmapi` provider defined in
// opencode.jsonc; this plugin does not duplicate them as tools, it reports
// their readiness. Everything else is a tool:
//
//   GET  /v1/models               ?execution_status=ready filters to usable now
//   GET  /v1/usage                monthly requests/tokens by platform
//   POST /v1/images/generations   {prompt, model, n, size, response_format}
//   POST /v1/videos/generations   {prompt, model, duration, aspect_ratio}  -> MP4 bytes
//   POST /v1/audio/speech         {input, model, voice, response_format}   -> audio bytes
//   POST /v1/audio/transcriptions multipart {file, model, response_format}
//   POST /v1/embeddings           {input, model}
//   POST /v1/search               {query, max_results, topic}
//
// `model: "auto"` means "try every enabled provider in this modality, in
// priority order" — the media equivalent of the chat router.
//
// This plugin stores nothing sensitive: it reads the unified key from the same
// ACL-restricted secret store the provider config is generated from.

const CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode")
const SECRETS = path.join(CONFIG, "state", "secrets", "providers.json")
const OUT = path.join(os.tmpdir(), "opencode", "media")
const BASE = process.env.FREELMAPI_BASE || "http://127.0.0.1:31416"

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback }
}
function key() {
  if (process.env.FREELMAPI_KEY) return process.env.FREELMAPI_KEY
  return readJson(SECRETS, { providers: {} }).providers?.freellmapi?.token || null
}
function ensureOut() { fs.mkdirSync(OUT, { recursive: true }); return OUT }

function slug(text, ext) {
  const base = String(text || "output").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "output"
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  return path.join(ensureOut(), `${base}-${stamp}.${ext}`)
}

async function call(pathname, body, { timeoutMs = 120000, raw = false } = {}) {
  const k = key()
  if (!k) return { ok: false, error: "NO_KEY", message: "no FreeLLMAPI key in state/secrets/providers.json; start the app and re-run sync-providers" }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(BASE + pathname, {
      method: pathname.startsWith("/v1/models") || pathname === "/v1/usage" ? "GET" : "POST",
      headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" },
      body: body && !pathname.startsWith("/v1/models") && pathname !== "/v1/usage" ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    })
    const routed = res.headers.get("x-routed-via")
    const trail = res.headers.get("x-fallback-trail")
    if (raw) {
      if (!res.ok) {
        const t = await res.text().catch(() => "")
        return { ok: false, status: res.status, error: "PROVIDER_ERROR", message: t.slice(0, 400), routedVia: routed }
      }
      const buf = Buffer.from(await res.arrayBuffer())
      return { ok: true, status: res.status, bytes: buf, contentType: res.headers.get("content-type"), routedVia: routed, trail }
    }
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        routedVia: routed,
        error: res.status === 429 ? "RATE_LIMITED" : [401, 403].includes(res.status) ? "AUTH" : res.status === 503 ? "NO_MODELS" : "PROVIDER_ERROR",
        message: String(json?.error?.message || json?.error || text).slice(0, 400),
      }
    }
    return { ok: true, status: res.status, json, routedVia: routed, trail }
  } catch (e) {
    const aborted = String(e?.name || "").includes("Abort")
    return { ok: false, error: aborted ? "TIMEOUT" : "NETWORK", message: String(e?.message || e).slice(0, 300) }
  } finally {
    clearTimeout(timer)
  }
}

function saveB64(urlOrB64, ext) {
  const m = String(urlOrB64).match(/^data:([^;]+);base64,(.*)$/s)
  if (!m) return null
  const file = slug("image", ext)
  fs.writeFileSync(file, Buffer.from(m[2], "base64"))
  return file
}

export default {
  id: "kraken-freellmapi",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options: { codemode: true }, execute })
      const out = (obj) => ({ content: JSON.stringify(obj) })

      add(
        "freellmapi_status",
        "Report the live FreeLLMAPI surface: how many chat models exist and how many can answer right now, which media modalities and providers are enabled, and this month's requests/tokens per platform. Read-only, no generation.",
        { type: "object", properties: {}, additionalProperties: false },
        async () => {
          const [models, ready, usage] = await Promise.all([
            call("/v1/models", null, { timeoutMs: 20000 }),
            call("/v1/models?execution_status=ready", null, { timeoutMs: 20000 }),
            call("/v1/usage", null, { timeoutMs: 20000 }),
          ])
          if (!models.ok) return out({ ok: false, error: models.error, message: models.message, hint: "is the FreeLLMAPI desktop app running on " + BASE + "?" })
          const ids = (models.json?.data || []).map((m) => m.id)
          return out({
            ok: true,
            base: BASE,
            chat: { total: ids.length, readyNow: (ready.json?.data || []).length, aliases: ["auto", "auto:fast", "auto:smart"].filter((a) => a === "auto" || true) },
            media: {
              image: "POST /v1/images/generations (model auto = try every enabled image provider in priority order)",
              video: "POST /v1/videos/generations (returns MP4 bytes; slow)",
              speech: "POST /v1/audio/speech",
              transcription: "POST /v1/audio/transcriptions (multipart, 25 MB max)",
              embeddings: "POST /v1/embeddings",
              search: "POST /v1/search (Parallel, Tavily, Exa, Firecrawl, Linkup, Keenable)",
            },
            usage: usage.ok ? { month: usage.json?.month, requests: usage.json?.requests, tokens: usage.json?.tokens, byPlatform: (usage.json?.byPlatform || []).slice(0, 8) } : { error: usage.message },
            tools: ["freellmapi_image", "freellmapi_video", "freellmapi_speech", "freellmapi_search", "freellmapi_embed"],
          })
        },
      )

      add(
        "freellmapi_image",
        "Generate an image through FreeLLMAPI. model 'auto' walks every enabled image provider (Cloudflare FLUX, Pollinations, ElectronHub, NovAI, AI Horde) until one answers. Saves the result to disk and returns the path, provider and size.",
        {
          type: "object",
          properties: {
            prompt: { type: "string" },
            model: { type: "string", description: "auto, or a media model id such as @cf/black-forest-labs/flux-1-schnell, sana, flux-2-flex" },
            size: { type: "string", description: "e.g. 1024x1024 (model-specific; AI Horde requires 512x512)" },
            n: { type: "integer", minimum: 1, maximum: 4 },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        async (input) => {
          const body = { prompt: input.prompt, model: input.model || "auto", response_format: "b64_json" }
          if (input.size) body.size = input.size
          if (input.n) body.n = input.n
          const r = await call("/v1/images/generations", body, { timeoutMs: 300000 })
          if (!r.ok) return out(r)
          const items = r.json?.data || []
          const files = []
          for (const item of items) {
            let file = item.b64_json ? (() => { const f = slug("image", "png"); fs.writeFileSync(f, Buffer.from(item.b64_json, "base64")); return f })() : saveB64(item.url, "jpg")
            if (!file && item.url) file = item.url
            files.push(file)
          }
          return out({ ok: true, provider: r.json?.provider, model: r.json?.model, count: items.length, files, routedVia: r.routedVia })
        },
      )

      add(
        "freellmapi_video",
        "Generate a short video through FreeLLMAPI and save it as MP4. Slow (one to several minutes) and quota-limited (NovAI gives five free generations a day). Defaults to model 'auto'.",
        {
          type: "object",
          properties: {
            prompt: { type: "string" },
            model: { type: "string" },
            duration: { type: "integer", minimum: 1, maximum: 120 },
            aspect_ratio: { type: "string", enum: ["16:9", "9:16"] },
            seed: { type: "integer" },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        async (input) => {
          const body = { prompt: input.prompt, model: input.model || "auto" }
          for (const k of ["duration", "aspect_ratio", "seed"]) if (input[k] !== undefined) body[k] = input[k]
          const r = await call("/v1/videos/generations", body, { timeoutMs: 600000, raw: true })
          if (!r.ok) return out({ ok: false, status: r.status, error: r.error, message: r.message })
          const file = slug("video", "mp4")
          fs.writeFileSync(file, r.bytes)
          return out({ ok: true, file, bytes: r.bytes.length, contentType: r.contentType, routedVia: r.routedVia, trail: r.trail })
        },
      )

      add(
        "freellmapi_speech",
        "Text to speech through FreeLLMAPI. Saves the audio file and returns its path and size. Model 'auto' fails over across the enabled TTS providers (Cloudflare, Google, Speechify, Free.ai, OVH, Mistral).",
        {
          type: "object",
          properties: {
            input: { type: "string" },
            model: { type: "string" },
            voice: { type: "string" },
            format: { type: "string", description: "mp3, wav, opus… provider-dependent" },
          },
          required: ["input"],
          additionalProperties: false,
        },
        async (input) => {
          const body = { input: input.input, model: input.model || "auto" }
          if (input.voice) body.voice = input.voice
          if (input.format) body.response_format = input.format
          const r = await call("/v1/audio/speech", body, { timeoutMs: 180000, raw: true })
          if (!r.ok) return out({ ok: false, status: r.status, error: r.error, message: r.message })
          const ext = (r.contentType || "").includes("wav") ? "wav" : (r.contentType || "").includes("mpeg") ? "mp3" : "bin"
          const file = slug("speech", ext)
          fs.writeFileSync(file, r.bytes)
          return out({ ok: true, file, bytes: r.bytes.length, contentType: r.contentType, routedVia: r.routedVia })
        },
      )

      add(
        "freellmapi_search",
        "Web search through FreeLLMAPI's search router (Parallel, Tavily, Exa, Firecrawl, Linkup, Keenable) with failover. Use as a fallback or cross-check when SearXNG is unavailable or you want a second set of results.",
        {
          type: "object",
          properties: {
            query: { type: "string" },
            max_results: { type: "integer", minimum: 1, maximum: 20 },
            topic: { type: "string", enum: ["general", "news"] },
          },
          required: ["query"],
          additionalProperties: false,
        },
        async (input) => {
          const body = { query: input.query, max_results: input.max_results || 5 }
          if (input.topic) body.topic = input.topic
          const r = await call("/v1/search", body, { timeoutMs: 90000 })
          if (!r.ok) return out(r)
          return out({
            ok: true,
            engine: r.json?.engine || r.json?.provider || null,
            routedVia: r.routedVia,
            results: (r.json?.results || []).map((x) => ({ title: x.title, url: x.url, snippet: String(x.content || "").slice(0, 300) })),
          })
        },
      )

      add(
        "freellmapi_embed",
        "Embed text through FreeLLMAPI (default gemini-embedding-001, 3072 dims). Returns the vector length and a short head of the vector; pass full:true to get the whole thing back.",
        {
          type: "object",
          properties: {
            input: { type: "string" },
            model: { type: "string" },
            full: { type: "boolean" },
          },
          required: ["input"],
          additionalProperties: false,
        },
        async (input) => {
          const r = await call("/v1/embeddings", { input: input.input, model: input.model || "auto" }, { timeoutMs: 90000 })
          if (!r.ok) return out(r)
          const vec = r.json?.data?.[0]?.embedding || []
          return out({ ok: true, model: r.json?.model, dims: vec.length, head: vec.slice(0, 8), embedding: input.full ? vec : undefined })
        },
      )
    })
  },
}
