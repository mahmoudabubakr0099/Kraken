import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { execFile, execFileSync } from "node:child_process"

// Model Availability Protocol.
//
// The catalog is evidence, not opinion: `scripts/model-availability.py` reads
// each provider's own model endpoint and keeps only models the provider prices
// at zero. This plugin exposes that catalog, plans a route from the editable
// policy, records usage against it, and stores a new provider key without ever
// echoing the key back.

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const AVAILABILITY = path.join(GLOBAL_CONFIG, "models", "availability.json")
const ROUTING = path.join(GLOBAL_CONFIG, "models", "routing.json")
const SCRIPT = path.join(GLOBAL_CONFIG, "scripts", "model-availability.py")
const USAGE = path.join(GLOBAL_CONFIG, "state", "model-usage.json")
const SECRETS = path.join(GLOBAL_CONFIG, "state", "secrets", "providers.json")
const CONFIG = path.join(GLOBAL_CONFIG, "opencode.jsonc")
const PYTHON = process.env.PYTHON || "C:\\Windows\\py.exe"

function now() { return new Date().toISOString() }
function today() { return new Date().toISOString().slice(0, 10) }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n")
}
function sha256(text) { return crypto.createHash("sha256").update(text).digest("hex") }

function loadAvailability() {
  const data = readJson(AVAILABILITY, null)
  if (!data || !Array.isArray(data.providers)) {
    return { ok: false, error: "NO_CATALOG", message: "run model_availability_sync first" }
  }
  return data
}
function loadRouting() {
  const data = readJson(ROUTING, null)
  return data && data.classes ? data : { classes: {} }
}
function loadUsage() {
  return readJson(USAGE, { version: 1, days: {} })
}
function saveUsage(u) { u.updatedAt = now(); writeJson(USAGE, u); return u }
function modelIndex(avail) {
  const idx = new Map()
  for (const p of avail.providers || []) {
    for (const m of p.models || []) idx.set(m.id, { provider: p, model: m })
  }
  return idx
}
function splitId(id) {
  const i = String(id).indexOf("/")
  return i < 0 ? { provider: "", model: id } : { provider: id.slice(0, i), model: id.slice(i + 1) }
}
function usageFor(usage, day, id) {
  return ((usage.days || {})[day] || {})[id] || { requests: 0, inputTokens: 0, outputTokens: 0 }
}
function providerLimits(provider) {
  const l = provider && provider.limits
  return l && typeof l === "object" ? l : null
}

function runSync(deliver) {
  return new Promise((resolve) => {
    const args = ["-3", "-u", SCRIPT]
    if (deliver) args.push("--deliver")
    execFile(PYTHON, args, { cwd: GLOBAL_CONFIG, timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean)
      let payload = null
      try { payload = JSON.parse(lines[lines.length - 1] || "null") } catch {}
      if (!payload) {
        resolve({ ok: false, error: "SYNC_FAILED", message: String(stderr || err?.message || "no output").slice(0, 800) })
        return
      }
      resolve(payload)
    })
  })
}

function readConfig() {
  const raw = fs.readFileSync(CONFIG, "utf8")
  const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  return JSON.parse(stripped)
}

// opencode.jsonc carries comments; never reserialise it. Insert one `providers`
// member by text, then prove the result still parses (comments stripped) before
// keeping it. The secret is referenced as {env:VAR}, never written into the file.
function insertProvider(id, entry) {
  const raw = fs.readFileSync(CONFIG, "utf8")
  const parsed = readConfig()
  if (parsed?.providers && parsed.providers[id]) {
    return { ok: false, error: "PROVIDER_EXISTS", message: `providers.${id} already exists; edit the file directly or pass apply:false for a snippet` }
  }
  const anchor = /"providers"\s*:\s*\{/.exec(raw)
  const body = JSON.stringify(entry, null, 2).split("\n").map((l, i) => (i === 0 ? l : "      " + l)).join("\n")
  const member = `\n      ${JSON.stringify(id)}: ${body},`
  const next = anchor
    ? raw.slice(0, anchor.index + anchor[0].length) + member + raw.slice(anchor.index + anchor[0].length)
    : null
  if (!next) return { ok: false, error: "NO_PROVIDERS_BLOCK", message: "no top-level providers object in opencode.jsonc; use apply:false and paste the snippet" }
  const check = next.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  try {
    const after = JSON.parse(check)
    if (!after?.providers?.[id]) throw new Error("inserted provider not visible after parse")
  } catch (err) {
    return { ok: false, error: "PARSE_CHECK_FAILED", message: String(err?.message || err), hint: "file untouched; use apply:false" }
  }
  const backup = `${CONFIG}.bak-${Date.now()}`
  fs.copyFileSync(CONFIG, backup)
  fs.writeFileSync(CONFIG, next)
  return { ok: true, backup }
}

function setUserEnv(name, value) {
  try {
    execFileSync("setx", [name, value], { windowsHide: true, stdio: "ignore" })
    return true
  } catch {
    try {
      execFileSync("powershell", ["-NoProfile", "-Command", `[Environment]::SetEnvironmentVariable('${name}','${value.replace(/'/g, "''")}','User')`], { windowsHide: true, stdio: "ignore" })
      return true
    } catch {
      return false
    }
  }
}
function lockDown(file) {
  try {
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${process.env.USERNAME || os.userInfo().username}:F`], { windowsHide: true, stdio: "ignore" })
  } catch {}
}

export default {
  id: "kraken-models",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options: { codemode: true }, execute })
      const out = (obj) => ({ content: JSON.stringify(obj) })

      add("model_availability_sync", "Refresh the free-model catalog from OpenCode, OpenRouter and TokenRouter endpoints, diff it, and optionally post the digest to the Hermes kraken-feed webhook. Never invents a model.", {
        type: "object",
        properties: { deliver: { type: "boolean" } },
        additionalProperties: false,
      }, async (input) => out(await runSync(input.deliver === true)))

      add("model_availability_list", "List free models from the last catalog snapshot, grouped by provider. Paginated.", {
        type: "object",
        properties: {
          provider: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      }, async (input) => {
        const avail = loadAvailability()
        if (avail.ok === false) return out(avail)
        const rows = []
        for (const p of avail.providers) {
          if (input.provider && !p.id.toLowerCase().includes(String(input.provider).toLowerCase())) continue
          for (const m of p.models) rows.push({ provider: p.id, ...m })
        }
        const offset = input.offset || 0
        const limit = input.limit || 24
        return out({
          ok: true, updatedAt: avail.updatedAt, freeTotal: avail.freeTotal,
          total: rows.length, offset, limit, models: rows.slice(offset, offset + limit),
        })
      })

      add("model_router_plan", "Plan which free model to use for a task class. Reads the editable routing policy, filters by needs, excludes models whose recorded usage exhausted a known limit, and explains each pick. No model call.", {
        type: "object",
        properties: {
          taskClass: { type: "string", enum: ["default", "fast", "heavy", "vision"] },
          needs: {
            type: "object",
            properties: {
              tools: { type: "boolean" },
              vision: { type: "boolean" },
              minContext: { type: "integer", minimum: 0 },
            },
            additionalProperties: false,
          },
          limit: { type: "integer", minimum: 1, maximum: 10 },
          exclude: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      }, async (input) => {
        const avail = loadAvailability()
        if (avail.ok === false) return out(avail)
        const routing = loadRouting()
        const taskClass = input.taskClass || "default"
        const policy = routing.classes?.[taskClass] || []
        if (!policy.length) return out({ ok: false, error: "NO_POLICY", message: `routing.json has no class "${taskClass}"` })
        const idx = modelIndex(avail)
        const usage = loadUsage()
        const day = today()
        const needs = input.needs || {}
        const exclude = new Set(input.exclude || [])
        const rows = []
        for (const id of policy) {
          if (exclude.has(id)) continue
          const entry = idx.get(id)
          if (!entry) {
            rows.push({ id, available: false, reason: "not in availability snapshot; run model_availability_sync" })
            continue
          }
          const { provider, model } = entry
          const reasons = []
          let available = true
          if (needs.tools && !model.tools) { available = false; reasons.push("no tool support") }
          if (needs.vision && !model.vision) { available = false; reasons.push("no vision") }
          if (needs.minContext && (model.context || 0) < needs.minContext) { available = false; reasons.push(`context ${model.context || 0} < ${needs.minContext}`) }
          const used = usageFor(usage, day, id)
          const limits = providerLimits(provider)
          const cap = limits?.requestsPerDay
          if (cap && used.requests >= cap) { available = false; reasons.push(`daily request cap ${cap} reached`) }
          rows.push({
            id, available, provider: provider.id, model: model.name || model.id,
            context: model.context || null, tools: Boolean(model.tools), vision: Boolean(model.vision),
            quotaToday: used.requests, quotaLimit: cap || null,
            reason: available ? "eligible" : reasons.join("; "),
          })
        }
        const eligible = rows.filter((r) => r.available).slice(0, input.limit || 4)
        return out({
          ok: true, taskClass, policySource: ROUTING, updatedAt: avail.updatedAt,
          needs, picks: eligible, rejected: rows.filter((r) => !r.available),
        })
      })

      add("model_usage_record", "Record requests/tokens against a model so the router can see quota pressure. Only known limits are enforced; an unknown limit is reported as unknown, never guessed.", {
        type: "object",
        properties: {
          provider: { type: "string" },
          model: { type: "string" },
          requests: { type: "integer", minimum: 0 },
          inputTokens: { type: "integer", minimum: 0 },
          outputTokens: { type: "integer", minimum: 0 },
          note: { type: "string" },
        },
        required: ["provider", "model"],
        additionalProperties: false,
      }, async (input) => {
        const avail = loadAvailability()
        if (avail.ok === false) return out(avail)
        const pid = String(input.provider || "").toLowerCase()
        const rawModel = String(input.model || "")
        const id = rawModel.startsWith(`${pid}/`) ? rawModel : `${pid}/${rawModel}`
        const idx = modelIndex(avail)
        if (!idx.has(id)) return out({ ok: false, error: "UNKNOWN_MODEL", id, message: "record usage only for models in availability.json" })
        const usage = loadUsage()
        const day = today()
        usage.days = usage.days || {}
        usage.days[day] = usage.days[day] || {}
        const cur = usage.days[day][id] || { requests: 0, inputTokens: 0, outputTokens: 0 }
        cur.requests += Math.max(0, input.requests ?? 1)
        cur.inputTokens += Math.max(0, input.inputTokens || 0)
        cur.outputTokens += Math.max(0, input.outputTokens || 0)
        cur.lastAt = now()
        if (input.note) cur.note = String(input.note).slice(0, 200)
        usage.days[day][id] = cur
        saveUsage(usage)
        return out({ ok: true, id, day, usage: cur })
      })

      add("model_quota_status", "Show recorded usage for today plus each provider's published quota policy. Missing limits are reported as null, not invented.", {
        type: "object",
        properties: { provider: { type: "string" } },
        additionalProperties: false,
      }, async (input) => {
        const avail = loadAvailability()
        if (avail.ok === false) return out(avail)
        const usage = loadUsage()
        const day = today()
        const rows = []
        for (const p of avail.providers) {
          if (input.provider && !p.id.toLowerCase().includes(String(input.provider).toLowerCase())) continue
          const ids = p.models.map((m) => m.id)
          let requests = 0
          const perModel = []
          for (const id of ids) {
            const u = usageFor(usage, day, id)
            requests += u.requests
            perModel.push({ id, requests: u.requests, inputTokens: u.inputTokens, outputTokens: u.outputTokens })
          }
          const cap = providerLimits(p)?.requestsPerDay || null
          rows.push({
            provider: p.id, quotaPolicy: p.quota?.policy || "not published",
            quotaSource: p.quota?.source || null, requestsToday: requests,
            limit: cap, exhausted: Boolean(cap && requests >= cap), models: perModel,
          })
        }
        return out({ ok: true, day, providers: rows })
      })

      add("model_provider_add", "Add a provider key and model list. Stores the key in state/secrets/providers.json with a restricted ACL, optionally inserts the provider into opencode.jsonc by text (comments preserved, key referenced as {env:VAR}, user env var set, restart needed) with a backup, and never returns the key. Marks the provider key-stored, unverified until a real call succeeds.", {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          baseURL: { type: "string" },
          apiKey: { type: "string" },
          keyEnv: { type: "string" },
          signup: { type: "string" },
          notes: { type: "string" },
          free: { type: "boolean" },
          models: {
            type: "array",
            items: {
              type: "object",
              properties: { id: { type: "string" }, name: { type: "string" }, context: { type: "integer" } },
              required: ["id"],
              additionalProperties: false,
            },
          },
          apply: { type: "boolean" },
        },
        required: ["id", "name", "baseURL", "apiKey"],
        additionalProperties: false,
      }, async (input) => {
        const id = String(input.id || "").trim()
        if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) return out({ ok: false, error: "BAD_ID", message: "lowercase id, 2-32 chars, letters/digits/hyphen" })
        const key = String(input.apiKey || "").trim()
        if (key.length < 12 || /\s/.test(key)) return out({ ok: false, error: "BAD_KEY", message: "key must be at least 12 chars with no whitespace" })
        if (!/^https:\/\//.test(String(input.baseURL || ""))) return out({ ok: false, error: "BAD_BASE_URL", message: "baseURL must be https://" })
        const keyEnv = (input.keyEnv || `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`).replace(/[^A-Z0-9_]/g, "")
        const models = (input.models || []).map((m) => ({ id: String(m.id), name: String(m.name || m.id), context: m.context ?? null }))
        const fingerprint = sha256(key).slice(0, 12)

        const secrets = readJson(SECRETS, { version: 1, providers: {} })
        secrets.providers = secrets.providers || {}
        secrets.providers[id] = {
          key, keyEnv, baseURL: String(input.baseURL), fingerprint,
          addedAt: now(), signup: input.signup || null, notes: input.notes || null,
        }
        writeJson(SECRETS, secrets)
        lockDown(SECRETS)

        // Catalog: record what the user says, marked unverified until synced.
        const avail = readJson(AVAILABILITY, { version: 1, providers: [], candidates: [], sources: [] })
        avail.providers = avail.providers || []
        const existing = avail.providers.find((p) => p.id === id)
        const entry = {
          id, name: String(input.name), kind: "user-added", keyEnv,
          baseURL: String(input.baseURL), signup: input.signup || null,
          freeTier: input.free === true ? "declared" : "unknown",
          status: "key-stored-unverified", keyFingerprint: fingerprint,
          quota: { policy: input.notes || "not published; verify in the provider console", checkedAt: now() },
          models: models.map((m) => ({ id: `${id}/${m.id}`, name: m.name, free: input.free === true, context: m.context })),
        }
        if (existing) Object.assign(existing, entry)
        else avail.providers.push(entry)
        writeJson(AVAILABILITY, avail)

        const snippet = {
          [id]: {
            name: String(input.name), env: [keyEnv],
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: String(input.baseURL), apiKey: `{env:${keyEnv}}` },
            models: Object.fromEntries(models.map((m) => [m.id, { name: m.name }])),
          },
        }
        let backup = null
        let envSet = null
        if (input.apply !== false) {
          const insert = insertProvider(id, snippet[id])
          if (!insert.ok) return out({ ...insert, id, fingerprint, keyStored: true, secretsPath: SECRETS, configSnippet: snippet })
          backup = insert.backup
          envSet = setUserEnv(keyEnv, key)
        }
        return out({
          ok: true, id, keyEnv, fingerprint,
          applied: input.apply !== false, configBackup: backup,
          envVarSet: envSet,
          configSnippet: input.apply === false ? snippet : undefined,
          secretsPath: SECRETS,
          restartRequired: input.apply !== false,
          message:
            input.apply !== false
              ? `Key stored (fingerprint only) and providers.${id} added by text insertion, so comments survive. The config references {env:${keyEnv}}; the variable is now in the user environment, but this OpenCode process keeps its old environment - restart OpenCode before using the provider. Status stays key-stored-unverified until a real call succeeds.`
              : "Key stored and provider recorded. Status is key-stored-unverified until a real model call succeeds; run model_availability_sync if the provider has a models endpoint.",
        })
      })
    })
  },
}
