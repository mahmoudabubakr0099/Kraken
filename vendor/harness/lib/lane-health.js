// Lane health: pure classification + rollup of live child-session events.
//
// Why this exists: OpenCode overwrites a retry record in place (one row,
// `attempt` field), so per-attempt 429 history is gone from opencode.db after
// the fact. Live capture is the only durable source. This module knows nothing
// about the DB, the model or the network: it turns events into records, records
// into lane statistics, and statistics into one line the main agent can obey.
//
// Shapes it tolerates (measured, not guessed):
//   session_v2:  id, parent_id, agent, model (JSON string), cost, tokens_*,
//                time_created, time_updated, time_idle, time_busy, idle_outcome
//   assistant:   data { time:{created,completed}, agent, model, finish,
//                       error:{type,message,status,response,retryAfterMs},
//                       cost, tokens }
//   idle:        data { time:{created}, outcome, error? }

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const MAX_EVENT_FILE_BYTES = 2 * 1024 * 1024
export const STALL_MS = 6 * 60 * 1000
export const STOPS_PER_HOUR_LIMIT = 2

// Task class -> agent names that may serve it. The report and the directive
// read this same table, so they can never disagree about who does what.
export const LANE_CLASSES = {
  implementation: ["build", "free-coder"],
  verification: ["verify", "test"],
  research: ["research", "explore", "free-long"],
  mechanical: ["free-fast"],
  critique: ["criticize", "free-reason"],
}
export const TASK_CLASSES = Object.keys(LANE_CLASSES)

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

// ---------------------------------------------------------------- primitives

function str(v) {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t ? t : null
}

function num(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim()) {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null
}

function firstStr(...vals) {
  for (const v of vals) { const s = str(v); if (s) return s }
  return null
}

function firstNum(...vals) {
  for (const v of vals) { const n = num(v); if (n !== null) return n }
  return null
}

function extraMeta(extra, sid) {
  try {
    if (!extra || !sid) return null
    if (typeof extra.metaFor === "function") return obj(extra.metaFor(sid))
    return null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- lanes

// A model may arrive as an object, a JSON string, a "provider/model" string or
// nothing at all. Missing parts are "unknown", never a throw.
export function modelParts(model) {
  const unknown = { providerID: "unknown", id: "unknown", variant: null }
  let m = model
  if (typeof m === "string") {
    const t = m.trim()
    if (!t) return unknown
    if (t[0] === "{" || t[0] === "[") {
      try { m = JSON.parse(t) } catch { return unknown }
    } else {
      const hash = t.indexOf("#")
      const body = hash === -1 ? t : t.slice(0, hash)
      const variant = hash === -1 ? null : t.slice(hash + 1) || null
      const slash = body.indexOf("/")
      if (slash === -1) return { providerID: "unknown", id: body || "unknown", variant }
      return { providerID: body.slice(0, slash) || "unknown", id: body.slice(slash + 1) || "unknown", variant }
    }
  }
  const o = obj(m)
  if (!o) return unknown
  return {
    providerID: firstStr(o.providerID, o.providerId, o.provider) || "unknown",
    id: firstStr(o.id, o.modelID, o.modelId, o.model) || "unknown",
    variant: firstStr(o.variant),
  }
}

// agent@provider/model — one lane is one (agent, model) pair, never a task.
export function laneOf(agent, model) {
  const a = str(agent) || "unknown"
  const p = modelParts(model)
  return `${a}@${p.providerID}/${p.id}`
}

// ---------------------------------------------------------------- tokens

function tokenSum(src) {
  const t = obj(src)
  if (!t) return null
  let sum = 0, seen = false
  for (const k of ["tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"]) {
    const n = num(t[k])
    if (n !== null) { sum += n; seen = true }
  }
  if (seen) return sum
  const cache = obj(t.cache) || {}
  for (const v of [t.input, t.output, t.reasoning, t.total, cache.read, cache.write, t.cache_read, t.cache_write]) {
    const n = num(v)
    if (n !== null) { sum += n; seen = true }
  }
  return seen ? sum : null
}

// ---------------------------------------------------------------- projection

const STARTED = new Set()      // sessionIDs already reported as child.start
const FINISHED = new Set()     // sessionIDs already reported as child.finish
const START_MS = new Map()     // sessionID -> first-seen ms (busySeconds fallback)
const UNKNOWN_SEEN = new Set() // event types already reported as event.unknown

export function resetProjection() {
  STARTED.clear()
  FINISHED.clear()
  START_MS.clear()
  UNKNOWN_SEEN.clear()
}

// The dedupe sets normally live in the process-wide module state above, but a
// plugin reload can hand the projector a *new* module instance. The caller may
// pass its own persistent sets (kept on globalThis) so "one terminal per
// session" survives a re-setup instead of being forgotten.
const DEFAULT_DEDUPE = { started: STARTED, finished: FINISHED }

function dedupeOf(extra) {
  const d = obj(extra) && extra.dedupe
  if (d && d.started instanceof Set && d.finished instanceof Set) return d
  return DEFAULT_DEDUPE
}

// The measured vocabulary of OpenCode's event stream. Everything here was
// observed live, not guessed: writing a line for the environmental chatter below
// made the capture file 79% noise, which hides the 429s it exists to record.
const IGNORE_TYPES = new Set([
  "shell.created", "shell.exited", "shell.deleted",
  "project.updated", "provider.updated", "model.updated",
  "session.instructions.updated",
  "session.inbox.enqueued", "session.inbox.delivered",
  "experimental.job.updated",
])

// Movement proves a session is alive (resets the stall clock) but deserves no
// line: session.step.*, session.reasoning.*, session.text.*, session.tool.*
// plus execution.started, which is the same signal under another name.
const MOVEMENT_RE = /^session\.(step|reasoning|text|tool)\.|^session\.execution\.started$/

export function isIgnoredType(type) {
  return IGNORE_TYPES.has(str(type) || "")
}

export function isMovementType(type) {
  return MOVEMENT_RE.test(str(type) || "")
}

function errorInfo(err) {
  const o = obj(err)
  if (!o) return null
  const type = firstStr(o.type, o.name, o.code) || ""
  const message = firstStr(o.message, o.msg) || ""
  const status = firstNum(o.status, o.statusCode, o.httpStatus, o.code)
  return {
    errorType: type || null,
    httpStatus: status,
    message: message || null,
    retryAfterMs: firstNum(o.retryAfterMs, o.retry_after_ms, o.retryAfter, o.retry_ms),
    attempt: firstNum(o.attempt, o.retryAttempt, o.attempts),
  }
}

function isRateLimit(e) {
  if (!e) return false
  if (e.httpStatus === 429) return true
  const t = (e.errorType || "").toLowerCase()
  if (/rate.?limit|free.?limit/.test(t)) return true
  const m = (e.message || "").toLowerCase()
  return /spare capacity|\b429\b|rate.?limit|free.?limit/.test(m)
}

function pickSession(props, info, msg, msgData, type) {
  const direct = firstStr(
    props.sessionID, props.sessionId, info.sessionID, info.sessionId,
    msgData.sessionID, msg?.sessionID, props.session?.id,
  )
  if (direct) return direct
  if (/session/i.test(type)) return firstStr(info.id, props.id)
  return null
}

// Public: the plugin needs the session id *before* projecting, so it can look
// the session record up once and seed the lane for the event that follows.
export function eventSessionID(event) {
  try {
    if (!event || typeof event !== "object") return null
    const type = str(event.type) || str(event.event) || ""
    const props = obj(event.properties) || obj(event.data) || {}
    const info = obj(props.info) || obj(props.session) || {}
    const msg = obj(props.message)
    const msgData = obj(msg?.data) || obj(props.messageData) || {}
    return pickSession(props, info, msg, msgData, type)
  } catch {
    return null
  }
}

// One event -> at most one record. Never throws, never returns more than one.
export function projectEvent(event, nowMs = Date.now(), extra = {}) {
  const at = new Date(nowMs).toISOString()
  try {
    if (!event || typeof event !== "object") return { record: null, sessionID: null }

    const type = str(event.type) || str(event.event) || ""
    const props = obj(event.properties) || obj(event.data) || {}
    const info = obj(props.info) || obj(props.session) || {}
    const msg = obj(props.message)
    const msgData = obj(msg?.data) || obj(props.messageData) || {}
    const sessionID = pickSession(props, info, msg, msgData, type)

    const meta = extraMeta(extra, sessionID)
    const agent = firstStr(info.agent, props.agent, msgData.agent, msg?.agent, meta && meta.agent)
    const model = info.model ?? props.model ?? msgData.model ?? msg?.model
    const parts = modelParts(model)
    const laneKnown = parts.providerID !== "unknown" && parts.id !== "unknown"
    // A finish/429 event usually carries only a sessionID. Fall back to the lane
    // captured at child.start, otherwise the rollup would count the same session
    // under two lanes (agent@... and unknown@unknown/unknown). A model that names
    // only half the lane (an id with no provider) is just as unusable.
    const lane = (!model || !laneKnown) && meta && meta.lane ? meta.lane : laneOf(agent, model)
    const parentID = firstStr(info.parentID, info.parent_id, props.parentID, props.parent_id, msgData.parentID)

    const err = errorInfo(props.error) || errorInfo(info.error) || errorInfo(msgData.error) || errorInfo(msg?.error) || errorInfo(event.error)
    const dd = dedupeOf(extra)

    const base = { at, session: sessionID, agent: agent || "unknown", lane }

    // Environmental chatter: no record, no write. Exception — anything carrying
    // a rate-limit error is never dropped: that is the one durable fact the DB
    // erases, and ignoring it would defeat the whole capture.
    if (IGNORE_TYPES.has(type) && !err) {
      return { record: null, sessionID, ignore: true }
    }

    // turn.abort: anything carrying an abort/cancel signal.
    const abortish = /abort|cancel/i.test(type) ||
      err?.errorType && /abort|cancel/i.test(err.errorType) ||
      err?.message && /abort|cancel/i.test(err.message) ||
      props.aborted === true || msgData.aborted === true ||
      /^(aborted|cancelled|canceled)$/i.test(String(msgData.finish || props.finish || ""))
    if (abortish) {
      return { record: { ...base, type: "turn.abort", reason: firstStr(msgData.finish, err?.errorType, err?.message) }, sessionID }
    }

    // provider.retry / provider.error: 429 or a rate/free-limit error type.
    // A missing `attempt` means the caller cannot tell a retry from a hard stop,
    // so it is reported as provider.error with attempt:null.
    if (err && isRateLimit(err)) {
      // The 429 row carries no model, so the provider/model normally come from
      // the cached session record (resolved once through ctx.session.get). A
      // lane without them would be the right lane with the wrong id fields.
      const metaParts = meta && meta.model ? modelParts(meta.model) : null
      const provider = parts.providerID !== "unknown"
        ? parts.providerID
        : (str(meta && meta.provider) || (metaParts && metaParts.providerID) || "unknown")
      const modelID = parts.id !== "unknown"
        ? parts.id
        : ((metaParts && metaParts.id) || "unknown")
      const attempt = err.attempt
      const kind = attempt === null ? "provider.error" : "provider.retry"
      return {
        record: {
          ...base,
          type: kind,
          errorType: err.errorType,
          httpStatus: err.httpStatus,
          attempt,
          provider,
          model: modelID,
          retryAfterMs: err.retryAfterMs,
        },
        sessionID,
      }
    }

    // child.start: a session that reports a parent.
    if (parentID) {
      if (sessionID && dd.started.has(sessionID)) return { record: null, sessionID }
      if (sessionID) { dd.started.add(sessionID); if (!START_MS.has(sessionID)) START_MS.set(sessionID, nowMs) }
      return {
        record: { ...base, type: "child.start", parent: parentID, model: modelParts(model).id, provider: modelParts(model).providerID },
        sessionID,
      }
    }

    // child.finish: an outcome-bearing terminal event.
    const outcomeRaw = firstStr(props.outcome, msgData.outcome, props.idle_outcome, info.idle_outcome, msgData.finish, props.finish)
    const terminal = /(^|\.)idle$|execution\.(succeeded|failed)|session\.error$/.test(type) ||
      /^(succeeded|failed|interrupted|error|stop|aborted)$/i.test(outcomeRaw || "")
    if (terminal) {
      // A session emits several terminal-looking events (execution.succeeded,
      // then idle). One finish per session, or the rollup reports 2/1 ok.
      if (sessionID && dd.finished.has(sessionID)) return { record: null, sessionID }
      if (sessionID) dd.finished.add(sessionID)
      let outcome = outcomeRaw
      if (/execution\.succeeded/i.test(type)) outcome = "succeeded"
      else if (/execution\.failed|session\.error/i.test(type)) outcome = "failed"
      else if (/stop/i.test(outcome || "")) outcome = "succeeded"
      else if (/error/i.test(outcome || "")) outcome = "failed"
      else if (/abort|cancel/i.test(outcome || "")) outcome = "interrupted"
      outcome = (outcome || "unknown").toLowerCase()

      // busySeconds is measured, never fabricated: the recorded busy field, else
      // finishAt - startAt where a start event or the cached session time_created
      // gives a real start. No start, no number.
      const busyField = firstNum(info.time_busy, props.time_busy, msgData.time_busy, info.time?.busy, props.time?.busy)
      const cachedStart = typeof extra.startAtFor === "function" ? num(extra.startAtFor(sessionID)) : null
      const startMs = cachedStart !== null ? cachedStart : START_MS.get(sessionID)
      if (START_MS.has(sessionID)) START_MS.delete(sessionID)
      let busySeconds = null
      if (busyField !== null && busyField < 1e11) busySeconds = Math.round(busyField / 1000)
      else if (startMs !== undefined && startMs !== null && nowMs >= startMs) busySeconds = Math.round((nowMs - startMs) / 1000)

      const tokens = tokenSum(info.tokens) ?? tokenSum(props.tokens) ?? tokenSum(msgData.tokens) ?? tokenSum(info)
      const tools = typeof extra.toolsFor === "function" ? num(extra.toolsFor(sessionID)) : null

      return {
        record: {
          ...base,
          type: "child.finish",
          outcome,
          busySeconds,
          tokens,
          tools,
          errorType: err?.errorType || null,
          httpStatus: err?.httpStatus ?? null,
        },
        sessionID,
      }
    }

    // A session whose start event was missed (the plugin loaded mid-session, or
    // the created event never reached the stream) still gets its lane from the
    // cached session record: agent, model and parent are all known there.
    const metaParent = str(meta?.parentID)
    if (sessionID && metaParent && !dd.started.has(sessionID) && !dd.finished.has(sessionID)) {
      dd.started.add(sessionID)
      const created = num(meta?.time_created)
      if (!START_MS.has(sessionID)) START_MS.set(sessionID, created !== null ? created : nowMs)
      return {
        record: { ...base, type: "child.start", parent: metaParent, model: modelParts(model).id, provider: modelParts(model).providerID },
        sessionID,
      }
    }

    // A token-bearing update or a streaming step is movement, not a line: report
    // the session so the caller can reset its stall clock, and write nothing.
    const moved = tokenSum(info.tokens) ?? tokenSum(props.tokens) ?? tokenSum(msgData.tokens)
    if ((moved !== null && moved > 0) || MOVEMENT_RE.test(type)) {
      return { record: null, sessionID, move: true }
    }

    // Unknown types are silent after the first sighting per type, and never a
    // throw: that is how the next session discovers the real vocabulary. Only a
    // type that is neither ignored nor movement reaches here now.
    const eventType = type || "unknown"
    if (UNKNOWN_SEEN.has(eventType)) return { record: null, sessionID }
    UNKNOWN_SEEN.add(eventType)
    return { record: { at, type: "event.unknown", eventType, session: sessionID }, sessionID }
  } catch {
    return { record: null, sessionID: null }
  }
}

// ---------------------------------------------------------------- storage

export function appendRecord(dir, record, opts = {}) {
  const maxBytes = num(opts.maxBytes) ?? MAX_EVENT_FILE_BYTES
  const file = path.join(dir, "lane-events.jsonl")
  try {
    fs.mkdirSync(dir, { recursive: true })
    let rotated = false
    try {
      if (fs.statSync(file).size > maxBytes) {
        fs.renameSync(file, path.join(dir, "lane-events.jsonl.1"))
        rotated = true
      }
    } catch {}
    fs.appendFileSync(file, JSON.stringify(record) + "\n", "utf8")
    return { ok: true, path: file, rotated }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), path: file, rotated: false }
  }
}

export function readEvents(dir) {
  const files = [path.join(dir, "lane-events.jsonl.1"), path.join(dir, "lane-events.jsonl")]
  const events = []
  let malformed = 0
  for (const file of files) {
    let text = ""
    try { text = fs.readFileSync(file, "utf8") } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec && typeof rec === "object") events.push(rec)
        else malformed++
      } catch { malformed++ }
    }
  }
  return { events, malformed }
}

// Re-setup safety: a plugin reload (or a process restart) must not re-emit a
// terminal for a session that already finished. The projector's in-memory set is
// gone in that case, so seed it from the tail of the capture file: for every
// session in the last N lines, the last record decides, and a last record that is
// a child.finish means "already terminal".
function tailRecords(dir, lines) {
  const out = []
  try {
    const file = path.join(dir, "lane-events.jsonl")
    let text = ""
    try { text = fs.readFileSync(file, "utf8") } catch { return out }
    const tail = text.split(/\r?\n/).filter((l) => l.trim()).slice(-Math.max(1, lines))
    for (const line of tail) {
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      if (rec && typeof rec === "object") out.push(rec)
    }
  } catch {}
  return out
}

export function loadFinishedFromTail(dir, lines = 20) {
  const lastBySession = new Map()
  for (const rec of tailRecords(dir, lines)) {
    const sid = str(rec.session)
    if (!sid) continue
    lastBySession.set(sid, rec)
  }
  const out = new Set()
  for (const [sid, rec] of lastBySession) {
    if (str(rec.type) === "child.finish") out.add(sid)
  }
  return out
}

// The other half of the dedupe: a session that already has a start in the tail
// and no terminal after it is still open, so a reload must not write a second
// start (which would re-arm its stall timer and make the probe count it twice).
export function loadOpenStartsFromTail(dir, lines = 20) {
  const started = new Set()
  const lastBySession = new Map()
  for (const rec of tailRecords(dir, lines)) {
    const sid = str(rec.session)
    if (!sid) continue
    if (str(rec.type) === "child.start") started.add(sid)
    lastBySession.set(sid, rec)
  }
  const out = new Set()
  for (const sid of started) {
    const last = lastBySession.get(sid)
    if (!last || str(last.type) !== "child.finish") out.add(sid)
  }
  return out
}

// ---------------------------------------------------------------- share

export function defaultLiveDir() {
  const base = process.env.OPENCODE_CONFIG_DIR ||
    path.join(os.homedir() || process.env.USERPROFILE || ".", ".config", "opencode")
  return path.join(base, "state", "live")
}

// Kept in sync with SELECTED_AGENTS in plugins/live-guard.js: the agents whose
// model is actually pinned to a free provider. A child on any of these moved
// work that saves money; a child on an unpinned agent did not.
export const PINNED_AGENTS = new Set([
  "free-fast", "free-coder", "free-reason", "free-long", "free-router",
  "build", "test", "verify", "research", "criticize",
  "general", "explore",
])

function safeName(sid) {
  return String(sid).replace(/[^a-zA-Z0-9_-]/g, "_")
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}

// live-guard stores a child's heavy count in the child's own ledger and reads it
// lazily at gate time; the value copied into the parent's `delegated` entry is
// captured when the subagent call returns, so it is usually 0. Same rule here:
// max(stored, live).
function childHeavyOf(entry, liveDir) {
  const stored = num(entry && entry.childHeavy) ?? 0
  const id = str(entry && entry.childSessionID)
  if (!id) return stored
  const doc = readJsonFile(path.join(liveDir, safeName(id) + ".json"), null)
  const live = doc && Number.isFinite(Number(doc.heavy)) ? Number(doc.heavy) : 0
  return Math.max(stored, live)
}

// The share live-guard would print for exactly this session: pinned child heavy
// over the parent's own heavy plus every child's heavy. Read one ledger, never a
// directory-wide sum — summing every ledger in state/live is what produced
// "1% (8/1413)" for a session whose directive said 77% (43/56).
export function shareFor(sessionID, liveDir = defaultLiveDir()) {
  const sid = str(sessionID)
  if (!sid) return null
  try {
    const doc = readJsonFile(path.join(liveDir, safeName(sid) + ".json"), null)
    if (!doc || typeof doc !== "object") return null
    const delegated = Array.isArray(doc.delegated) ? doc.delegated : []
    const pinnedHeavy = delegated
      .filter((d) => PINNED_AGENTS.has(String((d && d.agent) || "")))
      .reduce((n, d) => n + childHeavyOf(d, liveDir), 0)
    const allChildHeavy = delegated.reduce((n, d) => n + childHeavyOf(d, liveDir), 0)
    const totalHeavy = (num(doc.heavy) ?? 0) + allChildHeavy
    const share = totalHeavy > 0 ? pinnedHeavy / totalHeavy : 0
    return {
      sessionID: sid,
      pinnedHeavy,
      totalHeavy,
      share,
      sharePct: Math.round(share * 100),
    }
  } catch {
    return null
  }
}

// A root session is a ledger that delegated to children and is not itself the
// child of another ledger. Picking one root is the only honest fallback when the
// caller's session has no ledger yet; a directory-wide sum is not a session.
export function latestRoot(liveDir = defaultLiveDir()) {
  try {
    const names = fs.readdirSync(liveDir).filter((f) => f.endsWith(".json")).slice(0, 500)
    const docs = []
    const childIDs = new Set()
    for (const f of names) {
      const doc = readJsonFile(path.join(liveDir, f), null)
      if (!doc || typeof doc !== "object") continue
      docs.push(doc)
      for (const d of Array.isArray(doc.delegated) ? doc.delegated : []) {
        const id = str(d && d.childSessionID)
        if (id) childIDs.add(id)
      }
    }
    let best = null
    for (const doc of docs) {
      const sid = str(doc.sessionID)
      if (!sid) continue
      const delegated = Array.isArray(doc.delegated) ? doc.delegated : []
      if (!delegated.length) continue
      if (childIDs.has(sid)) continue // this ledger belongs to a child, not a root
      const at = Date.parse(doc.updatedAt)
      const ms = Number.isFinite(at) ? at : -1
      if (!best || ms >= best.ms) best = { sid, ms }
    }
    return best ? best.sid : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- rollup

function median(values) {
  if (!values.length) return null
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

function emptyLane() {
  return {
    sessionsSet: new Set(), ok: 0, failed: 0, stalls: 0, count429: 0, busy: [],
    lastSuccess: null, lastStop: null, last429: null, lastEvent: null,
  }
}

function later(a, b) {
  if (!a) return b || null
  if (!b) return a
  return Date.parse(a) >= Date.parse(b) ? a : b
}

function applyRecord(acc, rec, at) {
  const lane = str(rec.lane)
  if (!lane) return
  if (!acc.has(lane)) acc.set(lane, emptyLane())
  const w = acc.get(lane)
  if (str(rec.session)) w.sessionsSet.add(rec.session)
  w.lastEvent = later(w.lastEvent, at)

  switch (rec.type) {
    case "child.start":
      break
    case "child.finish": {
      const outcome = String(rec.outcome || "").toLowerCase()
      if (outcome === "succeeded") { w.ok++; w.lastSuccess = later(w.lastSuccess, at) }
      else { w.failed++; w.lastStop = later(w.lastStop, at) }
      const busy = num(rec.busySeconds)
      if (busy !== null) w.busy.push(busy)
      break
    }
    case "stall":
      w.stalls++
      w.lastStop = later(w.lastStop, at)
      break
    case "provider.retry":
    case "provider.error": {
      const rl = rec.httpStatus === 429 || /rate.?limit|free.?limit/i.test(String(rec.errorType || ""))
      if (rl) { w.count429++; w.last429 = later(w.last429, at) }
      break
    }
    default:
      break
  }
}

function serialize(acc) {
  const lanes = {}
  for (const [lane, w] of acc) {
    lanes[lane] = {
      sessions: w.sessionsSet.size,
      ok: w.ok,
      stopped: w.failed + w.stalls,
      stalls: w.stalls,
      count429: w.count429,
      p50Busy: median(w.busy),
      lastSuccess: w.lastSuccess,
      lastStop: w.lastStop,
      last429: w.last429,
      lastEvent: w.lastEvent,
    }
  }
  return { lanes }
}

export function rollup(events, nowMs = Date.now()) {
  const list = Array.isArray(events) ? events : []
  const acc24 = new Map()
  const acc1 = new Map()
  let malformed = 0
  for (const rec of list) {
    if (!obj(rec)) { malformed++; continue }
    const at = Date.parse(rec.at)
    if (!Number.isFinite(at)) { malformed++; continue }
    const age = nowMs - at
    if (age > DAY_MS || age < -5 * 60 * 1000) continue // outside every window
    applyRecord(acc24, rec, rec.at)
    if (age <= HOUR_MS) applyRecord(acc1, rec, rec.at)
  }
  return {
    window24h: serialize(acc24),
    window1h: serialize(acc1),
    totals: { events: list.length, malformed },
  }
}

// ---------------------------------------------------------------- recommend

function fmtTime(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return "unknown"
  return new Date(t).toISOString().slice(11, 16) + "Z"
}

export function recommend(r, taskClass = "implementation") {
  const cls = LANE_CLASSES[taskClass] ? taskClass : "implementation"
  const agents = LANE_CLASSES[cls]
  const w24 = r?.window24h?.lanes || {}
  const w1 = r?.window1h?.lanes || {}

  // Step 1: the avoid set is computed first and is lane-wide (not class-wide),
  // because the disqualifying fact — a stop or a 429 in the last hour — says the
  // lane is unusable for any task right now. A lane may carry several reasons,
  // joined with "; ".
  const avoid = []
  const avoided = new Set()
  for (const lane of Object.keys(w24)) {
    const h = w1[lane] || {}
    const stopsLastHour = num(h.stopped) || 0
    const count429Hour = num(h.count429) || 0

    const reasons = []
    if (stopsLastHour >= STOPS_PER_HOUR_LIMIT) reasons.push("two stops within the hour")
    else if (stopsLastHour === 1) reasons.push(`stopped at ${fmtTime(h.lastStop)}`)
    if (count429Hour > 0) reasons.push(`429 at ${fmtTime(h.last429)}`)
    if (!reasons.length) continue

    avoided.add(lane)
    avoid.push({
      lane,
      reason: reasons.join("; "),
      stoppedAt: h.lastStop || h.last429 || null,
      last429: h.last429 || null,
      stopsLastHour,
      count429Hour,
    })
  }

  // Step 2: every avoided lane is disqualified for the hour, whatever its 24h
  // record says. Being in avoid is disqualifying — there is no "clean 24h"
  // exemption. That exemption is exactly what ranked a lane against itself
  // (recommended with 0/1 ok while also carrying "429 at 01:43Z").
  const preferred = []
  for (const [lane, a] of Object.entries(w24)) {
    if (avoided.has(lane)) continue
    const agent = lane.split("@")[0]
    if (!agents.includes(agent)) continue

    const wins = num(a.ok) || 0
    const losses = Math.max(0, (num(a.stopped) || 0) - (num(a.stalls) || 0))
    const stalls = num(a.stalls) || 0
    const count429 = num(a.count429) || 0
    const score = wins - 3 * losses - 5 * stalls - 2 * count429

    preferred.push({
      lane,
      agent,
      model: lane.slice(agent.length + 1),
      score,
      reason: `${wins}/${num(a.sessions) || 0} ok${stalls ? `, ${stalls} stall${stalls === 1 ? "" : "s"}` : ""}${count429 ? `, ${count429}x429` : ""}`,
      evidence: {
        sessions: num(a.sessions) || 0,
        ok: wins,
        stopped: num(a.stopped) || 0,
        stalls,
        count429,
        p50Busy: a.p50Busy ?? null,
      },
    })
  }

  // Score first, then the faster lane, then the better-sampled lane.
  preferred.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score
    const px = x.evidence.p50Busy, py = y.evidence.p50Busy
    if (px === null && py !== null) return 1
    if (py === null && px !== null) return -1
    if (px !== null && py !== null && px !== py) return px - py
    return y.evidence.sessions - x.evidence.sessions
  })

  avoid.sort((x, y) => y.stopsLastHour - x.stopsLastHour)

  return { preferred, avoid, taskClass: cls, classes: agents }
}

// ---------------------------------------------------------------- directive

function sharePart(share) {
  if (share === null || share === undefined) return "share unknown"
  if (typeof share === "number") {
    if (!Number.isFinite(share)) return "share unknown"
    const pct = Math.round(share <= 1 ? share * 100 : share)
    return `share ${pct}%`
  }
  const pinned = num(share.pinned)
  const total = num(share.total)
  // A computed share with no heavy work is 0%, exactly what live-guard prints;
  // only a truly absent share is "unknown".
  if ((pinned === null || total === null || total <= 0) && num(share.sharePct) !== null) {
    return `share ${Math.round(num(share.sharePct))}%`
  }
  if (pinned === null || total === null || total <= 0) {
    if (num(share.percent) !== null) return `share ${Math.round(num(share.percent))}%`
    return "share unknown"
  }
  return `share ${Math.round((pinned / total) * 100)}% (${pinned}/${total} heavy in pinned children)`
}

const MAX_DIRECTIVE = 220
const LANE_NAME_MAX = 40

// Lane names are the one part a caller can inflate without bound; 40 chars plus
// an ellipsis keeps two of them, or one plus evidence, inside a 220-char line.
function trimLane(name) {
  return name.length > LANE_NAME_MAX ? name.slice(0, LANE_NAME_MAX) + "…" : name
}

// One line the model can act on. <=220 chars, no newline. Three facts are
// mandatory — the preferred lane (or "none observed"), every lane stopped/429'd
// in the last hour, and the current share. Reasons and evidence are optional:
// they are the parts the length budget removes, in that order, and the share is
// kept last. Trimming the share away is exactly the bug this order prevents.
export function directive(r, opts = {}) {
  const taskClass = LANE_CLASSES[opts.taskClass] ? opts.taskClass : "implementation"
  try {
    const rec = recommend(r, taskClass)
    const top = rec.preferred[0]
    const lane = r?.window24h?.lanes || {}

    // "all candidates avoided" is only claimed when the class actually had
    // candidates and every one is in the avoid set; a class with no evidence at
    // all is just "none observed".
    const classCandidates = Object.keys(lane).filter((l) => rec.classes.includes(l.split("@")[0]))
    const avoidedLanes = new Set(rec.avoid.map((x) => x.lane))
    const allAvoided = classCandidates.length > 0 && classCandidates.every((l) => avoidedLanes.has(l))
    const noneMarker = allAvoided ? "none observed (all candidates avoided)" : "none observed"

    // The share has a full and a short rendering here; the short one is the last
    // thing the budget may touch, and neither is ever removed.
    const shareFull = sharePart(opts.share)
    const shareShort = shareFull.replace(/\s*\(.*\)\s*$/, "")

    // Nothing preferred and nothing avoided: the minimum honest line.
    if (!top && !rec.avoid.length) {
      return `LANES: ${taskClass} -> ${noneMarker} · ${shareShort}`
    }

    const a = top ? lane[top.lane] || {} : {}
    const ok = num(a.ok) || 0
    const n = num(a.sessions) || 0
    const p50 = a.p50Busy === null || a.p50Busy === undefined ? "n/a" : `${Math.round(a.p50Busy)}s`
    const headFull = top ? `${top.lane} (${ok}/${n} ok, p50 ${p50})` : noneMarker
    const headShort = top ? `${top.lane} (${ok}/${n} ok)` : noneMarker
    const headTrim = top ? `${trimLane(top.lane)} (${ok}/${n} ok)` : noneMarker

    const first = rec.avoid[0] || null
    const firstTrim = first ? { ...first, lane: trimLane(first.lane) } : null

    const build = (headText, entries, withReasons, shareText) =>
      `LANES: ${taskClass} -> ${headText}` +
      entries.map((x) => ` · avoid ${withReasons ? `${x.lane} (${x.reason})` : x.lane}`).join("") +
      ` · ${shareText}`

    // Removal order, cheapest fact first: reasons, then everything but the first
    // avoided lane plus the preferred evidence, then the share's heavy counts,
    // then the lane names. The share and the none-observed marker never go.
    const ladder = [
      build(headFull, rec.avoid.slice(0, 2), true, shareFull),
      build(headFull, rec.avoid.slice(0, 2), false, shareFull),
      build(headShort, first ? [first] : [], false, shareFull),
    ]
    if (shareShort !== shareFull) ladder.push(build(headShort, first ? [first] : [], false, shareShort))
    ladder.push(build(headTrim, firstTrim ? [firstTrim] : [], false, shareShort))

    let line = ladder.find((candidate) => candidate.length <= MAX_DIRECTIVE)
    if (line === undefined) {
      // Pathological names still beyond the 40-char trim: shorten the head text,
      // and as the absolute last resort trim what precedes the share, never it.
      const prefix = `LANES: ${taskClass} -> `
      const suffix = (firstTrim ? ` · avoid ${firstTrim.lane}` : "") + ` · ${shareShort}`
      const room = Math.max(0, MAX_DIRECTIVE - prefix.length - suffix.length)
      line = prefix + (top ? trimLane(top.lane) : noneMarker).slice(0, room) + suffix
      if (line.length > MAX_DIRECTIVE) {
        const keep = ` · ${shareShort}`
        line = line.slice(0, MAX_DIRECTIVE - keep.length) + keep
      }
    }
    return line.replace(/[\r\n]+/g, " ")
  } catch {
    return `LANES: ${taskClass} -> none observed (lane health unavailable)`
  }
}

// A stall is due when no movement has been seen for at least STALL_MS. Pure so
// the boundary can be proven without waiting six minutes.
export function stallDue(lastMoveMs, nowMs, stallMs = STALL_MS) {
  if (!Number.isFinite(lastMoveMs) || !Number.isFinite(nowMs)) return false
  return nowMs - lastMoveMs >= stallMs
}

// ---------------------------------------------------------------- fleet line

// One line, every turn: which child sessions are still open, how long each has
// been silent, and which are stalled. This is the only signal a parent gets
// when it ended its turn and a background child is stuck in retry backoff:
// the child never goes idle, so the parent is never woken.
//
// opts.openChildren (watch.json open[] from lane-watch.py, which reads the DB)
// is the authoritative liveness set. Without it the line falls back to the
// capture events, labels entries older than 30 min STALE, and ends with
// source=events so the reader knows the count may overcount closed sessions.
//
// Deliberately total: any unparseable event is skipped, and any internal
// failure returns "FLEET: unknown" rather than throwing into a model call.
const MAX_FLEET = 240
const FLEET_SHOW = 3
const FLEET_DENY_MAX = 3
const FLEET_PROVIDER_MAX = 24
const FLEET_REASON_MAX = 24
// An event-derived open entry older than this is unreliable: children closed
// before/without a finish record never emit one, so the count drifts high.
const FLEET_STALE_MS = 30 * 60 * 1000

// `build@opencode` from agent "build" and lane "build@opencode/subq-...": the
// provider is the useful half, the model id would crowd out the age.
function fleetName(agent, lane) {
  const l = str(lane) || ""
  const at = l.indexOf("@")
  const laneAgent = at > 0 ? l.slice(0, at) : null
  const provider = at >= 0 ? l.slice(at + 1).split("/")[0] : null
  const a = str(agent) || laneAgent || "unknown"
  return provider ? `${a}@${provider}` : a
}

// Epoch ms, ISO string or numeric string -> "HH:MMZ"; unreadable -> null.
function fleetUntil(v) {
  let ms = null
  if (typeof v === "number") ms = v
  else if (typeof v === "string" && v.trim()) ms = Date.parse(v)
  if (ms === null || !Number.isFinite(ms)) return null
  return new Date(ms).toISOString().slice(11, 16) + "Z"
}

// `denied=freepi until 22:00Z`. Names come from opts.deny (Set/array) or, when
// that is absent, from the keys of opts.denyUntil. Bounded by construction so
// the segment can never be the reason the line exceeds its budget.
function fleetDenied(opts) {
  try {
    const o = obj(opts) || {}
    const until = obj(o.denyUntil)
    const reasons = obj(o.denyReasons)
    let names = []
    if (o.deny instanceof Set) names = [...o.deny]
    else if (Array.isArray(o.deny)) names = o.deny
    else if (until) names = Object.keys(until)
    const seen = new Set()
    const parts = []
    for (const raw of names) {
      const p = str(raw)
      if (!p || seen.has(p)) continue
      seen.add(p)
      const name = p.length > FLEET_PROVIDER_MAX ? p.slice(0, FLEET_PROVIDER_MAX) : p
      const t = until ? fleetUntil(until[p]) : null
      const reason = reasons ? str(reasons[p]) : null
      if (t) parts.push(`${name} until ${t}`)
      else if (reason) parts.push(`${name} ${reason.slice(0, FLEET_REASON_MAX)}`)
      else parts.push(name)
      if (parts.length >= FLEET_DENY_MAX) break
    }
    return parts.length ? `denied=${parts.join(", ")}` : ""
  } catch {
    return ""
  }
}

export function fleetLine(events, nowMs = Date.now(), opts = {}) {
  try {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now()
    const list = Array.isArray(events) ? events : []
    const o = obj(opts) || {}
    // watch.json's open[] (from lane-watch.py, which reads the DB) is the
    // authoritative open set when the caller provides it: the capture file only
    // knows children the plugin saw start and finish, and a child closed
    // before/without a finish record never emits one. An empty array is an
    // explicit all-clear, not "no data".
    const authoritative = Array.isArray(o.openChildren)
    const open = []

    if (authoritative) {
      for (const raw of o.openChildren) {
        const c = obj(raw)
        if (!c) continue
        const mins = num(c.silent_min)
        const silence = mins === null ? 0 : Math.max(0, mins) * 60000
        open.push({
          name: fleetName(str(c.agent), str(c.lane)),
          silence,
          // The field is the measured verdict; the silence rule is the same
          // floor, kept as a safety net for an entry missing the flag.
          stalled: c.stall === true || silence >= STALL_MS,
        })
      }
      open.sort((x, y) => y.silence - x.silence || x.name.localeCompare(y.name))
    } else {
      const children = new Map()  // session -> { startAt, agent, lane, closed }
      const lastMove = new Map()   // session -> newest movement record (ms)
      const lastStall = new Map()  // session -> newest stall record (ms)

      for (const raw of list) {
        const rec = obj(raw)
        if (!rec) continue
        const type = str(rec.type) || ""
        const sid = str(rec.session)
        const parsed = Date.parse(rec.at)
        const atMs = Number.isFinite(parsed) ? parsed : null
        if (type === "child.start") {
          // No readable timestamp, no age: the record is unusable, so skip it
          // rather than invent a start of "now".
          if (!sid || atMs === null) continue
          // Last wins: a start replaces any earlier record for the session, so a
          // start after a finish reopens it.
          children.set(sid, { startAt: atMs, agent: str(rec.agent), lane: str(rec.lane), closed: false })
        } else if (type === "child.finish") {
          const c = sid ? children.get(sid) : null
          if (c) c.closed = true
        } else if (sid && atMs !== null) {
          if (type === "stall" || type === "watch.stall") {
            lastStall.set(sid, Math.max(lastStall.get(sid) ?? -Infinity, atMs))
          } else if (MOVEMENT_RE.test(type)) {
            lastMove.set(sid, Math.max(lastMove.get(sid) ?? -Infinity, atMs))
          }
        }
      }

      for (const [sid, c] of children) {
        if (c.closed) continue
        const moved = lastMove.get(sid)
        // Movement older than this start belongs to a previous epoch: clamp.
        const moveMs = moved !== undefined && moved > c.startAt ? moved : c.startAt
        const silence = Math.max(0, now - moveMs)
        const stalledAt = lastStall.get(sid)
        // Rule: a stall marks the child until later movement clears it, and
        // silence of at least STALL_MS marks it regardless.
        const stalled = (stalledAt !== undefined && stalledAt >= moveMs) || silence >= STALL_MS
        open.push({ name: fleetName(c.agent, c.lane), silence, stalled, startAt: c.startAt })
      }
      open.sort((x, y) => y.silence - x.silence || x.startAt - y.startAt || x.name.localeCompare(y.name))
    }

    const denied = fleetDenied(opts)
    // Without the authoritative set the count is not trustworthy: mark old
    // entries STALE and say where the number came from.
    const source = authoritative ? "" : " | source=events"
    const entry = (c) =>
      `${c.name} ${Math.floor(c.silence / 60000)}m${c.stalled ? " STALL" : ""}` +
      `${!authoritative && c.silence > FLEET_STALE_MS ? " STALE" : ""}`
    const head = `FLEET: open=${open.length}`
    const build = (shown) => {
      const more = open.length - shown.length
      let line = head
      if (shown.length) line += " " + shown.map(entry).join("; ")
      if (more > 0) line += ` +${more} more`
      if (denied) line += " | " + denied
      return line + source
    }
    let shown = open.slice(0, FLEET_SHOW)
    let line = build(shown)
    // Trim child entries only, from the tail; the open count, the denied
    // segment and the source marker are never what the budget removes.
    while (line.length > MAX_FLEET && shown.length > 0) {
      shown = shown.slice(0, -1)
      line = build(shown)
    }
    return line.replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7E]/g, "?").replace(/ {2,}/g, " ")
  } catch {
    return "FLEET: unknown"
  }
}
