// Lane health plugin: live capture of child-session events.
//
// The DB is not a durable telemetry source — OpenCode rewrites a retry record in
// place, so the second, third and tenth 429 are erased before anyone looks. This
// plugin watches the event stream instead, classifies every event through the
// pure projector, and appends one JSON line per meaningful event to
// state/lane/lane-events.jsonl. It never reads opencode.db.
//
// It also owns the two pieces the DB cannot give at decision time: a per-child
// tool counter and a stall timer. A child with no movement for 6 minutes is
// dead whatever its job row says, so the timer reports it while it is still
// true instead of after the fact.
//
// Everything is wrapped: a failure here must never break a session.

import os from "node:os"
import path from "node:path"
import {
  appendRecord, directive, eventSessionID, laneOf, latestRoot, loadFinishedFromTail,
  loadOpenStartsFromTail, projectEvent, readEvents, recommend, rollup, shareFor,
  STALL_MS, TASK_CLASSES,
} from "../lib/lane-health.js"

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const LANE_DIR = path.join(GLOBAL_CONFIG, "state", "lane")
const LIVE_DIR = path.join(GLOBAL_CONFIG, "state", "live")
const PROBE_KEEP = 5
const META_MAX = 4000
const SESSION_CACHE_MAX = 500

// A reload re-runs setup() in the same process while the previous subscription
// loop is still alive. Keeping the state on globalThis and subscribing once
// means a reload adds no second writer: the old loop keeps feeding the same
// maps, timers and probe ring that the new tool handlers read.
const STATE_KEY = Symbol.for("kraken.lane-health.state")

// The shape this build needs. Kept in one place so a reload can be repaired.
function freshState() {
  return {
    subscribed: false,
    // sessionID -> {lane, agent, lastMoveMs, stalled, tools, timer}
    tracked: new Map(),
    // sessionID -> {agent, lane, model}: survives the finish so a late 429 or
    // finish event that carries only an id still lands on the right lane.
    meta: new Map(),
    // sessionID -> {agent, model, provider, parentID, time_created}: filled
    // once per session from ctx.session.get. The event stream carries only an
    // id on finish/429 rows, so this is the only way to name their lane.
    sessionCache: new Map(),
    sessionCacheMiss: new Set(),
    // Dedupe sets live on globalThis (like the loop guard) so a plugin reload
    // cannot re-emit a start or a terminal for a session it already saw.
    started: new Set(),
    finished: new Set(),
    typeCounts: new Map(),
    probe: [],       // last N projected records, raw
    lastRotated: false,
  }
}

// A reload meets the state object the *previous* module instance left behind:
// same key, but possibly an older shape. Reading a field that did not exist then
// (sessionCache on the day FIX 2 landed) threw inside the event loop, and
// because that throw sits inside the per-event try/catch, session-bearing events
// silently stopped being recorded at all — the worst possible failure for a
// capture plugin. Migrate the object in place: keep every field the old shape
// already had, add the rest, and never trust the type.
function state() {
  const g = globalThis
  const base = freshState()
  const cur = g[STATE_KEY]
  if (!cur || typeof cur !== "object") {
    g[STATE_KEY] = base
    return base
  }
  for (const [k, v] of Object.entries(base)) {
    const have = cur[k]
    const good = v instanceof Map ? have instanceof Map
      : v instanceof Set ? have instanceof Set
      : Array.isArray(v) ? Array.isArray(have)
      : typeof v === "boolean" ? typeof have === "boolean"
      : have !== undefined && have !== null
    if (!good) cur[k] = v
  }
  return cur
}

const S = state()

function note(eventType) {
  const t = typeof eventType === "string" && eventType ? eventType : "unknown"
  S.typeCounts.set(t, (S.typeCounts.get(t) || 0) + 1)
}

function rememberMeta(sessionID, agent, lane, model) {
  if (!sessionID) return
  const prev = S.meta.get(sessionID) || {}
  S.meta.set(sessionID, {
    agent: agent && agent !== "unknown" ? agent : prev.agent,
    lane: lane && lane !== "unknown@unknown/unknown" ? lane : prev.lane,
    model: model || prev.model,
  })
  if (S.meta.size > META_MAX) {
    const oldest = S.meta.keys().next().value
    if (oldest) S.meta.delete(oldest)
  }
}

// One session.get per session, cached in memory for the process lifetime (capped).
// This is the plugin API, not a DB read, and a failure leaves the lane unknown —
// it must never take a session down or throw into the event loop.
async function ensureSessionMeta(ctx, sessionID) {
  if (!sessionID) return null
  const hit = S.sessionCache.get(sessionID)
  if (hit) return hit
  if (S.sessionCacheMiss.has(sessionID)) return null
  let info = null
  try {
    if (!ctx || !ctx.session || typeof ctx.session.get !== "function") return null
    info = await ctx.session.get({ sessionID })
  } catch {
    S.sessionCacheMiss.add(sessionID)
    return null
  }
  const row = info && typeof info === "object" ? info : null
  if (!row) { S.sessionCacheMiss.add(sessionID); return null }
  const agent = typeof row.agent === "string" && row.agent.trim() ? row.agent.trim() : null
  const model = row.model ?? null
  const provider = row.providerID ?? row.provider ?? (row.model && typeof row.model === "object" ? row.model.providerID : null)
  const parentID = typeof row.parentID === "string" && row.parentID ? row.parentID : (typeof row.parent_id === "string" && row.parent_id ? row.parent_id : null)
  const created = Number(row.time_created ?? row.time?.created)
  const entry = {
    agent,
    model,
    provider: typeof provider === "string" ? provider : null,
    parentID,
    time_created: Number.isFinite(created) ? created : null,
    lane: agent || model ? laneOf(agent, model) : null,
  }
  S.sessionCache.set(sessionID, entry)
  if (S.sessionCache.size > SESSION_CACHE_MAX) {
    const oldest = S.sessionCache.keys().next().value
    if (oldest) S.sessionCache.delete(oldest)
  }
  return entry
}

function metaFor(sessionID) {
  if (!sessionID) return null
  const recorded = S.meta.get(sessionID) || null
  const cached = S.sessionCache.get(sessionID) || null
  if (!recorded && !cached) return null
  return {
    // A lane captured from a real record wins: it carries the model actually used.
    agent: recorded?.agent || cached?.agent || null,
    lane: recorded?.lane || cached?.lane || null,
    model: recorded?.model || cached?.model || null,
    provider: cached?.provider || null,
    parentID: cached?.parentID || null,
    time_created: cached?.time_created ?? null,
  }
}

function write(record) {
  try {
    const res = appendRecord(LANE_DIR, record)
    if (res && res.rotated) S.lastRotated = true
    S.probe.push(record)
    while (S.probe.length > PROBE_KEEP) S.probe.shift()
    return res
  } catch {
    return { ok: false, error: "append_failed" }
  }
}

// ---------------------------------------------------------------- stall clock

function arm(sid) {
  const s = S.tracked.get(sid)
  if (!s) return
  if (s.timer) { clearTimeout(s.timer); s.timer = null }
  try {
    const due = s.lastMoveMs + STALL_MS
    // A stalled session re-arms on a full period: the report is written once per
    // stall episode, not once per timer tick.
    const wait = s.stalled ? STALL_MS : Math.max(50, due - Date.now())
    s.timer = setTimeout(() => check(sid), wait)
    if (s.timer && typeof s.timer.unref === "function") s.timer.unref()
  } catch {}
}

function check(sid) {
  const s = S.tracked.get(sid)
  if (!s) return
  s.timer = null
  try {
    const idleMs = Date.now() - s.lastMoveMs
    // 5s of slack so a timer that fired a hair early re-arms for the remainder
    // instead of reporting a stall that has not happened yet.
    if (!s.stalled && idleMs >= STALL_MS - 5000) {
      s.stalled = true
      write({
        at: new Date().toISOString(),
        type: "stall",
        session: sid,
        agent: s.agent || "unknown",
        lane: s.lane || "unknown",
        idleSeconds: Math.round(idleMs / 1000),
        tools: s.tools || 0,
      })
    }
  } catch {}
  arm(sid)
}

function touch(sid) {
  const s = S.tracked.get(sid)
  if (!s) return
  s.lastMoveMs = Date.now()
  s.stalled = false
  arm(sid)
}

function startTracking(sid, agent, lane) {
  if (!sid) return
  const existing = S.tracked.get(sid)
  if (existing) {
    if (agent) existing.agent = agent
    if (lane) existing.lane = lane
    touch(sid)
    return
  }
  S.tracked.set(sid, {
    lane: lane || "unknown", agent: agent || "unknown",
    lastMoveMs: Date.now(), stalled: false, tools: 0, timer: null,
  })
  arm(sid)
}

function stopTracking(sid) {
  const s = S.tracked.get(sid)
  if (!s) return
  if (s.timer) { try { clearTimeout(s.timer) } catch {} }
  S.tracked.delete(sid)
}

// ---------------------------------------------------------------- event loop

async function handleEvent(ev, ctx) {
  const now = Date.now()
  note(ev && ev.type)
  // Resolve the session before projecting, so the very first event that carries
  // an id already lands on its real lane instead of unknown@unknown/unknown.
  const evSession = eventSessionID(ev)
  if (evSession) { try { await ensureSessionMeta(ctx, evSession) } catch {} }
  let projected
  try {
    projected = projectEvent(ev, now, {
      toolsFor: (sid) => (sid && S.tracked.get(sid) ? S.tracked.get(sid).tools : 0),
      metaFor,
      startAtFor: (sid) => (sid && S.sessionCache.get(sid) ? S.sessionCache.get(sid).time_created : null),
      dedupe: { started: S.started, finished: S.finished },
    })
  } catch {
    return
  }
  const { record, sessionID, move } = projected || {}
  if (record) {
    write(record)
    if (record.session && record.agent && record.agent !== "unknown") {
      rememberMeta(record.session, record.agent, record.lane, record.model)
    }
  }

  if (!sessionID) return
  if (record && record.type === "child.start") {
    startTracking(sessionID, record.agent, record.lane)
    return
  }
  if (record && record.type === "child.finish") {
    stopTracking(sessionID)
    return
  }
  // A 429 retry is not movement: the clock must keep running so the stall fires.
  const providerEvent = record && (record.type === "provider.retry" || record.type === "provider.error")
  if (move && !providerEvent) touch(sessionID)
}

async function subscribe(ctx) {
  try {
    for await (const ev of ctx.event.subscribe()) {
      try { await handleEvent(ev, ctx) } catch {}
    }
  } catch {}
  finally {
    // The stream ended (shutdown or reload teardown): allow one new loop next time.
    S.subscribed = false
  }
}

// ---------------------------------------------------------------- share

// The share live-guard prints for one session, read from that session's own
// ledger. Summing every ledger in state/live is what reported 1% (8/1413) for a
// session live-guard was printing 77% (43/56) for.
function shareForCaller(callerSessionID) {
  try {
    if (callerSessionID) {
      const own = shareFor(callerSessionID, LIVE_DIR)
      if (own) return { ...own, source: "caller" }
    }
    const root = latestRoot(LIVE_DIR)
    if (!root) return null
    const latest = shareFor(root, LIVE_DIR)
    return latest ? { ...latest, source: "latest-root" } : null
  } catch {
    return null
  }
}

export default {
  id: "kraken-lane-health",
  async setup(ctx) {
    // Live capture: exactly one loop per process, even across plugin reloads.
    if (!S.subscribed) {
      S.subscribed = true
      subscribe(ctx)
    }

    // Re-setup must not re-emit a terminal, and must not re-announce a session
    // that is still open. The dedupe sets survive on globalThis; the file tail
    // covers the case where this is a fresh process (or a fresh module instance)
    // and a session already started/finished before the plugin loaded.
    try {
      for (const sid of loadFinishedFromTail(LANE_DIR, 20)) S.finished.add(sid)
      for (const sid of loadOpenStartsFromTail(LANE_DIR, 20)) S.started.add(sid)
    } catch {}

    // A completed tool is token movement: count it per child and reset the clock.
    try {
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          const sid = event?.sessionID || event?.context?.sessionID
          if (!sid) return
          const s = S.tracked.get(sid)
          if (!s) return
          s.tools = (s.tools || 0) + 1
          touch(sid)
        } catch {}
      })
    } catch {}

    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({
        name, description, input, options: { codemode: true }, execute,
      })
      const jsonOut = (o) => ({ content: JSON.stringify(o) })

      add(
        "lane_health",
        "Live lane health for child sessions, captured from the event stream (never from opencode.db). Returns per-lane sessions/ok/stopped/stalls/429/p50 busy for 24h and 1h, the recommended and avoided lanes for a task class, and the one-line directive the main agent should obey.",
        {
          type: "object",
          properties: {
            taskClass: { type: "string", enum: TASK_CLASSES },
            window: { type: "string", enum: ["1h", "24h"] },
          },
          additionalProperties: false,
        },
        async (input = {}, context = {}) => {
          const taskClass = TASK_CLASSES.includes(input.taskClass) ? input.taskClass : "implementation"
          const win = input.window === "1h" ? "window1h" : "window24h"
          const { events, malformed } = readEvents(LANE_DIR)
          const now = Date.now()
          const r = rollup(events, now)
          const rec = recommend(r, taskClass)
          // Share is the share of ONE session, never a directory-wide sum. Prefer
          // the caller's own ledger; otherwise the most recent root session. The
          // session id and how it was chosen travel with the number so it can be
          // checked against state/live/<sid>.json by hand.
          const callerSessionID = typeof context?.sessionID === "string" && context.sessionID ? context.sessionID : null
          const share = shareForCaller(callerSessionID)
          return jsonOut({
            ok: true,
            window: win,
            taskClass,
            rollup: { [win]: r[win].lanes, totals: r.totals },
            recommend: rec,
            share: share
              ? {
                sessionID: share.sessionID,
                shareSource: share.source,
                sharePct: share.sharePct,
                pinnedHeavy: share.pinnedHeavy,
                totalHeavy: share.totalHeavy,
              }
              : { sessionID: null, shareSource: null, sharePct: null, pinnedHeavy: null, totalHeavy: null },
            directive: directive(r, {
              taskClass,
              share: share ? { pinned: share.pinnedHeavy, total: share.totalHeavy, sharePct: share.sharePct } : null,
            }),
            events: {
              events: events.length,
              malformed,
              file: path.join(LANE_DIR, "lane-events.jsonl"),
              rotated: S.lastRotated,
            },
          })
        },
      )

      add(
        "lane_health_probe",
        "Introspection for lane health: the last 5 raw records written this process, how many times each event type has been seen, and which child sessions are tracked. Use it to discover what OpenCode's event vocabulary actually is instead of guessing.",
        { type: "object", properties: {}, additionalProperties: false },
        async () => jsonOut({
          ok: true,
          records: S.probe.slice(),
          eventTypes: Object.fromEntries([...S.typeCounts.entries()].sort((a, b) => b[1] - a[1])),
          tracked: [...S.tracked.entries()].map(([sid, s]) => ({
            session: sid, lane: s.lane, agent: s.agent, tools: s.tools,
            idleSeconds: Math.round((Date.now() - s.lastMoveMs) / 1000), stalled: s.stalled,
          })),
          knownSessions: S.meta.size,
          cachedSessions: S.sessionCache.size,
          finishedSessions: S.finished.size,
          startedSessions: S.started.size,
          file: path.join(LANE_DIR, "lane-events.jsonl"),
          rotated: S.lastRotated,
        }),
      )
    })
  },
}
