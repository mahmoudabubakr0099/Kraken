import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync } from "node:child_process"

// DeepAI media API, and the DeepAI Code lane.
//
// Media API (verified 2026-12-07):
//   POST /api/text2img          -> 401 (exists, needs Api-Key)
//   POST /api/text-generator    -> 401 (legacy text model, Pro-gated)
//   POST /api/chat              -> 500 "model not found: chat"
//   POST /v1/chat/completions   -> 404
//   POST /openai/v1/chat/completions -> 404
// So the public media surface is image/video only: one POST per job,
// multipart/form-data, `api-key` header, JSON `{id, output_url}` back. Video is
// asynchronous (submit + poll).
//
// Chat DOES exist on a different surface: the DeepAI Code lane at
// /deepai_code/chat/completions (OpenAI-compatible). 11 of its models cost zero
// theos, and that lane is exposed as the `deepai-free` provider by
// scripts/sync-providers.py. This plugin does not drive it; it reports it.

const CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const SECRETS = path.join(CONFIG, "state", "secrets", "providers.json")
const MEDIA = path.join(CONFIG, "models", "media-providers.json")
const BASE = "https://api.deepai.org"

// Model ids the endpoint actually accepts, from the official docs.
const IMAGE_MODELS = {
  "text2img": { path: "/api/text2img", price: "HD $0.01 / Genius $0.08 / Super Genius 2K $0.25 per image (pay-per-call) or Pro allowance" },
  "image-editor": { path: "/api/image-editor", price: "Pro allowance (Genius/Super Genius tiers)" },
  "background-remover": { path: "/api/background-remover", price: "$0.01 per image pay-per-call or Pro allowance" },
  "colorizer": { path: "/api/colorizer", price: "Pro allowance" },
  "torch-srgan": { path: "/api/torch-srgan", price: "Pro allowance" },
  "waifu2x": { path: "/api/waifu2x", price: "Pro allowance" },
  "creative-upscale": { path: "/api/creative-upscale", price: "Pro allowance" },
  "image-replace": { path: "/api/image-replace", price: "Pro allowance" },
  "text-generator": { path: "/api/text-generator", price: "Pro allowance (legacy GPT-2 class; not a chat model)" },
}
const VIDEO_PATHS = {
  "text2video": "/video-api/text2video",
  "img2video": "/video-api/img2video",
}

function now() { return new Date().toISOString() }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n")
}
function sha256(t) { return crypto.createHash("sha256").update(t).digest("hex") }
function lockDown(file) {
  try {
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${process.env.USERNAME || os.userInfo().username}:F`], { windowsHide: true, stdio: "ignore" })
  } catch {}
}

function apiKey() {
  const secrets = readJson(SECRETS, { providers: {} })
  const entry = (secrets.providers || {}).deepai
  return process.env.DEEPAI_API_KEY || entry?.key || null
}

function recordUsage(kind) {
  const usagePath = path.join(CONFIG, "state", "model-usage.json")
  const usage = readJson(usagePath, { version: 1, days: {} })
  const day = now().slice(0, 10)
  usage.days = usage.days || {}
  usage.days[day] = usage.days[day] || {}
  const id = `deepai/${kind}`
  const cur = usage.days[day][id] || { requests: 0, inputTokens: 0, outputTokens: 0 }
  cur.requests += 1
  cur.lastAt = now()
  usage.days[day][id] = cur
  usage.updatedAt = now()
  writeJson(usagePath, usage)
}

async function post(pathname, fields, fileField, timeoutMs = 180000) {
  const key = apiKey()
  if (!key) {
    return { ok: false, error: "KEY_MISSING", message: "no DeepAI key; call deepai_configure with a key from https://deepai.org/dashboard/profile (API access needs DeepAI Pro)" }
  }
  const form = new FormData()
  for (const [k, v] of Object.entries(fields || {})) if (v !== undefined && v !== null && v !== "") form.append(k, String(v))
  if (fileField?.name && fileField?.value) {
    if (fileField.value.startsWith?.("http")) form.append(fileField.name, fileField.value)
    else {
      const p = path.resolve(fileField.value)
      if (!fs.existsSync(p)) return { ok: false, error: "FILE_NOT_FOUND", path: p }
      const buf = fs.readFileSync(p)
      form.append(fileField.name, new Blob([buf]), path.basename(p))
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res, text
  try {
    res = await fetch(BASE + pathname, { method: "POST", headers: { "api-key": key }, body: form, signal: controller.signal })
    text = await res.text()
  } catch (err) {
    clearTimeout(timer)
    return { ok: false, error: controller.signal.aborted ? "TIMEOUT" : "NETWORK", message: String(err?.message || err).slice(0, 300), timeoutMs }
  }
  clearTimeout(timer)
  let body = null
  try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 500) } }
  if (!res.ok) {
    // DeepAI uses 402 for two different things: a wallet that cannot cover the
    // call, and "APIs are only available for Pro members in good standing".
    // The body text distinguishes them, so keep it and classify from it.
    const message = String(body?.status || body?.err || "").toLowerCase()
    const planIssue = message.includes("pro member") || message.includes("good standing")
    const result = {
      ok: false,
      status: res.status,
      error: res.status === 401 ? "AUTH_OR_QUOTA"
        : res.status === 403 ? "NO_PRO_SUBSCRIPTION"
        : res.status === 402 ? (planIssue ? "PLAN_REQUIRED" : "WALLET_INSUFFICIENT")
        : "PROVIDER_ERROR",
      provider: body,
      hint: res.status === 401 ? "key invalid or monthly allowance exhausted"
        : res.status === 403 ? "account has no active DeepAI Pro subscription (API access requires it)"
        : planIssue ? "this key is valid, but the account is not an active Pro member in good standing; subscribe or fix billing at https://deepai.org/pricing"
        : undefined,
    }
    recordLastCall({ at: now(), path: pathname, status: res.status, error: result.error, providerMessage: body?.status || body?.err || null })
    return result
  }
  recordUsage(pathname.split("/").pop())
  recordLastCall({ at: now(), path: pathname, status: res.status, error: null })
  return { ok: true, status: res.status, ...body }
}

function recordLastCall(entry) {
  try { writeJson(path.join(CONFIG, "state", "deepai-status.json"), entry) } catch {}
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

export default {
  id: "kraken-deepai",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options: { codemode: true }, execute })
      const out = (obj) => ({ content: JSON.stringify(obj) })

      add("deepai_configure", "Store a DeepAI API key locally (state/secrets/providers.json, restricted ACL). Never returns the key, only a sha256 fingerprint. DeepAI API access requires a DeepAI Pro subscription.", {
        type: "object",
        properties: { apiKey: { type: "string" }, account: { type: "string" } },
        required: ["apiKey"],
        additionalProperties: false,
      }, async (input) => {
        const key = String(input.apiKey || "").trim()
        if (key.length < 16 || /\s/.test(key)) return out({ ok: false, error: "BAD_KEY", message: "key looks wrong: expected a single token, 16+ chars" })
        const secrets = readJson(SECRETS, { version: 1, providers: {} })
        secrets.providers = secrets.providers || {}
        secrets.providers.deepai = {
          key, keyEnv: "DEEPAI_API_KEY", baseURL: BASE,
          fingerprint: sha256(key).slice(0, 12), addedAt: now(),
          account: input.account || null,
          source: "https://deepai.org/dashboard/profile",
          note: "This key enables the media API (image/video). Chat is a separate surface: the DeepAI Code lane at /deepai_code/chat/completions, exposed as the deepai-free provider by scripts/sync-providers.py - it does not use this key.",
        }
        writeJson(SECRETS, secrets)
        lockDown(SECRETS)
        return out({ ok: true, provider: "deepai", fingerprint: sha256(key).slice(0, 12), secretsPath: SECRETS, message: "Key stored. First real call decides whether the subscription and allowance are live; status stays unverified until then." })
      })

      add("deepai_image", "Generate or edit an image through the DeepAI REST API. text2img takes a prompt (version hd|genius|super_genius); image-editor/background-remover/colorizer/torch-srgan/creative-upscale take an image URL or local path. Returns the provider's {id, output_url}. Calls cost money (Pro allowance or per-call).", {
        type: "object",
        properties: {
          model: { type: "string", enum: Object.keys(IMAGE_MODELS) },
          prompt: { type: "string" },
          image: { type: "string", description: "http(s) URL or local file path" },
          version: { type: "string", enum: ["standard", "hd", "genius", "super_genius"] },
          width: { type: "string" },
          height: { type: "string" },
          negativePrompt: { type: "string" },
          resolution: { type: "string", enum: ["2k", "4k"] },
        },
        required: ["model"],
        additionalProperties: false,
      }, async (input) => {
        const model = String(input.model)
        const spec = IMAGE_MODELS[model]
        if (!spec) return out({ ok: false, error: "UNKNOWN_MODEL", allowed: Object.keys(IMAGE_MODELS) })
        // text2img and the legacy text-generator are text->text; every other
        // model in IMAGE_MODELS edits an image and needs one.
        const needsImage = model !== "text2img" && model !== "text-generator"
        if (!needsImage && !input.prompt) return out({ ok: false, error: "PROMPT_REQUIRED" })
        if (needsImage && !input.image) return out({ ok: false, error: "IMAGE_REQUIRED" })
        const fields = {
          text: input.prompt,
          width: input.width,
          height: input.height,
          negative_prompt: input.negativePrompt,
          image_generator_version: input.version,
          resolution: input.resolution,
        }
        const result = await post(spec.path, fields, input.image ? { name: "image", value: input.image } : null)
        return out({ model, ...result, price: spec.price })
      })

      add("deepai_video", "Generate a video through DeepAI (asynchronous): submits the job, polls until completed/failed, returns the output_url. Honours the one-hour result window. Bills per second in HD ($0.20/s) or Hollywood ($0.30/s) from the Pro allowance, then the wallet.", {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["text2video", "img2video"] },
          prompt: { type: "string" },
          image: { type: "string" },
          quality: { type: "string", enum: ["hd", "hollywood"] },
          duration: { type: "integer", minimum: 5, maximum: 15 },
          shape: { type: "string", enum: ["square", "landscape", "standard", "vertical", "portrait", "auto"] },
          maxWaitSeconds: { type: "integer", minimum: 30, maximum: 1800 },
        },
        required: ["mode"],
        additionalProperties: false,
      }, async (input) => {
        const key = apiKey()
        if (!key) return out({ ok: false, error: "KEY_MISSING", message: "call deepai_configure first" })
        if (input.mode === "text2video" && !input.prompt) return out({ ok: false, error: "PROMPT_REQUIRED" })
        if (input.mode === "img2video" && !input.image) return out({ ok: false, error: "IMAGE_REQUIRED" })
        const submit = await post(VIDEO_PATHS[input.mode], {
          prompt: input.prompt ? String(input.prompt).slice(0, 3000) : undefined,
          mode: input.quality || "hd",
          duration: input.duration || 5,
          shape: input.shape || "auto",
        }, input.image ? { name: "image", value: input.image } : null, 120000)
        if (!submit.ok) return out(submit)
        const id = submit.id
        if (!id) return out({ ok: false, error: "NO_JOB_ID", provider: submit })
        const deadline = Date.now() + Math.min(input.maxWaitSeconds || 600, 1800) * 1000
        let last = null
        while (Date.now() < deadline) {
          await sleep(5000)
          try {
            const res = await fetch(`${BASE}/video-api/status/${id}`, { headers: { "api-key": key } })
            last = await res.json()
          } catch (err) {
            last = { status: "poll-error", error: String(err?.message || err) }
            continue
          }
          if (last.status === "completed") return out({ ok: true, id, output_url: last.output_url, polledStatus: last.status })
          if (last.status === "failed") return out({ ok: false, id, error: "GENERATION_FAILED", provider: last })
        }
        return out({ ok: false, id, error: "STILL_RUNNING", last, note: "job continues server-side; poll /video-api/status/<id> with the same key. Results expire one hour after completion." })
      })

      add("deepai_status", "Report whether a DeepAI key is configured, what the last real call returned, and which surface is available. Subscription state comes from the provider's own last response, never from a guess.", {
        type: "object",
        properties: {},
        additionalProperties: false,
      }, async () => {
        const secrets = readJson(SECRETS, { providers: {} })
        const entry = (secrets.providers || {}).deepai
        const key = apiKey()
        const last = readJson(path.join(CONFIG, "state", "deepai-status.json"), null)
        return out({
          ok: true,
          configured: Boolean(key),
          source: key ? (process.env.DEEPAI_API_KEY ? "DEEPAI_API_KEY env" : entry ? SECRETS : null) : null,
          fingerprint: entry?.fingerprint || null,
          account: entry?.account || null,
          addedAt: entry?.addedAt || null,
          lastCall: last,
          subscription: last
            ? (last.error ? `blocked: ${last.error}` : "last call succeeded")
            : "unknown until a real call succeeds",
          // Correction to an earlier finding: the public media API has no chat
          // endpoint, but the DeepAI Code lane does, and 11 of its models cost
          // zero theos. That lane is what the `deepai-free` provider uses.
          chatAPI: true,
          chatEndpoint: "https://api.deepai.org/deepai_code/chat/completions",
          chatNote: "Media API has no chat endpoint. The DeepAI Code lane does, is OpenAI-compatible, and serves the free zero-theos models listed in deepai-catalog.json; provider id `deepai-free`, header `Api-Key` + `X-DeepAI-Code-Theos`.",
          freeChatModels: (readJson(path.join(CONFIG, "state", "deepai-catalog.json"), {}).models || [])
            .filter((m) => String(m.theosPerRequest) === "0" && !m.premier).length,
          imageModels: Object.keys(IMAGE_MODELS),
          videoModels: Object.keys(VIDEO_PATHS),
          docs: "https://deepai.org/docs",
          mediaCatalog: MEDIA,
        })
      })
    })
  },
}
