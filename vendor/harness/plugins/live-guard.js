// Live harness guard.
//
// Prompt rules alone do not change behaviour: the first real audit showed a
// session doing 12 shell calls itself with zero delegation and zero memory
// writes, while its system prompt politely asked for both. This plugin makes
// those two things observable and puts the result back in front of the model
// every turn:
//
//   LIVE HARNESS [chat]: 12 calls / 7 heavy · 0 delegated · 0 memory writes
//   DELEGATION DEBT: 7 heavy calls in-house with no subagent. Route the next
//   mechanical chunk to free-fast or free-coder; keep only judgement here.
//   MEMORY CLOSE-OUT PENDING: no memory write this task. One `memory` batch
//   before you finish, global in chat / project store in Factory.
//
// It also records capability failures seen in the session (an MCP/tool that
// errored) so an unresolved failure is visible rather than silently absorbed.
//
// Deterministic, model-free, and cheap: one small JSON per session in state/,
// written on tool completion, read once per turn. Every path is wrapped so the
// plugin can never break a session.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readEvents, rollup, recommend, directive, appendRecord, fleetLine } from "../lib/lane-health.js"
import { AGENT_CLASS, agentPins, loadDenyList, resolveDispatch, unhealthyProviders } from "../lib/subagent-lanes.js"

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const STATE_DIR = path.join(GLOBAL_CONFIG, "state", "live")
// The measured lane history the delegation copy is built from (lane-health's
// capture). Same install root as STATE_DIR, never opencode.db.
const LANE_DIR = path.join(GLOBAL_CONFIG, "state", "lane")
// The router's ordered per-class preference list, same file plugins/router.js
// edits. Read (not written) here so a fallback lands on the model the router
// would have picked.
const POLICY_PATH = path.join(GLOBAL_CONFIG, "state", "router-policy.json")
const SCOPES = path.join(GLOBAL_CONFIG, "factory", "session-scopes.json")
const CAPABILITY_TOOLS = path.join(STATE_DIR, "capability-tools.json")
const CAPABILITY_TOOLS_MAX = 64 * 1024

const HEAVY = new Set(["shell", "write", "edit", "patch", "multiedit"])
const MEMORY_TOOLS = /^(memory|memory_save|memory_edit|memory_forget|memory_restore)$/
const CAPABILITY_TOOL = /mcp|searxng|browse|graphify|docker|websearch|webfetch|skill/i
const CAPABILITY_ERROR = /not connected|pairing refused|unauthorized|401|403|does not exist|not found|failed|timeout|ECONN|ENOTFOUND|unavailable/i

const cache = new Map() // sessionID -> {at, parentID, mode}

// Agent model pins (agents/*.md frontmatter + opencode.jsonc agents.*.model).
// Parsing the directory on every dispatch would be wasteful, so the map lives
// for 60 s: a pin edited mid-task is picked up on the next minute, never on
// every call, and never by a stale long-lived copy.
const PIN_CACHE_MS = 60 * 1000
let pinCache = { at: 0, pins: {} }
function pinsNow() {
  if (pinCache.at && Date.now() - pinCache.at < PIN_CACHE_MS) return pinCache.pins
  try {
    pinCache = { at: Date.now(), pins: agentPins(GLOBAL_CONFIG) }
  } catch {
    pinCache = { at: Date.now(), pins: pinCache.pins || {} }
  }
  return pinCache.pins
}

// Provider deny list (state/lane/deny-providers.json, day-scoped). Same 60 s
// rule as pins: an expiry or a new deny is picked up within a minute, never by
// a stale long-lived copy, and a read failure keeps the last known list.
let denyCache = { at: 0, deny: new Set() }
function denyNow() {
  if (denyCache.at && Date.now() - denyCache.at < PIN_CACHE_MS) return denyCache.deny
  try {
    denyCache = { at: Date.now(), deny: loadDenyList(GLOBAL_CONFIG, Date.now()) }
  } catch {
    denyCache = { at: Date.now(), deny: denyCache.deny || new Set() }
  }
  return denyCache.deny
}

// Fleet status line (open children, silence, STALL). The context hook fires on
// every model call, and the events file can be ~100 KB, so the line lives 60 s
// per process: the same minute never re-reads the files. state/lane/watch.json
// (written by lane-watch.py every 5 min from the DB) is read under that same
// 60 s cache and only trusted while its `at` is at most 15 min old; a missing,
// stale or malformed watch file falls back to the event-derived line, which
// says source=events. A failure keeps the last line rather than hiding the
// signal.
const FLEET_CACHE_MS = 60 * 1000
const WATCH_MAX_AGE_MS = 15 * 60 * 1000
const FLEET_UNKNOWN = { line: "FLEET: unknown", watchAgeMin: null, source: "unknown" }
let fleetCache = { at: 0, result: FLEET_UNKNOWN }
function fleetNow() {
  const now = Date.now()
  if (fleetCache.at && now - fleetCache.at < FLEET_CACHE_MS) return fleetCache.result
  let result = FLEET_UNKNOWN
  try {
    const { events } = readEvents(LANE_DIR)
    const deny = denyNow()
    const denyDoc = readJson(path.join(GLOBAL_CONFIG, "state", "lane", "deny-providers.json"), null)
    const denyUntil = {}
    if (deny && deny.size && denyDoc && denyDoc.until !== undefined && denyDoc.until !== null) {
      for (const p of deny) denyUntil[p] = denyDoc.until
    }
    // The authoritative open set, when the watchdog's snapshot is fresh.
    // Everything about this read is optional: no file, bad JSON, a bad `at`
    // or an old `at` all just mean "pass nothing" and keep the event fallback.
    const watch = readJson(path.join(LANE_DIR, "watch.json"), null)
    let openChildren
    let watchAgeMin = null
    if (watch && typeof watch === "object" && Array.isArray(watch.open)) {
      const at = Date.parse(watch.at)
      if (Number.isFinite(at)) {
        watchAgeMin = Math.max(0, Math.round((now - at) / 60000))
        if (now - at <= WATCH_MAX_AGE_MS) openChildren = watch.open
      }
    }
    const line = fleetLine(events, now, { deny, denyUntil, openChildren })
    result = { line, watchAgeMin, source: openChildren ? "watch" : "events" }
  } catch {}
  fleetCache = { at: now, result }
  return result
}

// How a dispatch into a known-dead lane is handled. "mutate" rewrites
// event.input.model to the healthy substitute; "throw" refuses and names the
// model to pass. Which one is real depends on whether this OpenCode build
// honours a before-hook mutation of event.input — proven by a live probe, not
// assumed; see the task report.
const LANE_SUBSTITUTE_MODE = "mutate"

// The lanes that actually save money: every one is pinned to a specific free
// model in opencode.jsonc or its own frontmatter. A delegation to an agent with
// no pinned model inherits the parent's model and buys nothing, so it does not
// discharge the delegation requirement. Keep this list in sync with the pinning:
// general/explore are built-ins overridden in opencode.jsonc, the rest are
// agent files, and free-* are config-defined.
const SELECTED_AGENTS = new Set([
  "free-fast", "free-coder", "free-reason", "free-long", "free-router",
  "build", "test", "verify", "research", "criticize",
  "general", "explore",
])

// A user can always tell Kraken to do the work itself. The override is read
// from the admitted prompt text (never from model output), lives for that task
// epoch, and is the only way out of the delegation block.
const OVERRIDE = /\b(do it yourself|without delegating|no subagents?|skip delegation|don'?t delegate)\b/i
const DELEGATION_BLOCK_AT = 6      // heavy calls before the share gate applies
const DELEGATION_BLOCK_MAX = 3     // never deadlock a session: after 3 refusals, allow
const DELEGATION_SHARE_MIN = 0.25  // refuse while <25% of heavy work ran in pinned children

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }) }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }

const EXTRACT_MAX_DEPTH = 6
const EXTRACT_MAX_STRING = 1000

// Tool results arrive in every shape a provider feels like: prose, content
// parts, nested metadata. Flatten every string out of the value (bounded, never
// throwing) so one pattern can find the child session id anywhere in it.
export function extractText(value, depth = 0, key = "") {
  try {
    if (depth > EXTRACT_MAX_DEPTH) return ""
    if (typeof value === "string") {
      if (value.length > EXTRACT_MAX_STRING && /base64|data/i.test(key)) return ""
      return value
    }
    if (value === null || value === undefined) return ""
    if (typeof value !== "object") return String(value)
    if (Array.isArray(value)) {
      return value.map((v) => extractText(v, depth + 1, key)).filter(Boolean).join("\n")
    }
    return Object.entries(value)
      .map(([k, v]) => extractText(v, depth + 1, k))
      .filter(Boolean)
      .join("\n")
  } catch {
    return ""
  }
}

// A parsed JSON result may carry the id directly or nested under a wrapper
// ({state:{metadata:{sessionID}}}). Walk a bounded depth for it.
function findSessionId(value, depth = 0) {
  try {
    if (depth > 4 || value === null || typeof value !== "object") return null
    if (Array.isArray(value)) {
      for (const v of value) {
        const hit = findSessionId(v, depth + 1)
        if (hit) return hit
      }
      return null
    }
    for (const key of ["sessionID", "sessionId"]) {
      const v = value[key]
      if (typeof v === "string" && v.startsWith("ses_")) return v
    }
    for (const v of Object.values(value)) {
      const hit = findSessionId(v, depth + 1)
      if (hit) return hit
    }
  } catch {}
  return null
}

// Prose can mention several ids; the one next to the words "session id" is the
// child's.
function pickSessionMatch(text, matches) {
  const marker = /session\s*id/i.exec(text)
  if (!marker) return matches[0]
  let best = matches[0]
  let bestDist = Infinity
  for (const m of matches) {
    const dist = Math.abs(text.indexOf(m) - marker.index)
    if (dist < bestDist) { bestDist = dist; best = m }
  }
  return best
}
function writeJson(p, obj) {
  try {
    ensureDir(path.dirname(p))
    const tmp = `${p}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(obj))
    fs.renameSync(tmp, p)
  } catch {}
}

function fileFor(sessionID) { return path.join(STATE_DIR, String(sessionID).replace(/[^a-zA-Z0-9_-]/g, "_") + ".json") }

function blank(sessionID) {
  return {
    sessionID, epoch: 0, startedAt: new Date().toISOString(),
    calls: 0, heavy: 0, delegated: [], memoryWrites: 0, capabilities: [],
    blocks: 0, override: false,
    tools: {}, updatedAt: new Date().toISOString(),
  }
}

function load(sessionID) {
  const s = readJson(fileFor(sessionID), null)
  return s && s.sessionID === sessionID ? s : blank(sessionID)
}
function save(state) {
  state.updatedAt = new Date().toISOString()
  writeJson(fileFor(state.sessionID), state)
}

// A child's heavy count lives in the child's own ledger. execute.after fires
// when the subagent CALL returns - for a background child that is immediate,
// before it has done anything - so the value captured at that moment is always
// 0. Read the child's state lazily, at gate time, instead.
function childHeavyOf(d) {
  const stored = Number((d && d.childHeavy) || 0)
  const id = d && d.childSessionID
  if (!id) return stored
  const s = readJson(fileFor(id), null)
  const live = s && Number.isFinite(Number(s.heavy)) ? Number(s.heavy) : 0
  return Math.max(stored, live)
}

// Presence of a delegation is not value: a review-only child moves no
// shell/write work, yet it used to clear the gate. Measure the share of heavy
// work that actually ran in pinned children, over the parent's own heavy calls
// plus every child's, so the gate can refuse when the delegation was cosmetic.
function shareOf(state) {
  const delegated = state.delegated || []
  const selected = delegated.filter((d) => SELECTED_AGENTS.has(String(d.agent || "")))
  const pinnedHeavy = selected.reduce((n, d) => n + childHeavyOf(d), 0)
  const allChildHeavy = delegated.reduce((n, d) => n + childHeavyOf(d), 0)
  const totalHeavy = state.heavy + allChildHeavy
  const share = totalHeavy > 0 ? pinnedHeavy / totalHeavy : 0
  return { delegated, selected, pinnedHeavy, allChildHeavy, totalHeavy, share, sharePct: Math.round(share * 100) }
}

// Global per-tool capability timestamps: the stop rule (step 5) reads this to
// decide whether a capability last worked or failed. Read-modify-write, atomic,
// size-bounded, and never allowed to throw into a session.
function noteCapabilityTool(name, ok, error) {
  try {
    let size = 0
    try { size = fs.statSync(CAPABILITY_TOOLS).size } catch {}
    if (size > CAPABILITY_TOOLS_MAX) return
    const doc = readJson(CAPABILITY_TOOLS, null) || { version: 1, tools: {} }
    if (!doc.tools || typeof doc.tools !== "object") doc.tools = {}
    const prev = doc.tools[name] || {}
    const at = new Date().toISOString()
    doc.version = 1
    doc.tools[name] = ok
      ? { lastOk: at, lastFail: prev.lastFail ?? null, lastError: prev.lastError ?? "" }
      : { lastOk: prev.lastOk ?? null, lastFail: at, lastError: String(error || "error").slice(0, 200) }
    if (Buffer.byteLength(JSON.stringify(doc)) > CAPABILITY_TOOLS_MAX) return
    writeJson(CAPABILITY_TOOLS, doc)
  } catch {}
}

function modeOf(sessionID) {
  const hit = cache.get(sessionID)
  if (hit && Date.now() - hit.at < 5000) return hit
  const scopes = readJson(SCOPES, {}) || {}
  const bound = scopes[sessionID]?.dir
  let mode = "chat"
  if (bound) {
    const st = readJson(path.join(bound, ".opencode/factory/state.json"), null)
    if (st && !["DONE", "STOPPED"].includes(String(st.phase || ""))) mode = "factory"
  }
  const info = { at: Date.now(), mode, project: bound || null }
  cache.set(sessionID, info)
  return info
}

function compactList(items, max) {
  const uniq = [...new Set(items.filter(Boolean))]
  if (uniq.length <= max) return uniq.join(", ")
  return uniq.slice(0, max).join(", ") + `, +${uniq.length - max}`
}

// Which lane class this session's own tool mix belongs to, so the directive
// names a lane that fits the work being done:
//   any write/edit/patch  => implementation
//   else any shell        => mechanical
//   else (reads/searches) => research
// A session with no recorded tool call at all is implementation: the common
// case here is work, not reading, and inventing "research" for an empty ledger
// would mislabel it.
export function taskClassOf(state) {
  try {
    const tools = state && state.tools && typeof state.tools === "object" ? state.tools : {}
    const names = Object.keys(tools).filter((n) => Number(tools[n]) > 0)
    if (!names.length) return "implementation"
    if (names.some((n) => /^(write|edit|patch|multiedit)$/i.test(n))) return "implementation"
    if (names.some((n) => /^shell$/i.test(n))) return "mechanical"
    return "research"
  } catch {
    return "implementation"
  }
}

// One measured LANES line per session, or null when there is no lane evidence.
// The events read + rollup are cached for 15s per (session, class) so a hot
// event loop does not re-read the capture file on every call; the share is
// never cached - it is recomputed from this session's ledger on every call.
const LANE_CACHE_MS = 15 * 1000
const laneCache = new Map() // `${sessionID}|${taskClass}` -> { at, rollup }

export function laneDirective(state, sessionID) {
  try {
    const taskClass = taskClassOf(state)
    const key = `${sessionID}|${taskClass}`
    const now = Date.now()
    let hit = laneCache.get(key)
    if (!hit || now - hit.at > LANE_CACHE_MS) {
      const { events } = readEvents(LANE_DIR)
      if (!Array.isArray(events) || events.length === 0) return null
      const r = rollup(events, now)
      // No preferred lane measured for this class: keep the static sentence.
      const rec = recommend(r, taskClass)
      if (!rec || !Array.isArray(rec.preferred) || rec.preferred.length === 0) return null
      hit = { at: now, rollup: r }
      laneCache.set(key, hit)
      if (laneCache.size > 64) {
        for (const [k, v] of laneCache) if (now - v.at > LANE_CACHE_MS) laneCache.delete(k)
      }
    }
    const { pinnedHeavy, totalHeavy, sharePct } = shareOf(state) // live, never cached
    const line = directive(hit.rollup, { taskClass, share: { pinned: pinnedHeavy, total: totalHeavy, sharePct } })
    return line && /^LANES:/.test(line) ? line : null
  } catch {
    return null
  }
}

// Automatic lane fallback for subagent dispatch. The problem it fixes: agents
// are pinned statically, so `subagent(agent:"build")` with no model lands on
// freepi while freepi reports "0 credits left today" or 429s with a 31-minute
// retry window, and the child retries in place while its job row says running.
// The rule is narrow and evidence-based:
//   * only the subagent tool is touched, and only when the provider that would
//     receive the dispatch is observed unhealthy by lane-health (2+ stops in the
//     last hour, a stop in the last hour, or any 429 in the last hour) OR is on
//     the hard deny list (state/lane/deny-providers.json, day-scoped);
//   * a healthy model is never rewritten;
//   * when nothing is healthy the call is refused rather than dispatched.
function laneFallback(event, sid) {
  const input = event && event.input
  if (!input || typeof input !== "object") return
  const agent = String(input.agent || "")
  const requested = input.model === undefined ? null : input.model
  const pin = pinsNow()[agent] || null
  const taskClass = AGENT_CLASS[agent] || "coding"

  const now = Date.now()
  const deny = denyNow()
  let events = []
  try {
    const read = readEvents(LANE_DIR)
    events = Array.isArray(read && read.events) ? read.events : []
  } catch {
    // An unreadable capture file must not disable a hard deny; it only means
    // there is no observed evidence to add.
    if (!deny || deny.size === 0) return
  }
  if (events.length === 0 && (!deny || deny.size === 0)) return

  const unhealthy = unhealthyProviders(rollup(events, now), now, { deny })
  if (!unhealthy || unhealthy.size === 0) return

  const decision = resolveDispatch({
    agent, requestedModel: requested, pin, taskClass, unhealthy,
    policy: readJson(POLICY_PATH, null),
  })
  if (!decision || decision.source === "explicit" || decision.source === "pin") return

  const reasonText = Object.entries(unhealthy.reasons || {})
    .map(([provider, reason]) => `${provider} ${reason}`)
    .join("; ")
    .slice(0, 200)

  if (decision.source === "none") {
    throw new Error(
      `LANE_FALLBACK_EXHAUSTED: every candidate for ${taskClass} is currently unhealthy (${reasonText || "observed 429/stop"}). ` +
      `Wait for the retry window or pass a model explicitly.`
    )
  }

  // fallback / explicit-replaced: the model that would have been dispatched
  // belongs to a provider lane-health has just seen fail.
  if (LANE_SUBSTITUTE_MODE === "throw") {
    throw new Error(
      decision.source === "explicit-replaced"
        ? `LANE_SUBSTITUTE_REQUIRED: model ${decision.from} is on an unhealthy provider (${decision.reason || "observed stop/429"}); ` +
          `dispatch with model:"${decision.model}" instead.`
        : `LANE_SUBSTITUTE_REQUIRED: ${agent || "this agent"} is pinned to ${decision.from || pin || "an unpinned model"}, whose provider is 429ing ` +
          `(${decision.reason || "observed stop/429"}); dispatch with model:"${decision.model}" instead.`
    )
  }

  try { input.model = decision.model } catch { return }
  // One line per rewrite so the substitution is auditable after the fact: a
  // child that still dies on the old provider is then a fact about this build,
  // not a mystery about the plugin.
  try {
    appendRecord(LANE_DIR, {
      at: new Date().toISOString(), type: "delegate.model", session: sid,
      agent, taskClass, from: decision.from, to: decision.model,
      source: decision.source, reason: decision.reason,
    })
  } catch {}
}

function injectText(state, sessionID) {
  // Nothing to say before any work happened.
  if (state.calls < 3) return null
  const info = modeOf(sessionID)
  const { delegated, selected, pinnedHeavy, allChildHeavy, totalHeavy, share, sharePct } = shareOf(state)
  const failed = (state.capabilities || []).filter((c) => c.status !== "resolved")
  const head = `LIVE HARNESS [${info.mode}]: ${state.calls} tool calls / ${state.heavy} heavy+${allChildHeavy} child · ${delegated.length} delegated (${selected.length} selected) · share ${sharePct}% (${pinnedHeavy}/${totalHeavy}) · ${state.memoryWrites} memory write${state.memoryWrites === 1 ? "" : "s"}${failed.length ? ` · ${failed.length} unresolved capability failure${failed.length === 1 ? "" : "s"}` : ""}`

  const lines = [head]

  if (state.heavy >= 5 && totalHeavy > 0 && share < DELEGATION_SHARE_MIN) {
    if (delegated.length === 0) {
      // The lane list is measured when evidence exists (preferred lane that
      // succeeded lately, lane that stopped in the last hour); otherwise the
      // session gets the same static sentence it always did. A lane-health read
      // failure must never change the gate, only the copy.
      const laneLine = laneDirective(state, sessionID)
      lines.push(
        `DELEGATION DEBT: ${state.heavy} heavy calls done in-house, no subagent. ` +
        (laneLine
          ? `${laneLine} Keep judgement and final acceptance here.`
          : `Route the next mechanical chunk to free-fast (ling-3.0-flash) or free-coder (deepseek-v4.1-flash), ` +
            `bulk reading to free-long, review to free-reason. Keep judgement and final acceptance here.`)
      )
    } else if (state.heavy >= 10) {
      lines.push(
        `DELEGATION SHARE: ${sharePct}% of heavy work ran in pinned children (${pinnedHeavy}/${totalHeavy}); ` +
        `below the 25% floor. Move the implementation itself, not just a review.`
      )
    }
  }

  if (state.calls >= 8 && state.memoryWrites === 0) {
    lines.push(
      `MEMORY CLOSE-OUT PENDING: no memory write in this task. Before finishing, write ONE \`memory\` batch ` +
      `(${info.mode === "factory" ? "project store: <project>/.opencode/factory/memory" : "global store"}) ` +
      `with the durable fact this task produced - or say plainly that nothing was learned. No task logs.`
    )
  }

  if (failed.length) {
    const names = compactList(failed.map((c) => c.tool), 3)
    lines.push(`CAPABILITY FAILURE UNRESOLVED: ${names}. Repair it and verify with a real call, adopt a replacement, or state the gap and its cost. Do not quietly work around it.`)
  }

  return lines.join("\n")
}

export default {
  id: "kraken-live-guard",
  async setup(ctx) {
    // A new user message starts a new task: reset this session's counters so
    // debt is never inherited from an unrelated earlier task.
    try {
      await ctx.session.hook("prompt", (event) => {
        try {
          const sid = event?.sessionID
          if (!sid) return
          const prev = load(sid)
          const text = String(event?.prompt?.text || "")
          save({ ...blank(sid), epoch: (prev.epoch || 0) + 1, override: OVERRIDE.test(text) })
        } catch {}
      })
    } catch {}

    // Enforcement: a task that keeps doing heavy work in-house after the debt
    // threshold is refused, with the exact lanes to use. This is the normal-mode
    // equivalent of Factory's FACTORY_ROUTER_BLOCK, and it is why the rule is a
    // behaviour instead of a suggestion. Only product-shaped tools are blocked
    // (shell/write/edit/patch); reading, searching and spawning a subagent are
    // always allowed, so the session can always comply. A user override ("do it
    // yourself") or three refusals release it.
    try {
      await ctx.tool.hook("execute.before", async (event) => {
        try {
          const sid = event?.sessionID
          const name = String(event?.tool || "")
          if (!sid) return
          // Automatic lane fallback: a subagent dispatch that would land on a
          // provider lane-health has just seen 429ing/stopping is rewritten to
          // the first healthy candidate (or refused when nothing is healthy).
          // Runs inside this same hook, before the heavy-tool gate; it never
          // touches the share/threshold/refusal semantics below.
          if (name === "subagent") {
            try {
              laneFallback(event, sid)
            } catch (e) {
              if (/^LANE_(FALLBACK_EXHAUSTED|SUBSTITUTE_REQUIRED)/.test(String(e?.message || e))) throw e
            }
            return
          }
          if (!HEAVY.has(name)) return
          // A child session IS the delegation. Gating it deadlocks the task:
          // nested subagents are depth-limited (experimental.subagent_depth = 1),
          // so a blocked child has no legal way to comply. This bug blocked a
          // real free-coder run during the audit.
          try {
            const s = await ctx.session.get({ sessionID: sid })
            if (s?.parentID) return
          } catch {}
          const info = modeOf(sid)
          if (info.mode === "factory") return // Factory has its own router block
          const state = load(sid)
          if (state.override) return
          // A delegation only discharges the debt if it moved real heavy work
          // into a model-pinned lane. Measure the share of heavy work that ran
          // in pinned children (parent heavy + every child's heavy), not the
          // presence of a subagent call.
          const { delegated, pinnedHeavy, totalHeavy, share, sharePct } = shareOf(state)
          if (state.heavy < DELEGATION_BLOCK_AT) return
          if (share >= DELEGATION_SHARE_MIN) return
          if ((state.blocks || 0) >= DELEGATION_BLOCK_MAX) return
          state.blocks = (state.blocks || 0) + 1
          save(state)
          if (delegated.length === 0) {
            const laneLine = laneDirective(state, sid)
            throw new Error(
              `DELEGATION_REQUIRED: no delegation - ${state.heavy} heavy calls ran in this session, share ${sharePct}% (${pinnedHeavy}/${totalHeavy}) against a 25% floor. ` +
              (laneLine
                ? `${laneLine} `
                : `Delegate now: subagent(agent:"free-fast") for mechanical work, subagent(agent:"free-coder") for implementation, ` +
                  `free-long for bulk reading, free-reason for review, or build/test/verify/research/criticize (all pinned to free models). `) +
              `Keep judgement and final acceptance here. If the user explicitly wants you to do it yourself, they can say so.`
            )
          }
          const laneLine = laneDirective(state, sid)
          throw new Error(
            `DELEGATION_REQUIRED: share ${sharePct}% (${pinnedHeavy}/${totalHeavy}) - only that much heavy work ran in pinned children after ` +
            `${delegated.length} delegation(s) (${delegated.map((d) => d.agent).join(", ")}); the 25% floor is not met because the children moved too little shell/write work. ` +
            (laneLine
              ? `${laneLine} Move the implementation itself, not just a review. `
              : `Move the implementation itself, not just a review: subagent(agent:"free-coder") or subagent(agent:"free-fast"), or build/test/verify/research/criticize. `) +
            `If the user explicitly wants you to do it yourself, they can say so.`
          )
        } catch (e) {
          const message = String(e?.message || e)
          if (message.includes("DELEGATION_REQUIRED") || /^LANE_(FALLBACK_EXHAUSTED|SUBSTITUTE_REQUIRED)/.test(message)) throw e
        }
      })
    } catch {}

    try {
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          const sid = event?.sessionID
          if (!sid) return
          const name = String(event?.tool || "")
          const state = load(sid)
          state.calls += 1
          state.tools[name] = (state.tools[name] || 0) + 1
          if (HEAVY.has(name)) state.heavy += 1

          if (name === "subagent") {
            const agent = String(event?.input?.agent || "?")
            if (event?.status === "completed") {
              // The child's session id is all we can trust at this point; its
              // heavy count is read lazily by childHeavyOf(). The tool result is
              // a nested content-part array as often as a flat JSON object, so
              // flatten it and pattern-match instead of assuming a shape. The
              // source is recorded so a null id is auditable, never guessed.
              let childSessionID = null
              let childSessionSource = "none"
              const raw = event?.result
              if (typeof raw === "string" && /^[\[{]/.test(raw.trim())) {
                try {
                  const hit = findSessionId(JSON.parse(raw))
                  if (hit) { childSessionID = hit; childSessionSource = "parsed" }
                } catch {}
              }
              if (!childSessionID) {
                const text = extractText(event?.result?.content ?? event?.result ?? "")
                const matches = text.match(/ses_[A-Za-z0-9_-]{6,}/g) || []
                if (matches.length) {
                  childSessionID = pickSessionMatch(text, matches)
                  childSessionSource = "regex"
                }
              }
              state.delegated.push({ agent, at: new Date().toISOString(), childSessionID, childSessionSource })
            }
          }
          if (MEMORY_TOOLS.test(name) && event?.status === "completed") state.memoryWrites += 1

          if (CAPABILITY_TOOL.test(name)) {
            const err = event?.status === "error" ? String(event?.error?.message || event?.error || "error") : ""
            // Global last-ok / last-fail record for the stop rule (step 5).
            if (event?.status === "error") noteCapabilityTool(name, false, err || "error")
            else if (event?.status === "completed") noteCapabilityTool(name, true)
            if (err && CAPABILITY_ERROR.test(err)) {
              state.capabilities.push({ tool: name, at: new Date().toISOString(), status: "open", error: err.slice(0, 200) })
              if (state.capabilities.length > 20) state.capabilities = state.capabilities.slice(-20)
            } else if (event?.status === "completed") {
              // A later successful call on the same tool resolves its failures.
              for (const c of state.capabilities) if (c.tool === name) c.status = "resolved"
            }
          }
          save(state)
        } catch {}
      })
    } catch {}

    try {
      await ctx.session.hook("context", async (event) => {
        try {
          if (!Array.isArray(event?.system)) return
          const sid = event?.sessionID
          if (!sid) return
          // Children inherit their parent's task; a child must not be told it
          // owes delegation for work its parent already routed.
          const s = await ctx.session.get({ sessionID: sid })
          if (s?.parentID) return
          const state = load(sid)
          const text = injectText(state, sid)
          if (text) event.system.push({ type: "text", text })
          // Fleet status: its own push after the directive, in its own
          // try/catch. A fleet failure must never cost the directive above, and
          // "FLEET: unknown" is still pushed - a missing signal is itself the
          // signal. Cached 60 s inside fleetNow(): this hook runs per model call.
          let fleet = FLEET_UNKNOWN
          try { fleet = fleetNow() } catch {}
          try {
            event.system.push({ type: "text", text: fleet.line })
          } catch {}
          if (text) {
            // Trace: proves the directive actually reached a model call, not just
            // that it was computed. The fleet source and the age of watch.json are
            // recorded so a stale/ignored snapshot is auditable. Capped so a long
            // session cannot grow it.
            try {
              const trace = path.join(STATE_DIR, "injections.jsonl")
              const size = fs.existsSync(trace) ? fs.statSync(trace).size : 0
              if (size < 512 * 1024) {
                ensureDir(STATE_DIR)
                fs.appendFileSync(trace, JSON.stringify({
                  at: new Date().toISOString(), sessionID: sid,
                  mode: modeOf(sid).mode, calls: state.calls, heavy: state.heavy,
                  delegated: (state.delegated || []).length, memoryWrites: state.memoryWrites,
                  blocks: state.blocks || 0,
                  fleetSource: fleet.source, watchAgeMin: fleet.watchAgeMin,
                  directives: text.split("\n").slice(1).map((l) => l.split(":")[0]),
                }) + "\n")
              }
            } catch {}
          }
        } catch {}
      })
    } catch {}
  },
}
