// Subagent lane fallback: pure functions that decide WHICH model a subagent
// dispatch must land on, given what lane-health has actually observed.
//
// Why this exists: agents are pinned statically (agents/*.md frontmatter,
// opencode.jsonc `agents.<name>.model`). When that provider is 429ing, a
// subagent call with no explicit model lands on a known-dead lane: "one request
// at a time, 0 credits left today", or HTTP 429 "spare capacity is busy" with a
// 31-minute retryAfterMs, and the child sits in a retry loop while its job row
// still says running. lib/lane-health.js already computes the observed avoid
// set; this module turns "provider is unhealthy" into "use this model instead".
//
// Contract, in one sentence: never return a model whose provider is in the
// unhealthy set unless nothing is healthy at all — and then return null, never
// an invented model. A healthy model is never rewritten.
//
// Pure per call: the only I/O is reading files the caller names (agents/*.md,
// opencode.jsonc, the model catalogs). Caching is the caller's problem, so a
// long-lived plugin cannot serve a stale pin or a stale chain.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Task classes the router policy knows about. An agent maps to one class so the
// fallback walks the same ordered preference list plugins/router.js uses.
export const AGENT_CLASS = Object.freeze({
  build: "coding",
  "free-coder": "coding",
  test: "coding",
  verify: "coding",
  research: "long",
  explore: "long",
  "free-long": "long",
  "free-fast": "cheap",
  "free-reason": "reasoning",
  criticize: "reasoning",
  "free-router": "coding",
  general: "coding",
})
export const DEFAULT_TASK_CLASS = "coding"

const HOUR_MS = 60 * 60 * 1000

// ---------------------------------------------------------------- primitives

function str(v) {
  if (v === undefined || v === null) return null
  if (typeof v !== "string") return null
  const t = v.trim()
  return t ? t : null
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

export function defaultConfigDir() {
  return process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config", "opencode")
}

// A model id is "provider/model". The provider half is everything before the
// first "/" — providers may appear with a nested idi ("tokenrouter/deepseek/…"
// means provider tokenrouter, model deepseek/…). A "#variant" suffix is not part
// of the provider either.
export function PROVIDER_OF(id) {
  const s = str(id)
  if (!s) return ""
  const body = s.split("#")[0]
  const i = body.indexOf("/")
  return i === -1 ? body : body.slice(0, i)
}

function normalizeModel(m) {
  const s = str(m)
  if (s) return s
  // {providerID, model} is the shape opencode.jsonc uses.
  if (m && typeof m === "object" && !Array.isArray(m)) {
    const provider = str(m.providerID) || str(m.providerId) || str(m.provider)
    const id = str(m.model) || str(m.modelID) || str(m.modelId) || str(m.id)
    if (provider && id) return `${provider}/${id}`
    if (id) return id
  }
  return null
}

// ---------------------------------------------------------------- pins

// Strip // line comments and /* block comments outside string literals, then
// dangling commas before } or ]. A regex over the whole file would corrupt a
// description containing "https://…" and a JSONC parser is not in the standard
// library, so this walks the bytes and tracks string state.
export function stripJsonc(text) {
  const s = String(text ?? "")
  let out = ""
  let inString = false
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      out += c
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; out += c; continue }
    if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++
      out += "\n"
      continue
    }
    if (c === "/" && s[i + 1] === "*") {
      i += 2
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++
      i++
      continue
    }
    out += c
  }
  // Trailing commas, again only outside strings.
  let clean = ""
  inString = false
  esc = false
  for (let i = 0; i < out.length; i++) {
    const c = out[i]
    if (inString) {
      clean += c
      if (esc) esc = false
      else if (c === "\\") esc = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') { inString = true; clean += c; continue }
    if (c === ",") {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j])) j++
      if (out[j] === "}" || out[j] === "]") continue
    }
    clean += c
  }
  return clean
}

function parseJsonc(text) {
  try {
    return JSON.parse(stripJsonc(text))
  } catch {
    return null
  }
}

// The frontmatter block is the first `---` line through the next `---` line.
// Only `key: value` scalars are needed; anything else is ignored rather than
// guessed at.
export function frontmatterValue(text, key) {
  const lines = String(text ?? "").split(/\r?\n/)
  if (!/^---\s*$/.test(lines[0] || "")) return null
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) break
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
    if (!m) continue
    if (m[1] !== key) continue
    const value = m[2].trim().replace(/^["']|["']$/g, "")
    return value || null
  }
  return null
}

// Every agent whose model is pinned, as { agent: "provider/model" }. Agent files
// first (frontmatter `model:`), then opencode.jsonc `agents.<name>.model` —
// which wins when both exist, because an explicit config model overrides the
// markdown default.
export function agentPins(cfgDir) {
  const dir = str(cfgDir) || defaultConfigDir()
  const pins = {}

  try {
    const agentsDir = path.join(dir, "agents")
    const files = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"))
    for (const f of files) {
      const agent = f.slice(0, -3)
      let text = ""
      try { text = fs.readFileSync(path.join(agentsDir, f), "utf8") } catch { continue }
      const model = normalizeModel(frontmatterValue(text, "model"))
      if (model) pins[agent] = model
    }
  } catch {}

  try {
    const doc = parseJsonc(fs.readFileSync(path.join(dir, "opencode.jsonc"), "utf8"))
    const agents = doc && typeof doc.agents === "object" && doc.agents ? doc.agents : {}
    for (const [agent, conf] of Object.entries(agents)) {
      if (!conf || typeof conf !== "object") continue
      const model = normalizeModel(conf.model)
      if (model) pins[agent] = model
    }
  } catch {}

  return pins
}

// ---------------------------------------------------------------- deny list

// Hard, time-boxed provider deny list: state/lane/deny-providers.json
//   {"providers":["freepi"],"until":"2026-12-09T00:00:00Z","reason":"…"}
// A denied provider is unhealthy no matter what lane events say (or don't say):
// an observed-events-only rule cannot stop a dispatch onto a provider that is
// failing silently. Expiry is authoritative: an `until` in the past (or one that
// cannot be parsed) yields an empty Set, so a deny can never outlive its day.
// Missing or malformed file: empty Set, never a throw.
//
// Returns a Set of lowercased provider ids with a `.reasons` property
// ({ provider: "…" }) so the resolver can report WHY, not just refuse.
export function loadDenyList(cfgDir, nowMs = Date.now()) {
  const dir = str(cfgDir) || defaultConfigDir()
  const doc = readJsonFile(path.join(dir, "state", "lane", "deny-providers.json"), null)
  const out = new Set()
  out.reasons = {}
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out

  const untilRaw = doc.until
  let untilMs = null
  if (untilRaw !== undefined && untilRaw !== null && untilRaw !== "") {
    untilMs = typeof untilRaw === "number" ? untilRaw : Date.parse(String(untilRaw))
    // Expired (or unreadable expiry) must not persist.
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) return out
  }

  const reason = str(doc.reason) || "provider denied"
  const untilText = untilMs === null ? "" : ` until ${new Date(untilMs).toISOString()}`
  const providers = Array.isArray(doc.providers) ? doc.providers : []
  for (const raw of providers) {
    const id = str(raw)
    if (!id) continue
    const provider = id.toLowerCase()
    out.add(provider)
    out.reasons[provider] = `${provider} denied${untilText}: ${reason}`
  }
  return out
}

// ---------------------------------------------------------------- health

function fmtTime(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return "unknown"
  return new Date(t).toISOString().slice(11, 16) + "Z"
}

function providerOfLane(lane) {
  const at = lane.indexOf("@")
  if (at === -1) return ""
  const body = lane.slice(at + 1)
  const slash = body.indexOf("/")
  return slash === -1 ? body : body.slice(0, slash)
}

// Which providers have a lane in the observed avoid set — the same rule
// lib/lane-health.js recommend() uses, lifted to provider granularity: 2+ stops
// in the last hour, 1 stop in the last hour, or any 429 in the last hour.
// opts.deny (Set or array) is authoritative, not another observation: every
// denied provider is unhealthy even when the rollup is empty, and its deny
// reason is recorded first so an event reason can only be appended.
//
// Returns a Set (so `.has(provider)` is cheap) with a `.reasons` property
// ({ provider: "2 stops within the hour; 429 at 05:07Z" }) so the caller can
// report WHY instead of just refusing.
export function unhealthyProviders(rollup, nowMs = Date.now(), opts = {}) {
  const stopLimit = Number.isFinite(Number(opts.stopLimit)) ? Number(opts.stopLimit) : 2
  const out = new Set()
  const reasons = {}
  const hour = rollup && rollup.window1h && rollup.window1h.lanes
  const day = (rollup && rollup.window24h && rollup.window24h.lanes) || {}

  const note = (provider, reason) => {
    if (!provider) return
    out.add(provider)
    if (!reasons[provider]) reasons[provider] = reason
    else if (!reasons[provider].includes(reason)) reasons[provider] += `; ${reason}`
  }

  // Hard deny first: it must survive an empty rollup and outrank any observed
  // reason for the same provider.
  const deny = opts.deny instanceof Set ? opts.deny : new Set(Array.isArray(opts.deny) ? opts.deny : [])
  const denyReasons = {
    ...((deny && deny.reasons) || {}),
    ...(opts.denyReasons && typeof opts.denyReasons === "object" ? opts.denyReasons : {}),
  }
  for (const raw of deny) {
    const id = str(raw)
    if (!id) continue
    const provider = id.toLowerCase()
    note(provider, denyReasons[raw] || denyReasons[provider] || `${provider} denied`)
  }

  if (hour && typeof hour === "object") {
    for (const [lane, w] of Object.entries(hour)) {
      const stopped = Number(w && w.stopped) || 0
      const count429 = Number(w && w.count429) || 0
      const provider = providerOfLane(lane)
      if (!provider) continue
      if (stopped >= stopLimit) note(provider, `${stopped} stops within the hour`)
      else if (stopped === 1) note(provider, `stopped at ${fmtTime(w.lastStop)}`)
      if (count429 > 0) note(provider, `429 at ${fmtTime(w.last429)}`)
    }
    out.reasons = reasons
    return out
  }

  // No 1h window supplied: derive it from the 24h lanes so a caller that only
  // has a coarse rollup still gets an honest answer rather than an empty set.
  const since = nowMs - HOUR_MS
  for (const [lane, w] of Object.entries(day)) {
    const provider = providerOfLane(lane)
    if (!provider) continue
    const stopMs = Date.parse(w && w.lastStop)
    const errMs = Date.parse(w && w.last429)
    if (Number.isFinite(stopMs) && stopMs >= since && (Number(w.stopped) || 0) >= stopLimit) {
      note(provider, `${Number(w.stopped) || 0} stops within the hour`)
    } else if (Number.isFinite(stopMs) && stopMs >= since) {
      note(provider, `stopped at ${fmtTime(w.lastStop)}`)
    }
    if (Number.isFinite(errMs) && errMs >= since) note(provider, `429 at ${fmtTime(w.last429)}`)
  }
  out.reasons = reasons
  return out
}

// ---------------------------------------------------------------- catalog

// Same id format as plugins/router.js modelIndex(): deepai-free/<id> only for
// zero-cost non-premier models, freepi/<id> only for free/free_unlimited, and
// the curated FreeLLMAPI names. Duplicated deliberately — router.js is a plugin
// with no exported helpers, and importing it would execute its hooks.
const FREELM_CURATED = {
  "auto": 200000, "auto:fast": 128000, "auto:smart": 200000,
  "deepseek-v4-flash": 800000, "nemotron-3.5-lightning": 838860,
  "nemotron-3.5-super-vl": 800000, "nemotron-3-ultra-550b": 800000,
  "qwen3.8-27b": 209600, "qwen3.7-flash": 209715,
  "gemma-4-31b": 209715, "gpt-oss-120b": 104857, "llama-3.3-70b": 104857,
}

export function catalogIndex(stateDir) {
  const dir = str(stateDir) || path.join(defaultConfigDir(), "state")
  const read = (name) => readJsonFile(path.join(dir, name), null)
  const out = {}

  // router.js names this deepai-catalog.json; older notes call it
  // deepai-models.json. Accept both, same rows.
  const deepai = read("deepai-models.json") || read("deepai-catalog.json") || {}
  for (const m of Array.isArray(deepai.models) ? deepai.models : []) {
    if (!m || !str(m.id)) continue
    if (String(m.theosPerRequest) !== "0" || m.premier) continue
    out[`deepai-free/${m.id}`] = { provider: "deepai-free", id: String(m.id) }
  }

  const freepi = read("freepi-models.json") || {}
  for (const m of Array.isArray(freepi.models) ? freepi.models : []) {
    if (!m || !str(m.id)) continue
    if (!["free", "free_unlimited"].includes(m.access)) continue
    out[`freepi/${m.id}`] = { provider: "freepi", id: String(m.id) }
  }

  const fl = read("freellmapi-models.json") || {}
  const byId = Object.fromEntries((Array.isArray(fl.models) ? fl.models : []).map((m) => [m && m.id, m]))
  for (const id of Object.keys(FREELM_CURATED)) {
    const row = byId[id]
    out[`freellmapi/${id}`] = { provider: "freellmapi", id, name: (row && row.name) || id }
  }

  return out
}

// ---------------------------------------------------------------- chain

// Ordered candidate models for a task class: the editable policy list first, in
// that order, then every catalog model not already listed (healthy providers
// before unhealthy ones when healthOrder says so). Candidates from an unhealthy
// provider are KEPT in the list with kept:false — a degraded order is still
// better than no order — and the first kept:true is the pick.
export function chainFor(taskClass, opts = {}) {
  const { policy, unhealthy, healthOrder, catalog } = opts
  const cls = str(taskClass) && taskClass ? taskClass : DEFAULT_TASK_CLASS
  const classes = policy && typeof policy === "object" && policy.classes ? policy.classes : {}
  const preferred = Array.isArray(classes[cls])
    ? classes[cls]
    : Array.isArray(classes[DEFAULT_TASK_CLASS]) ? classes[DEFAULT_TASK_CLASS] : []
  const index = catalog && typeof catalog === "object" ? catalog : catalogIndex()
  const bad = unhealthy instanceof Set ? unhealthy : new Set(Array.isArray(unhealthy) ? unhealthy : [])

  const seen = new Set()
  const out = []
  const push = (id) => {
    const key = str(id)
    if (!key || seen.has(key)) return
    seen.add(key)
    const provider = PROVIDER_OF(key)
    const model = key.slice(provider.length + 1)
    out.push({ id: key, provider, model, rank: out.length, kept: !bad.has(provider) })
  }

  preferred.forEach(push)

  const order = Array.isArray(healthOrder) ? healthOrder : []
  const orderIndex = new Map(order.map((p, i) => [p, i]))
  const rest = Object.keys(index)
    .filter((id) => !seen.has(id))
    .map((id, i) => ({ id, i, provider: index[id] && index[id].provider }))
    .sort((a, b) => {
      const ia = orderIndex.has(a.provider) ? orderIndex.get(a.provider) : order.length
      const ib = orderIndex.has(b.provider) ? orderIndex.get(b.provider) : order.length
      if (ia !== ib) return ia - ib
      return a.i - b.i
    })
  for (const row of rest) push(row.id)

  return out
}

// ---------------------------------------------------------------- resolve

// Fold a deny list into an unhealthy Set without mutating the caller's Set.
// Deny reasons win over observed-event reasons: a hard stop is the honest
// explanation for the switch.
function mergeDeny(unhealthy, deny, denyReasons) {
  const base = unhealthy instanceof Set ? unhealthy : new Set(Array.isArray(unhealthy) ? unhealthy : [])
  const denySet = deny instanceof Set ? deny : new Set(Array.isArray(deny) ? deny : [])
  if (denySet.size === 0) return base
  const merged = new Set(base)
  const reasons = {
    ...(base.reasons || {}),
    ...(denySet.reasons || {}),
    ...(denyReasons && typeof denyReasons === "object" ? denyReasons : {}),
  }
  for (const raw of denySet) {
    const id = str(raw)
    if (id) merged.add(id.toLowerCase())
  }
  merged.reasons = reasons
  return merged
}

// The one decision a dispatch needs. source says exactly what happened:
//   explicit           caller asked for a model, its provider is healthy: untouched
//   explicit-replaced  caller asked for a dead model: replaced with the first healthy candidate
//   pin                no explicit model, the agent's pinned provider is healthy
//   fallback           no explicit model, the pinned provider is unhealthy: replaced
//   none               nothing healthy: model:null — the caller must refuse, never dispatch
// `deny` (Set or array, optionally carrying `.reasons` from loadDenyList) is
// folded in here as well, so a denied provider can never be returned even if a
// caller passed an unhealthy set that missed it.
export function resolveDispatch(input = {}) {
  const { agent, requestedModel, pin, taskClass, unhealthy, policy, healthOrder, catalog, deny, denyReasons } = input
  const cls = str(taskClass) || AGENT_CLASS[str(agent)] || DEFAULT_TASK_CLASS
  const bad = mergeDeny(unhealthy, deny, denyReasons)
  const reasons = (bad && bad.reasons) || {}
  const reasonFor = (provider) => reasons[provider] || (provider && bad.has(provider) ? "unhealthy" : null)

  const chain = chainFor(cls, { policy, unhealthy: bad, healthOrder, catalog })
  const pick = chain.find((c) => c.kept) || null

  const explicit = normalizeModel(requestedModel)
  if (explicit) {
    const provider = PROVIDER_OF(explicit)
    if (!bad.has(provider)) return { model: explicit, source: "explicit", from: null, reason: null }
    if (!pick) return { model: null, source: "none", from: explicit, reason: reasonFor(provider) }
    return { model: pick.id, source: "explicit-replaced", from: explicit, reason: reasonFor(provider) }
  }

  const pinned = normalizeModel(pin)
  if (pinned) {
    const provider = PROVIDER_OF(pinned)
    if (!bad.has(provider)) return { model: pinned, source: "pin", from: null, reason: null }
    if (!pick) return { model: null, source: "none", from: pinned, reason: reasonFor(provider) }
    return { model: pick.id, source: "fallback", from: pinned, reason: reasonFor(provider) }
  }

  // No explicit model and no pin at all: the class default is the only honest
  // choice, and only when something is actually healthy. When the head of the
  // chain was skipped, the reason says why.
  if (pick) {
    const head = chain[0]
    return { model: pick.id, source: "fallback", from: null, reason: head && !head.kept ? reasonFor(head.provider) : null }
  }
  return { model: null, source: "none", from: null, reason: null }
}
