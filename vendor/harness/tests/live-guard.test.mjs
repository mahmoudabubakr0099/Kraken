// Deterministic test of live-guard's delegation gate: drives the plugin hooks
// with a fake context, so the child-skip and the root-session block are proven
// without a model in the loop.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"

// Where the plugin lives; state goes to a throwaway install root so a seeded
// lane-events.jsonl can be tested without touching the real state/lane history.
// Relative to THIS file so the vendored copy tests the vendored plugin.
const INSTALL = process.env.OPENCODE_CONFIG_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CFG = fs.mkdtempSync(path.join(os.tmpdir(), "live-guard-test-"))
process.env.OPENCODE_CONFIG_DIR = CFG
const STATE = path.join(CFG, "state", "live")
const LANE = path.join(CFG, "state", "lane")
fs.mkdirSync(STATE, { recursive: true })

const pluginModule = await import(pathToFileURL(path.join(INSTALL, "plugins/live-guard.js")).href)
const plugin = pluginModule.default
const { extractText, taskClassOf } = pluginModule

const hooks = {}
const parents = { root_session: undefined, child_session: "root_session" }
const ctx = {
  session: {
    hook: (name, fn) => { hooks[`session.${name}`] = fn },
    get: async ({ sessionID }) => ({ sessionID, parentID: parents[sessionID] }),
  },
  tool: { hook: (name, fn) => { hooks[`tool.${name}`] = fn } },
}
await plugin.setup(ctx)

function seed(sid, heavy) {
  fs.writeFileSync(path.join(STATE, sid + ".json"), JSON.stringify({
    sessionID: sid, epoch: 1, startedAt: new Date().toISOString(),
    calls: heavy, heavy, delegated: [], memoryWrites: 0, capabilities: [],
    blocks: 0, override: false, tools: {}, updatedAt: new Date().toISOString(),
  }))
}

const before = hooks["tool.execute.before"]
if (!before) { console.log("FAIL: execute.before hook not registered"); process.exit(1) }

async function attempt(sid) {
  try {
    await before({ sessionID: sid, tool: "write", input: { path: "x.md" } })
    return "allowed"
  } catch (e) {
    return "blocked: " + String(e.message).slice(0, 40)
  }
}

function seedDelegated(sid, agents, heavy) {
  fs.writeFileSync(path.join(STATE, sid + ".json"), JSON.stringify({
    sessionID: sid, epoch: 1, startedAt: new Date().toISOString(),
    calls: heavy, heavy,
    delegated: agents.map((a) => {
      if (a && typeof a === "object" && !Array.isArray(a)) return { at: new Date().toISOString(), ...a }
      const [agent, childHeavy] = Array.isArray(a) ? a : [a, 0]
      return { agent, childHeavy, at: new Date().toISOString() }
    }),
    memoryWrites: 0, capabilities: [], blocks: 0, override: false, tools: {},
    updatedAt: new Date().toISOString(),
  }))
}

// Lane evidence: real captured record shapes (child.start / child.finish /
// provider.error), with `at` recent enough for the 24h/1h rollup windows.
function seedLane(records) {
  fs.mkdirSync(LANE, { recursive: true })
  for (const f of ["lane-events.jsonl", "lane-events.jsonl.1"]) {
    try { fs.rmSync(path.join(LANE, f), { force: true }) } catch {}
  }
  fs.writeFileSync(path.join(LANE, "lane-events.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n")
}
function clearLane() {
  for (const f of ["lane-events.jsonl", "lane-events.jsonl.1"]) {
    try { fs.rmSync(path.join(LANE, f), { force: true }) } catch {}
  }
}
const NOW = Date.now()
const MIN = 60 * 1000
const at = (minsAgo) => new Date(NOW - minsAgo * MIN).toISOString()
const WIN = "build@tokenrouter/deepseek/deepseek-v4.1-flash-1017-free"
const STOP = "build@freepi/deepseek-v4.1-flash"

seed("root_session", 9)
seed("child_session", 9)
seed("override_session", 9)
seed("released_session", 9)
// general and explore are pinned lanes, but their children did 0 heavy work:
// pinnedHeavy 0 / totalHeavy 9 = 0% => below the 25% floor => blocked.
seedDelegated("general_only", ["general", "explore"], 9)
// A real child ledger with 6 heavy calls: 6 / (18 + 6) = 25% => exactly at
// the floor => allowed.
fs.writeFileSync(path.join(STATE, "child_fast.json"), JSON.stringify({
  sessionID: "child_fast", epoch: 1, startedAt: new Date().toISOString(),
  calls: 6, heavy: 6, delegated: [], memoryWrites: 0, capabilities: [],
  blocks: 0, override: false, tools: {}, updatedAt: new Date().toISOString(),
}))
seedDelegated("pinned_lane", [{ agent: "free-fast", childHeavy: 0, childSessionID: "child_fast" }], 18)
// Presence without value: free-reason ran, but moved 0 heavy work.
// 0 / 18 = 0% => blocked.
seedDelegated("cosmetic", [["free-reason", 0]], 18)
// A child that really worked: the delegation record captured childHeavy 0 (the
// call returns before the child does anything), but the child's own ledger has
// 6 heavy calls. Only the lazy read can see that: 6 / (18 + 6) = 25% => allowed.
fs.writeFileSync(path.join(STATE, "child_worker.json"), JSON.stringify({
  sessionID: "child_worker", epoch: 1, startedAt: new Date().toISOString(),
  calls: 6, heavy: 6, delegated: [], memoryWrites: 0, capabilities: [],
  blocks: 0, override: false, tools: {}, updatedAt: new Date().toISOString(),
}))
seedDelegated("moved_work", [{ agent: "free-coder", childHeavy: 0, childSessionID: "child_worker" }], 18)
// The regression pair for value-not-presence:
// 6 / (18 + 6) = 25% => allowed exactly at the floor.
seedDelegated("share_floor_at_25", [["free-fast", 6]], 18)
// 2 / (18 + 2) = 10% => blocked below the floor.
seedDelegated("share_below_floor", [["free-fast", 2]], 18)
fs.writeFileSync(path.join(STATE, "released_session.json"), JSON.stringify({
  ...JSON.parse(fs.readFileSync(path.join(STATE, "released_session.json"), "utf8")), blocks: 3,
}))

// The user's explicit "do it yourself" must lift the gate for that task.
await hooks["session.prompt"]({ sessionID: "override_session", prompt: { text: "just do it yourself, no subagents" } })

const child1 = await attempt("child_session")
const child2 = await attempt("child_session")
const overrode = await attempt("override_session")
const released = await attempt("released_session")
const unpinned = await attempt("general_only")
const pinned = await attempt("pinned_lane")
const cosmetic = await attempt("cosmetic")
const moved = await attempt("moved_work")
const atFloor = await attempt("share_floor_at_25")
const belowFloor = await attempt("share_below_floor")
const root1 = await attempt("root_session")
const rootState = JSON.parse(fs.readFileSync(path.join(STATE, "root_session.json"), "utf8"))

// Evidence: the directive actually pushed into a model call, with the share in
// the head line. share_floor_at_25 => 6 / 24 = 25%, share_below_floor => 2 / 20 = 10%.
async function directiveFor(sid) {
  const system = []
  await hooks["session.context"]({ sessionID: sid, system })
  return system.map((s) => s.text).join("\n") || "(no directive)"
}
console.log("DIRECTIVE SAMPLE (share_floor_at_25):")
console.log(await directiveFor("share_floor_at_25"))
console.log("\nDIRECTIVE SAMPLE (share_below_floor):")
console.log(await directiveFor("share_below_floor"))
console.log("")

// Regression: real subagent results are nested content parts
// ({content:[{type:"text",text:"... sessionID: ses_..."}]}), so the old
// JSON.parse(raw).sessionID / String(raw) extraction yielded null and the share
// gate counted 0% even though the child did real heavy work.
const after = hooks["tool.execute.after"]
if (!after) { console.log("FAIL: execute.after hook not registered"); process.exit(1) }

async function recordDelegation(sid, parentHeavy, result) {
  seed(sid, parentHeavy)
  await after({
    sessionID: sid, tool: "subagent", status: "completed",
    input: { agent: "free-coder" }, result,
  })
  return JSON.parse(fs.readFileSync(path.join(STATE, sid + ".json"), "utf8")).delegated[0] || {}
}

// The child ledger is keyed by the id the hook actually captured, so it must be
// named ses_child_extract.json: childHeavyOf() resolves fileFor(childSessionID).
seed("ses_child_extract", 6)
const nestedRec = await recordDelegation("extract_parent", 18, {
  content: [{ type: "text", text: "Subagent started (sessionID: ses_child_extract)" }],
})
const extractAllowed = await attempt("extract_parent")

const jsonRec = await recordDelegation("extract_parent_json", 18, '{"sessionID":"ses_child_extract"}')
const noneRec = await recordDelegation("extract_parent_none", 18, {
  content: [{ type: "text", text: "no id here" }],
})

console.log("\nEXTRACTOR ON THE THREE REAL RESULT SHAPES:")
for (const shape of [
  { content: [{ type: "text", text: "Subagent started (sessionID: ses_child_extract)" }] },
  '{"sessionID":"ses_child_extract"}',
  { content: [{ type: "text", text: "no id here" }] },
]) {
  console.log("  " + JSON.stringify(shape) + " => " + JSON.stringify(extractText(shape)))
}

async function attemptFull(sid) {
  try {
    await before({ sessionID: sid, tool: "write", input: { path: "x.md" } })
    return "(allowed)"
  } catch (e) {
    return String(e.message)
  }
}

// ---- measured lane directive ----------------------------------------------
// One lane that succeeded recently, one that stopped twice within the hour.
seedLane([
  { at: at(10), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.start" },
  { at: at(9), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.finish", outcome: "succeeded", busySeconds: 1300 },
  { at: at(30), session: "ses_lane_stop_a", agent: "build", lane: STOP, type: "child.finish", outcome: "failed", busySeconds: 40 },
  { at: at(20), session: "ses_lane_stop_b", agent: "build", lane: STOP, type: "child.finish", outcome: "failed", busySeconds: 40 },
])

// 9 heavy calls in-house, no subagent => DELEGATION DEBT with the measured line.
seed("lane_debt", 9)
const debtText = await directiveFor("lane_debt")

// Same gate thresholds, with lane evidence in the message: 2/(18+2) = 10% =>
// blocked at 18 heavy; 6/(18+6) = 25% => allowed exactly at the floor.
seedDelegated("lane_gate_blocked", [["free-fast", 2]], 18)
seedDelegated("lane_gate_allowed", [["free-fast", 6]], 18)
const blockedFull = await attemptFull("lane_gate_blocked")
const allowedAt25 = await attempt("lane_gate_allowed")

// Fallback: no capture file at all => the exact old static sentence, no throw.
clearLane()
seed("lane_fallback", 9)
const fallbackText = await directiveFor("lane_fallback")

console.log("\nDEBT WITH REAL-SHAPED LANE EVIDENCE:\n" + debtText)
console.log("\nDELEGATION_REQUIRED WITH LANE EVIDENCE:\n" + blockedFull)
console.log("\nDEBT WITH NO LANE EVIDENCE (fallback):\n" + fallbackText)

// ---- lane fallback on subagent dispatch -----------------------------------
// Synthetic install: pins in agents/*.md and opencode.jsonc, an ordered router
// policy, and lane evidence that freepi stopped twice within the hour. The
// contract: a dispatch that would land on freepi must not go out unchanged.
fs.mkdirSync(path.join(CFG, "agents"), { recursive: true })
fs.writeFileSync(path.join(CFG, "agents", "build.md"), "---\nmodel: freepi/deepseek-v4.1-flash\n---\n\nBuild.\n")
fs.writeFileSync(path.join(CFG, "agents", "research.md"), "---\nmodel: freepi/particle\n---\n\nResearch.\n")
fs.writeFileSync(path.join(CFG, "opencode.jsonc"), '{\n  // a comment the parser must survive\n  "agents": { "free-fast": { "model": { "providerID": "freepi", "model": "ling-3.0-flash" } } }\n}\n')
fs.mkdirSync(path.join(CFG, "state"), { recursive: true })
fs.writeFileSync(path.join(CFG, "state", "router-policy.json"), JSON.stringify({
  version: 3,
  classes: {
    coding: ["freepi/deepseek-v4.1-flash", "deepai-free/deepseek-v4.1-flash"],
    long: ["freepi/particle", "deepai-free/glm-5.3-flash"],
  },
}))
seedLane([
  { at: at(30), session: "ses_pin_stop_a", agent: "build", lane: STOP, type: "child.finish", outcome: "failed", busySeconds: 40 },
  { at: at(20), session: "ses_pin_stop_b", agent: "build", lane: STOP, type: "child.finish", outcome: "failed", busySeconds: 40 },
])
async function dispatchLane(input) {
  try {
    await before({ sessionID: "lane_probe_parent", tool: "subagent", input })
    return { ok: true, model: input.model === undefined ? null : input.model }
  } catch (e) {
    return { ok: false, error: String(e.message) }
  }
}
const fallbackDispatch = await dispatchLane({ agent: "build" })
const healthyDispatch = await dispatchLane({ agent: "build", model: "deepai-free/qwen-3.8-flash" })
let delegateLine = null
if (fallbackDispatch.ok) {
  try {
    delegateLine = fs.readFileSync(path.join(LANE, "lane-events.jsonl"), "utf8")
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
      .filter((r) => r.type === "delegate.model").pop() || null
  } catch {}
}
console.log("\nSUBAGENT LANE FALLBACK:\n" + JSON.stringify(fallbackDispatch) + "\n" + JSON.stringify(healthyDispatch))

// ---- fleet line in the context hook ----------------------------------------
// A root session gets the FLEET line next to the LANES directive; a child gets
// neither. The line is cached 60 s per process, so the clock is driven instead
// of slept: within one minute the old line is reused, after it the new child
// appears.
seedLane([
  { at: at(10), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.start" },
  { at: at(9), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.finish", outcome: "succeeded", busySeconds: 1300 },
  { at: at(2), session: "ses_fleet_open", agent: "research", lane: "research@freepi/particle", type: "child.start" },
])
seed("fleet_root", 9)
const fleetRootText = await directiveFor("fleet_root")
const fleetChildText = await directiveFor("child_session")
const fleetOf = (t) => (t.match(/FLEET:[^\n]*/) || [""])[0]
const realNow = Date.now
let shift = 61 * 1000 // expire anything the calls above cached
Date.now = () => realNow() + shift
let t1f = "", t2f = "", t3f = ""
try {
  seedLane([{ at: at(3), session: "ses_fleet_a", agent: "build", lane: WIN, type: "child.start" }])
  t1f = fleetOf(await directiveFor("fleet_root"))
  seedLane([
    { at: at(3), session: "ses_fleet_a", agent: "build", lane: WIN, type: "child.start" },
    { at: at(2), session: "ses_fleet_b", agent: "research", lane: "research@freepi/particle", type: "child.start" },
  ])
  t2f = fleetOf(await directiveFor("fleet_root"))
  shift += 61 * 1000
  t3f = fleetOf(await directiveFor("fleet_root"))
} finally {
  Date.now = realNow
}

// ---- watch.json in the fleet line -----------------------------------------
// lane-watch.py's DB-backed snapshot wins over the event-derived set while it
// is fresh (<=15 min); a stale or malformed file is ignored and the line says
// source=events. The LANES directive is pushed in every case.
function seedWatch(doc) {
  fs.mkdirSync(LANE, { recursive: true })
  fs.writeFileSync(path.join(LANE, "watch.json"), typeof doc === "string" ? doc : JSON.stringify(doc))
}
seed("watch_root", 9)
const WATCH_EVENTS = [
  { at: at(10), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.start" },
  { at: at(9), session: "ses_lane_win", agent: "build", lane: WIN, type: "child.finish", outcome: "succeeded", busySeconds: 1300 },
  { at: at(3), session: "ses_watch_a", agent: "build", lane: WIN, type: "child.start" },
  { at: at(2), session: "ses_watch_b", agent: "research", lane: "research@freepi/particle", type: "child.start" },
  { at: at(1), session: "ses_watch_c", agent: "verify", lane: "verify@freepi/particle", type: "child.start" },
]
let tW1 = "", tW2 = "", tW3 = "", w1 = "", w2 = "", w3 = "", shiftW = 183 * 1000
try {
  Date.now = () => realNow() + shiftW
  seedLane(WATCH_EVENTS)
  seedWatch({ at: at(2), open_total: 1, open: [
    { session: "ses_watch_a", agent: "build", provider: "tokenrouter", model: "m", lane: WIN, age_min: 20, silent_min: 3, stall: false },
  ] })
  w1 = await directiveFor("watch_root"); tW1 = fleetOf(w1)
  shiftW += 61 * 1000
  Date.now = () => realNow() + shiftW
  seedWatch({ at: at(30), open_total: 1, open: [
    { session: "ses_watch_a", agent: "build", provider: "tokenrouter", model: "m", lane: WIN, age_min: 40, silent_min: 30, stall: true },
  ] })
  w2 = await directiveFor("watch_root"); tW2 = fleetOf(w2)
  shiftW += 61 * 1000
  Date.now = () => realNow() + shiftW
  seedWatch("{ this is not json")
  w3 = await directiveFor("watch_root"); tW3 = fleetOf(w3)
} finally {
  Date.now = realNow
}

const checks = [
  ["child is never gated (a child IS the delegation)", child1 === "allowed" && child2 === "allowed"],  ["user override (\"do it yourself\") lifts the gate", overrode === "allowed"],
  ["gate releases after 3 refusals instead of deadlocking", released === "allowed"],
  ["root with 9 heavy calls and no delegation is blocked", root1.startsWith("blocked: DELEGATION_REQUIRED")],
  ["block counter incremented on the root session", rootState.blocks === 1],
  ["general+explore moved no child work: 0% share is blocked", unpinned.startsWith("blocked: DELEGATION_REQUIRED")],
  ["a pinned lane whose child ledger has 6 heavy is allowed at 25%", pinned === "allowed"],
  ["a pinned lane that moved no work is blocked (presence is not value)", cosmetic.startsWith("blocked: DELEGATION_REQUIRED")],
  ["a pinned lane that moved real work is not blocked", moved === "allowed"],
  ["share exactly at the 25% floor is allowed (6/24)", atFloor === "allowed"],
  ["share below the floor is blocked (2/20 = 10%)", belowFloor.startsWith("blocked: DELEGATION_REQUIRED")],
  ["nested content parts capture the child id via regex", nestedRec.childSessionID === "ses_child_extract" && nestedRec.childSessionSource === "regex"],
  ["a JSON string result is parsed for the child id", jsonRec.childSessionID === "ses_child_extract" && jsonRec.childSessionSource === "parsed"],
  ["a result with no id records null and source none", noneRec.childSessionID === null && noneRec.childSessionSource === "none"],
  ["a captured child ledger clears the share gate (6/24 = 25%)", extractAllowed === "allowed"],
  // Measured lane directive: the DEBT copy names the lane that actually
  // succeeded, drops the fixed free-long/free-reason sentence, and the gate
  // message carries the same measured line.
  ["lane evidence: DEBT text names the measured LANES line", debtText.includes("LANES:") && debtText.includes(WIN)],
  ["lane evidence: DEBT text drops the old static lane sentence", !debtText.includes("free-long for bulk reading") && !debtText.includes("bulk reading to free-long")],
  ["lane evidence: DELEGATION_REQUIRED carries the LANES line at 10% share", blockedFull.startsWith("DELEGATION_REQUIRED") && blockedFull.includes("LANES:") && blockedFull.includes(WIN)],
  ["lane evidence: gate still allows exactly at the 25% floor", allowedAt25 === "allowed"],
  ["no lane file: DEBT text falls back to the exact old sentence", fallbackText.includes("Route the next mechanical chunk to free-fast (ling-3.0-flash) or free-coder (deepseek-v4.1-flash), bulk reading to free-long, review to free-reason.") && !fallbackText.includes("LANES:")],
  ["taskClass: write/edit/patch => implementation, no calls => implementation", taskClassOf({ tools: { write: 1 } }) === "implementation" && taskClassOf({ tools: { edit: 2, read: 1 } }) === "implementation" && taskClassOf({ tools: { patch: 1 } }) === "implementation" && taskClassOf({ tools: {} }) === "implementation"],
  ["taskClass: shell-only => mechanical", taskClassOf({ tools: { shell: 4 } }) === "mechanical"],
  ["taskClass: read/search-only => research", taskClassOf({ tools: { read: 3, grep: 1, glob: 1 } }) === "research"],
  // Lane fallback: a static pin on an observed-dead provider must never be
  // dispatched unchanged. Which mechanism (input.model rewrite vs refusal) is
  // this build's real behaviour; both are accepted, silently dispatching is not.
  ["subagent pinned to an unhealthy provider is never dispatched unchanged",
    fallbackDispatch.ok
      ? fallbackDispatch.model !== "freepi/deepseek-v4.1-flash"
      : /^LANE_SUBSTITUTE_REQUIRED/.test(fallbackDispatch.error)],
  ["lane fallback resolves to the first healthy candidate in policy order",
    fallbackDispatch.ok
      ? fallbackDispatch.model === "deepai-free/deepseek-v4.1-flash"
      : fallbackDispatch.error.includes("deepai-free/deepseek-v4.1-flash")],
  ["a healthy explicit model is never rewritten by the lane fallback",
    healthyDispatch.ok && healthyDispatch.model === "deepai-free/qwen-3.8-flash"],
  ["a rewrite (when used) is recorded as delegate.model with from/to",
    !fallbackDispatch.ok || (delegateLine !== null &&
      delegateLine.from === "freepi/deepseek-v4.1-flash" &&
      delegateLine.to === "deepai-free/deepseek-v4.1-flash" &&
      delegateLine.agent === "build" && delegateLine.taskClass === "coding")],
  // Fleet status: the per-turn line a parent sees while a background child is
  // stuck in retry backoff (it never goes idle, so nothing else wakes the parent).
  ["root context carries both the FLEET line and the LANES line",
    fleetRootText.includes("FLEET:") && fleetRootText.includes("LANES:")],
  ["a child session gets no FLEET line (early return preserved)",
    !fleetChildText.includes("FLEET:")],
  ["the fleet line is cached for 60 s and recomputed after expiry",
    t1f.includes("open=1") && t2f === t1f && t3f.includes("open=2")],
  // watch.json: the DB-backed snapshot beats the event-derived set while fresh.
  ["a fresh watch.json wins over events (open=1, no source=events)",
    tW1.includes("open=1") && !tW1.includes("source=events") && tW1.includes("build@tokenrouter 3m")],
  ["watch.json older than 15 min is ignored (event fallback, open=3)",
    tW2.includes("open=3") && tW2.includes("source=events")],
  ["a malformed watch.json is ignored, never thrown (event fallback)",
    tW3.includes("open=3") && tW3.includes("source=events")],
  ["the LANES directive is still pushed with a fresh, stale or malformed watch.json",
    w1.includes("LANES:") && w2.includes("LANES:") && w3.includes("LANES:")],
]

let failed = 0
for (const [name, ok] of checks) {
  console.log((ok ? "PASS  " : "FAIL  ") + name)
  if (!ok) failed++
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed")
console.log(`total: ${checks.length} checks, ${failed} failed`)
try { fs.rmSync(CFG, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)
