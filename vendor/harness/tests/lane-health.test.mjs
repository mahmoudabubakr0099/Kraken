// Deterministic lane-health tests: real event shapes, no model, no DB, no
// timers. The stall boundary is driven through stallDue() so it costs nothing.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"

// Resolve relative to THIS file, not the home directory: the copy under
// vendor/harness/tests must exercise vendor/harness/lib, otherwise a vendored
// suite silently tests the deployment and vendor drift stays invisible.
const CFG = process.env.OPENCODE_CONFIG_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const lib = await import(pathToFileURL(path.join(CFG, "lib/lane-health.js")).href)
const {
  laneOf, projectEvent, appendRecord, readEvents, rollup, recommend, directive,
  stallDue, resetProjection, shareFor, latestRoot, loadFinishedFromTail,
  loadOpenStartsFromTail, eventSessionID, STALL_MS, STOPS_PER_HOUR_LIMIT, LANE_CLASSES,
  fleetLine,
} = lib

let failed = 0
let total = 0
function check(name, ok) {
  total++
  console.log((ok ? "PASS  " : "FAIL  ") + name)
  if (!ok) failed++
}

const NOW = Date.parse("2026-12-07T22:12:00Z")
const iso = (agoMs) => new Date(NOW - agoMs).toISOString()
const MIN = 60 * 1000
const HOUR = 60 * MIN

// ---------------------------------------------------------------- 1. 429 retry

resetProjection()
// The real idle row: outcome failed AND a provider error payload.
const idle429 = {
  type: "session.idle",
  properties: {
    sessionID: "ses_build_freepi_1",
    info: {
      id: "ses_build_freepi_1",
      parentID: "ses_root",
      agent: "build",
      model: JSON.stringify({ id: "deepseek-v4.1-flash", providerID: "freepi", variant: "high" }),
      time_busy: 4200,
    },
    outcome: "failed",
    error: { type: "provider.rate-limit", message: "spare capacity is busy", status: 429, retryAfterMs: 30000 },
  },
}

const p429 = projectEvent(idle429, NOW)
check("429 idle is classified as provider.error (no attempt field)", p429.record && p429.record.type === "provider.error")
check("429 record carries httpStatus 429 and errorType", p429.record.httpStatus === 429 && p429.record.errorType === "provider.rate-limit")
check("429 record carries provider/model and retryAfterMs", p429.record.provider === "freepi" && p429.record.model === "deepseek-v4.1-flash" && p429.record.retryAfterMs === 30000)
check("429 record lane is agent@provider/model", p429.record.lane === "build@freepi/deepseek-v4.1-flash")

const retryWithAttempt = {
  type: "message.updated",
  properties: {
    sessionID: "ses_build_freepi_1",
    message: {
      type: "assistant",
      data: {
        time: { created: NOW - 1000 }, agent: "build",
        model: { id: "deepseek-v4.1-flash", providerID: "freepi", variant: "high" },
        finish: "error",
        error: { type: "provider.free-limit", message: "spare capacity is busy", status: 429, attempt: 2, retryAfterMs: 60000 },
      },
    },
  },
}
const pRetry = projectEvent(retryWithAttempt, NOW)
check("429 with attempt=2 is classified as provider.retry", pRetry.record && pRetry.record.type === "provider.retry" && pRetry.record.attempt === 2)

const r429 = rollup([p429.record], NOW)
const lane429 = r429.window24h.lanes["build@freepi/deepseek-v4.1-flash"]
check("count429 increments in the 24h rollup", !!lane429 && lane429.count429 === 1)
check("a 429 alone is not counted as a stop", !!lane429 && lane429.stopped === 0)

// ---------------------------------------------------------------- 2. stall boundary

check("stall due exactly at 6:00.000", stallDue(0, STALL_MS) === true)
check("no stall at 5:59.999", stallDue(0, STALL_MS - 1) === false)
check("no stall before any movement window", stallDue(NOW, NOW - 1000) === false)
check("no movement ever recorded never throws", stallDue(undefined, NOW) === false && stallDue(NaN, NOW) === false)

// ---------------------------------------------------------------- 3. rotation

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-"))
// Rotation keeps exactly two files (current + .1), so older lines are dropped on
// purpose: the file is bounded telemetry, not an archive. 35 records at ~208
// bytes and maxBytes 2000 leaves 5 records in the new file.
const written = 35
let rotations = 0
for (let i = 0; i < written; i++) {
  const res = appendRecord(tmp, { at: iso(i * MIN), type: "child.start", session: "ses_" + i, agent: "build", lane: "build@opencode/subq", pad: "x".repeat(80) }, { maxBytes: 2000 })
  if (res.rotated) rotations++
}
const file = path.join(tmp, "lane-events.jsonl")
const rotatedFile = path.join(tmp, "lane-events.jsonl.1")
const linesIn = (p) => fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).length
check("appendRecord rotates when the file passes maxBytes", rotations > 0 && fs.existsSync(rotatedFile))
check("the rotated predecessor is retained and the live file is bounded",
  linesIn(rotatedFile) === 10 && linesIn(file) === 5)
check("the new file is smaller than its rotated predecessor", fs.statSync(file).size < fs.statSync(rotatedFile).size)
const read = readEvents(tmp)
check("readEvents sees both the current file and the rotated one",
  read.events.length === linesIn(file) + linesIn(rotatedFile) && read.events.length === 15)
check("readEvents reports zero malformed on clean input", read.malformed === 0)

fs.appendFileSync(file, "{not json\n", "utf8")
const readBad = readEvents(tmp)
check("readEvents skips a malformed line and counts it", readBad.events.length === 15 && readBad.malformed === 1)
fs.rmSync(tmp, { recursive: true, force: true })

// ---------------------------------------------------------------- 4. ranking

const MODEL_A = { id: "subq-savant-1.4-free", providerID: "opencode", variant: "high" }
const MODEL_B = { id: "deepseek-v4.1-flash", providerID: "freepi", variant: "high" }
const laneA = laneOf("build", MODEL_A)
const laneB = laneOf("free-coder", MODEL_B)

function ev(agent, model, session, ageMs) {
  return { at: iso(ageMs), session, agent, lane: laneOf(agent, model) }
}
function start(agent, model, session, ageMs) { return { ...ev(agent, model, session, ageMs), type: "child.start" } }
function finish(agent, model, session, ageMs, outcome, busySeconds) {
  return { ...ev(agent, model, session, ageMs), type: "child.finish", outcome, busySeconds, tokens: 1200, tools: 4 }
}
function stall(agent, model, session, ageMs) { return { ...ev(agent, model, session, ageMs), type: "stall", idleSeconds: 420 } }
function e429(agent, model, session, ageMs) {
  return { ...ev(agent, model, session, ageMs), type: "provider.retry", errorType: "provider.rate-limit", httpStatus: 429, attempt: 3, retryAfterMs: 60000, provider: "freepi", model: "deepseek-v4.1-flash" }
}

const events = []
// Lane A: 10 finished sessions, all ok, p50 288s, nothing recent.
for (let i = 0; i < 10; i++) {
  events.push(start("build", MODEL_A, `ses_a_${i}`, 20 * HOUR - i * MIN))
  events.push(finish("build", MODEL_A, `ses_a_${i}`, 20 * HOUR - i * MIN - 5 * MIN, "succeeded", i % 2 ? 300 : 276))
}
// Lane B: 10 sessions, 3 ok, 4 failed (two of them in the last hour), 2 stalls, 4x429.
for (let i = 0; i < 10; i++) {
  const age = 18 * HOUR - i * MIN
  events.push(start("free-coder", MODEL_B, `ses_b_${i}`, age))
  if (i < 3) events.push(finish("free-coder", MODEL_B, `ses_b_${i}`, age - 4 * MIN, "succeeded", 30))
}
events.push(finish("free-coder", MODEL_B, "ses_b_3", 20 * MIN, "failed", 8))
events.push(finish("free-coder", MODEL_B, "ses_b_4", 40 * MIN, "failed", 9))
events.push(finish("free-coder", MODEL_B, "ses_b_5", 9 * HOUR, "failed", 7))
events.push(finish("free-coder", MODEL_B, "ses_b_6", 10 * HOUR, "failed", 6))
events.push(stall("free-coder", MODEL_B, "ses_b_7", 11 * HOUR))
events.push(stall("free-coder", MODEL_B, "ses_b_8", 12 * HOUR))
for (let i = 0; i < 4; i++) events.push(e429("free-coder", MODEL_B, `ses_b_${i + 2}`, 13 * HOUR + i * MIN))

let r = rollup(events, NOW)
const a = r.window24h.lanes[laneA]
const b = r.window24h.lanes[laneB]
check("lane A rolls up as 10 sessions / 10 ok", a.sessions === 10 && a.ok === 10)
check("lane A p50 busy is 288s", a.p50Busy === 288)
check("lane B rolls up as 3 ok / 6 stopped (4 failed + 2 stalls) / 4x429",
  b.ok === 3 && b.stopped === 6 && b.stalls === 2 && b.count429 === 4 && b.sessions === 10)

let rec = recommend(r, "implementation")
check("lane A is preferred for implementation", rec.preferred[0] && rec.preferred[0].lane === laneA)
check("lane B is not preferred", !rec.preferred.some((p) => p.lane === laneB))
check("lane B is in avoid with the two-stop reason", rec.avoid.some((x) => x.lane === laneB && x.reason === "two stops within the hour"))
check("lane B's 24h score is negative", recommend(r, "implementation").preferred.every((p) => p.lane !== laneB))

// Rule 2: two stops for A inside the hour removes it from preferred.
events.push(finish("build", MODEL_A, "ses_a_x", 5 * MIN, "failed", 3))
events.push(finish("build", MODEL_A, "ses_a_y", 15 * MIN, "failed", 4))
r = rollup(events, NOW)
rec = recommend(r, "implementation")
check("two stops in the hour remove lane A from preferred", !rec.preferred.some((p) => p.lane === laneA))
check("lane A lands in avoid with the two-stop reason", rec.avoid.some((x) => x.lane === laneA && x.reason === "two stops within the hour" && x.stopsLastHour >= 2))
check("STOPS_PER_HOUR_LIMIT is 2", STOPS_PER_HOUR_LIMIT === 2)

// ------------------------------------- 4b. avoid is disqualifying (incoherence)
//
// The measured bug: one lane was simultaneously preferred[0] and in avoid
// ("0/1 ok" with "429 at 01:43Z"). Any lane in avoid must be removed from
// preferred — a clean 24h record is not an exemption for the hour.

// 1x429 in the hour on an otherwise 10/10 lane: avoided, never preferred.
const only429 = []
for (let i = 0; i < 10; i++) {
  only429.push(start("free-coder", MODEL_B, `ses_c_${i}`, 9 * HOUR - i * MIN))
  only429.push(finish("free-coder", MODEL_B, `ses_c_${i}`, 9 * HOUR - i * MIN - 4 * MIN, "succeeded", 20))
}
only429.push(e429("free-coder", MODEL_B, "ses_c_rl", 20 * MIN))
const laneC = laneOf("free-coder", MODEL_B)
const rec429only = recommend(rollup(only429, NOW), "implementation")
check("a 1x429-in-the-hour lane is in avoid with the 429 reason",
  rec429only.avoid.some((x) => x.lane === laneC && /^429 at \d{2}:\d{2}Z$/.test(x.reason)))
check("a 1x429-in-the-hour lane is removed from preferred (10/10 ok does not save it)",
  !rec429only.preferred.some((p) => p.lane === laneC))

// A single stop: avoided while it is inside the hour, back in preferred once it
// ages out of the 1h window.
function stopLaneFixture(stopAgeMs) {
  const evs = []
  for (let i = 0; i < 5; i++) {
    evs.push(start("build", MODEL_A, `ses_d_${i}`, 5 * HOUR - i * MIN))
    evs.push(finish("build", MODEL_A, `ses_d_${i}`, 5 * HOUR - i * MIN - 4 * MIN, "succeeded", 100))
  }
  evs.push(finish("build", MODEL_A, "ses_d_stop", stopAgeMs, "failed", 5))
  return rollup(evs, NOW)
}
const laneD = laneOf("build", MODEL_A)
const recD50 = recommend(stopLaneFixture(50 * MIN), "implementation")
check("a lane with one stop 50 minutes ago is in avoid",
  recD50.avoid.some((x) => x.lane === laneD && x.reason.startsWith("stopped at ") && x.stopsLastHour === 1))
check("...and is removed from preferred", !recD50.preferred.some((p) => p.lane === laneD))
const recD70 = recommend(stopLaneFixture(70 * MIN), "implementation")
check("the same lane with the stop 70 minutes ago is back in preferred",
  recD70.preferred.some((p) => p.lane === laneD) && !recD70.avoid.some((x) => x.lane === laneD))

// Every candidate for the class in avoid: no recommendation at all, and the
// directive says so instead of naming an avoided lane.
const allAvoid = []
for (let i = 0; i < 6; i++) {
  allAvoid.push(start("build", MODEL_A, `ses_e_b_${i}`, 6 * HOUR - i * MIN))
  allAvoid.push(finish("build", MODEL_A, `ses_e_b_${i}`, 6 * HOUR - i * MIN - 4 * MIN, "succeeded", 50))
}
allAvoid.push(finish("build", MODEL_A, "ses_e_b_1x", 10 * MIN, "failed", 4))
allAvoid.push(finish("build", MODEL_A, "ses_e_b_2x", 25 * MIN, "failed", 4))
for (let i = 0; i < 6; i++) {
  allAvoid.push(start("free-coder", MODEL_B, `ses_e_c_${i}`, 7 * HOUR - i * MIN))
  allAvoid.push(finish("free-coder", MODEL_B, `ses_e_c_${i}`, 7 * HOUR - i * MIN - 4 * MIN, "succeeded", 20))
}
allAvoid.push(finish("free-coder", MODEL_B, "ses_e_c_1x", 35 * MIN, "failed", 4))
const rAll = rollup(allAvoid, NOW)
const recAll = recommend(rAll, "implementation")
const lineAll = directive(rAll, { taskClass: "implementation", share: 0.62 })
check("when every class candidate is avoided, preferred is empty", recAll.preferred.length === 0)
check("the directive says all candidates were avoided", lineAll.includes("none observed (all candidates avoided)"))
check("...still names an avoided lane", lineAll.includes(laneA) || lineAll.includes(laneB))
check("...stays one line and <= 220 chars", !/[\r\n]/.test(lineAll) && lineAll.length <= 220)
console.log("\nDIRECTIVE (all candidates avoided):\n" + lineAll + "\n")

// Today's measured shape: free-fast with 1x429 in the hour and no stops, build
// with two stops in the hour. Neither may be preferred for mechanical.
const MODEL_FF = { id: "ling-3.0-flash", providerID: "freepi" }
const laneFF = laneOf("free-fast", MODEL_FF)
const today = []
today.push(start("free-fast", MODEL_FF, "ses_ff_rl", 24 * MIN))
today.push(e429("free-fast", MODEL_FF, "ses_ff_rl", 24 * MIN))
for (let i = 0; i < 4; i++) {
  today.push(start("build", MODEL_B, `ses_tb_${i}`, 8 * HOUR - i * MIN))
  today.push(finish("build", MODEL_B, `ses_tb_${i}`, 8 * HOUR - i * MIN - 4 * MIN, "succeeded", 30))
}
today.push(finish("build", MODEL_B, "ses_tb_s1", 12 * MIN, "failed", 2))
today.push(finish("build", MODEL_B, "ses_tb_s2", 42 * MIN, "failed", 2))
const rToday = rollup(today, NOW)
const recToday = recommend(rToday, "mechanical")
const laneTodayBuild = laneOf("build", MODEL_B)
check("today's shape: free-fast (1x429, no stops) is avoided with the 429 reason",
  recToday.avoid.some((x) => x.lane === laneFF && /^429 at \d{2}:\d{2}Z$/.test(x.reason)))
check("today's shape: build is avoided with the two-stop reason",
  recToday.avoid.some((x) => x.lane === laneTodayBuild && x.reason === "two stops within the hour"))
check("today's shape: neither lane is preferred for mechanical",
  recToday.preferred.length === 0 && !recToday.preferred.some((p) => p.lane === laneFF || p.lane === laneTodayBuild))
const lineToday = directive(rToday, { taskClass: "mechanical", share: { pinned: 114, total: 127, sharePct: 90 } })
check("today's directive: no preferred lane, names an avoided lane and the share",
  lineToday.includes("none observed (all candidates avoided)") && lineToday.includes(laneFF) && lineToday.includes("90%"))
check("today's directive is one line <= 220 chars", !/[\r\n]/.test(lineToday) && lineToday.length <= 220)
check("today's directive keeps the share through the trim (reasons are what go)",
  lineToday.includes("share ") && /\d+%/.test(lineToday))
console.log("\nDIRECTIVE (today's real shape):\n" + lineToday + "\n")

// Length stress: three lanes with 100-character names and two reasons each. The
// 220-char budget may drop reasons, evidence and the heavy counts — never the
// share, and never the single line.
const longModel = (tag) => ({
  id: `extremely-long-model-identifier-${tag}-`.padEnd(58, "x"),
  providerID: "provider-with-a-very-long-name",
})
const stressLanes = [
  { agent: "build", model: longModel("alpha") },
  { agent: "free-coder", model: longModel("beta") },
  { agent: "free-fast", model: longModel("gamma") },
].map((s) => ({ ...s, lane: laneOf(s.agent, s.model) }))
const stress = []
for (const s of stressLanes) {
  stress.push(start(s.agent, s.model, `ses_ls_${s.agent}`, 20 * MIN))
  stress.push(finish(s.agent, s.model, `ses_ls_${s.agent}_1`, 10 * MIN, "failed", 3))
  stress.push(finish(s.agent, s.model, `ses_ls_${s.agent}_2`, 25 * MIN, "failed", 3))
  stress.push(e429(s.agent, s.model, `ses_ls_${s.agent}_3`, 5 * MIN))
}
const rStress = rollup(stress, NOW)
const lineStress = directive(rStress, { taskClass: "implementation", share: { pinned: 9, total: 41, sharePct: 22 } })
check("length stress: three long-name lanes are all avoided",
  recommend(rStress, "implementation").avoid.length >= 3)
check("length stress: the share survives the 220-char budget",
  lineStress.includes("share ") && lineStress.includes("%"))
check("length stress: still one line <= 220 chars",
  !/[\r\n]/.test(lineStress) && lineStress.length <= 220)
console.log("\nDIRECTIVE (length stress):\n" + lineStress + "\n")

// ---------------------------------------------------------------- 5. directive

const docEvents = []
const MODEL_SUBQ = { id: "subq-savant-1.4-free", providerID: "opencode", variant: "high" }
const laneSubq = laneOf("build", MODEL_SUBQ)
const laneFreepi = laneOf("build", MODEL_B)
for (let i = 0; i < 28; i++) {
  docEvents.push(start("build", MODEL_SUBQ, `ses_s_${i}`, 22 * HOUR - i * MIN))
  if (i < 26) docEvents.push(finish("build", MODEL_SUBQ, `ses_s_${i}`, 22 * HOUR - i * MIN - 5 * MIN, "succeeded", i % 2 ? 300 : 276))
}
docEvents.push(start("build", MODEL_B, "ses_f_1", 3 * HOUR))
docEvents.push(finish("build", MODEL_B, "ses_f_1", 3 * HOUR - 5 * MIN, "succeeded", 3))
docEvents.push(stall("build", MODEL_B, "ses_f_2", 10 * MIN))
const rDoc = rollup(docEvents, NOW)
const line = directive(rDoc, { taskClass: "implementation", share: { pinned: 43, total: 56 } })
console.log("\nDIRECTIVE (doc numbers):\n" + line + "\n")
check("directive names the preferred lane", line.includes(laneSubq))
check("directive names the avoid lane", line.includes(laneFreepi))
check("directive carries the avoid stop timestamp", /\d{2}:\d{2}Z/.test(line))
check("directive carries the share percent", line.includes("77%") && line.includes("43/56"))
check("directive is one line", !/[\r\n]/.test(line))
check("directive is <= 220 chars", line.length <= 220)
check("directive says none observed when a class has no evidence", directive(rDoc, { taskClass: "critique", share: 0.5 }).includes("none observed"))
check("directive renders unknown share without throwing", /share/.test(directive(rDoc, { taskClass: "implementation" })))

// ---------------------------------------------------------------- 6. tolerance

resetProjection()
let threw = null
let unknown
try {
  unknown = projectEvent({ type: "session.prompted.reloaded", properties: { sessionID: "ses_zzz" } }, NOW)
} catch (e) { threw = e }
check("an unknown event type does not throw", threw === null)
check("an unknown event type yields at most one event.unknown record", !!unknown && unknown.record.type === "event.unknown" && unknown.record.eventType === "session.prompted.reloaded")
const repeat = projectEvent({ type: "session.prompted.reloaded", properties: { sessionID: "ses_zzz" } }, NOW)
check("the same unknown type is not written twice", repeat.record === null)

check("malformed model JSON yields unknown/unknown parts", laneOf("build", "{not json") === "build@unknown/unknown")
check("missing agent and model yield an all-unknown lane", laneOf(undefined, undefined) === "unknown@unknown/unknown")
check("model as a plain provider/model string parses", laneOf("build", "freepi/deepseek-v4.1-flash") === "build@freepi/deepseek-v4.1-flash")
check("LANE_CLASSES covers the five task classes",
  ["implementation", "verification", "research", "mechanical", "critique"].every((c) => Array.isArray(LANE_CLASSES[c])))

// A finish event that carries only a session id (the live shape) must inherit
// the lane captured at child.start, not invent unknown@unknown/unknown.
resetProjection()
const bareFinish = {
  type: "session.idle",
  properties: { sessionID: "ses_child_9", outcome: "failed", info: { id: "ses_child_9" } },
}
const bareRec = projectEvent(bareFinish, NOW, { metaFor: (sid) => sid === "ses_child_9" ? { agent: "build", lane: "build@opencode/subq-savant-1.4-free" } : null })
check("a bare finish inherits the lane captured at child.start",
  bareRec.record && bareRec.record.lane === "build@opencode/subq-savant-1.4-free" && bareRec.record.agent === "build")

// A session emits several terminal events; only the first may be counted, or a
// single session reads as 2/1 ok.
resetProjection()
const firstFinish = projectEvent({ type: "session.execution.succeeded", properties: { sessionID: "ses_child_7", info: { tokens: { input: 10, output: 5 } } } }, NOW, { metaFor: () => ({ agent: "build", lane: laneOf("build", MODEL_A) }) })
const secondFinish = projectEvent({ type: "session.idle", properties: { sessionID: "ses_child_7", outcome: "succeeded" } }, NOW + 20, { metaFor: () => ({ agent: "build", lane: laneOf("build", MODEL_A) }) })
check("a session is counted as finished only once",
  firstFinish.record && firstFinish.record.type === "child.finish" && secondFinish.record === null)

// Streaming step/tool events are movement, not unknown noise.
resetProjection()
const step = projectEvent({ type: "session.step.started", properties: { sessionID: "ses_child_9" } }, NOW)
const toolCalled = projectEvent({ type: "session.tool.called", properties: { sessionID: "ses_child_9" } }, NOW)
check("step and tool events are movement and write no record",
  step.record === null && step.move === true && toolCalled.record === null && toolCalled.move === true)

// ------------------------------------------------------- 7. real vocabulary
//
// The pre-fix capture was 182/229 event.unknown. These are the measured event
// types; none of the environmental ones may produce a line again.

resetProjection()
const ignoredChecks = []
for (const t of [
  "shell.created", "shell.exited", "shell.deleted",
  "project.updated", "provider.updated", "model.updated",
  "session.instructions.updated", "session.inbox.enqueued",
  "session.inbox.delivered", "experimental.job.updated",
]) {
  const r7 = projectEvent({ type: t, properties: { sessionID: "ses_noise_1" } }, NOW)
  ignoredChecks.push(r7.record === null && !r7.move && r7.ignore === true)
}
check("all ten environmental event types are ignored (no record, no write)",
  ignoredChecks.every(Boolean))
const shellExited = projectEvent({ type: "shell.exited", properties: {} }, NOW)
const providerUpdated = projectEvent({ type: "provider.updated", properties: {} }, NOW)
check("shell.exited and provider.updated write no line",
  shellExited.record === null && providerUpdated.record === null)

resetProjection()
const stepStart = projectEvent({ type: "session.step.started", properties: { sessionID: "ses_move_1" } }, NOW)
check("session.step.started writes nothing but signals movement",
  stepStart.record === null && stepStart.move === true)
const moveTypes = [
  "session.step.first-token", "session.step.streamed",
  "session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended",
  "session.text.started", "session.text.delta", "session.text.ended",
  "session.tool.input.started", "session.tool.input.ended",
  "session.tool.called", "session.tool.progress", "session.tool.success",
  "session.execution.started",
]
const moveOk = moveTypes.every((t) => {
  const r7 = projectEvent({ type: t, properties: { sessionID: "ses_move_1" } }, NOW)
  return r7.record === null && r7.move === true
})
check(`all ${moveTypes.length} movement types write nothing and signal life`, moveOk)

// A type that is neither ignored nor movement must still be visible, once.
resetProjection()
const brandNew = projectEvent({ type: "something.new", properties: { sessionID: "ses_future_1" } }, NOW)
check("a genuinely new type still produces event.unknown",
  !!brandNew.record && brandNew.record.type === "event.unknown" && brandNew.record.eventType === "something.new")
const brandNewAgain = projectEvent({ type: "something.new", properties: { sessionID: "ses_future_1" } }, NOW)
check("the new type is reported once, not per event", brandNewAgain.record === null)

// A 429 carried on an otherwise-ignored type is still the fact worth keeping.
resetProjection()
const ignoredWith429 = projectEvent({
  type: "provider.updated",
  properties: { sessionID: "ses_rl_1", error: { type: "provider.rate-limit", status: 429 } },
}, NOW)
check("a rate-limit error is never swallowed by the ignore list",
  !!ignoredWith429.record && ignoredWith429.record.type === "provider.error")

// ------------------------------------------------------- 8. busy seconds
//
// busySeconds is measured, never invented.

resetProjection()
projectEvent({ type: "session.created", properties: { info: { id: "ses_busy_1", parentID: "ses_root", agent: "build", model: MODEL_A } } }, NOW)
const busyFin = projectEvent({ type: "session.idle", properties: { sessionID: "ses_busy_1", outcome: "succeeded" } }, NOW + 300 * 1000, { metaFor: () => ({ agent: "build", lane: laneOf("build", MODEL_A) }) })
check("start at T, idle at T+300s gives busySeconds 300", busyFin.record && busyFin.record.busySeconds === 300)

resetProjection()
const cachedFin = projectEvent({ type: "session.idle", properties: { sessionID: "ses_busy_2", outcome: "succeeded" } }, NOW, { startAtFor: (sid) => sid === "ses_busy_2" ? NOW - 120 * 1000 : null })
check("a cached session time_created supplies the start for busySeconds",
  cachedFin.record && cachedFin.record.busySeconds === 120)

resetProjection()
const noStartFin = projectEvent({ type: "session.idle", properties: { sessionID: "ses_busy_3", outcome: "succeeded" } }, NOW)
check("a finish with no start and no cached time has busySeconds null (not fabricated)",
  noStartFin.record && noStartFin.record.busySeconds === null)

// ------------------------------------------------------ 9. re-setup dedupe
//
// A terminal already on disk must not be written again after a reload: the
// plugin seeds its dedupe set from the file tail at setup.

const tmpDedupe = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-dedupe-"))
appendRecord(tmpDedupe, { at: iso(0), type: "child.finish", session: "ses_done_1", agent: "build", lane: laneOf("build", MODEL_A), outcome: "succeeded", busySeconds: 10 })
const seen = loadFinishedFromTail(tmpDedupe)
check("the tail loader finds the session whose last record is a finish", seen.has("ses_done_1") && seen.size === 1)
const dd = { started: new Set(), finished: seen }
const replayed = projectEvent({ type: "session.idle", properties: { sessionID: "ses_done_1", outcome: "succeeded" } }, NOW, { dedupe: dd })
check("re-projecting an idle for an already-finished session writes no second finish",
  replayed.record === null)
const fresh = projectEvent({ type: "session.idle", properties: { sessionID: "ses_done_2", outcome: "succeeded" } }, NOW, { dedupe: dd })
check("a different session still gets its terminal", !!fresh.record && fresh.record.type === "child.finish")

// The mirror case: a session that already has a start in the tail and no finish
// after it is still open, so a reload must not write a second start for it.
appendRecord(tmpDedupe, { at: iso(0), type: "child.start", session: "ses_open_1", agent: "build", lane: laneOf("build", MODEL_A) })
appendRecord(tmpDedupe, { at: iso(0), type: "child.start", session: "ses_open_2", agent: "build", lane: laneOf("build", MODEL_A) })
appendRecord(tmpDedupe, { at: iso(0), type: "stall", session: "ses_open_2", agent: "build", lane: laneOf("build", MODEL_A), idleSeconds: 400 })
appendRecord(tmpDedupe, { at: iso(0), type: "child.start", session: "ses_closed_1", agent: "build", lane: laneOf("build", MODEL_A) })
appendRecord(tmpDedupe, { at: iso(0), type: "child.finish", session: "ses_closed_1", agent: "build", lane: laneOf("build", MODEL_A), outcome: "succeeded" })
const openStarts = loadOpenStartsFromTail(tmpDedupe)
check("the tail loader finds open sessions (start in the tail, no finish after it)",
  openStarts.has("ses_open_1") && openStarts.has("ses_open_2") &&
  !openStarts.has("ses_closed_1") && !openStarts.has("ses_done_1"))
const replayedStart = projectEvent(
  { type: "session.created", properties: { info: { id: "ses_open_2", parentID: "ses_root", agent: "build", model: MODEL_A } } },
  NOW,
  { dedupe: { started: new Set(openStarts), finished: new Set(seen) } },
)
check("re-projecting a created event for an open session writes no second start",
  replayedStart.record === null)
fs.rmSync(tmpDedupe, { recursive: true, force: true })

// ------------------------------------------------------------- 10. share
//
// Share belongs to ONE session. Summing every ledger is what printed 1% (8/1413)
// while live-guard printed 77% (43/56) for the same session.

const tmpLive = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-live-"))
const ledger = (sid, heavy, delegated, updatedAt) =>
  fs.writeFileSync(path.join(tmpLive, sid + ".json"), JSON.stringify({ sessionID: sid, heavy, delegated, updatedAt }))
ledger("ses_root_a", 6, [{ agent: "build", childSessionID: "ses_child_a" }], "2026-12-07T22:00:00Z")
ledger("ses_child_a", 14, [], "2026-12-07T21:59:00Z")
ledger("ses_root_b", 1413, [], "2026-12-07T23:00:00Z")
const shareA = shareFor("ses_root_a", tmpLive)
check("shareFor reads one ledger: 6 root + 14 pinned child = 70%",
  shareA && shareA.sharePct === 70 && shareA.pinnedHeavy === 14 && shareA.totalHeavy === 20)
check("shareFor names the session it measured", shareA && shareA.sessionID === "ses_root_a")
const shareB = shareFor("ses_root_b", tmpLive)
check("a 1413-heavy ledger elsewhere cannot drag the requested session's share down",
  shareB && shareB.sharePct === 0 && shareB.totalHeavy === 1413)
check("shareFor of an unknown session is null, not a directory sum", shareFor("ses_nope", tmpLive) === null)
check("latestRoot picks the root ledger, not the orphan", latestRoot(tmpLive) === "ses_root_a")
const tmpLive2 = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-live2-"))
fs.writeFileSync(path.join(tmpLive2, "ses_child_only.json"), JSON.stringify({ sessionID: "ses_child_only", heavy: 9, delegated: [], updatedAt: "2026-12-07T22:00:00Z" }))
check("latestRoot finds nothing when no ledger ever delegated", latestRoot(tmpLive2) === null)
fs.rmSync(tmpLive, { recursive: true, force: true })
fs.rmSync(tmpLive2, { recursive: true, force: true })

// The directive prints the same percent live-guard would for that session.
const shareLine = directive(rDoc, { taskClass: "implementation", share: { pinned: shareA.pinnedHeavy, total: shareA.totalHeavy, sharePct: shareA.sharePct } })
check("the directive carries the computed 70% share", shareLine.includes("70%"))
const zeroLine = directive(rDoc, { taskClass: "implementation", share: { pinned: 0, total: 0, sharePct: 0 } })
check("a computed zero share prints 0%, not 'unknown'", zeroLine.includes("share 0%"))

// ------------------------------------------------------- 11. session lookup shape
//
// The projector is pure, but the plugin resolves the session once and passes it
// in: an event that carries only an id must still land on the real lane.

resetProjection()
const metaFinish = projectEvent(
  { type: "session.idle", properties: { sessionID: "ses_meta_1", outcome: "succeeded" } },
  NOW,
  { metaFor: (sid) => sid === "ses_meta_1" ? { agent: "build", lane: laneOf("build", MODEL_B), parentID: "ses_root", time_created: NOW - 60000 } : null },
)
check("a finish with only an id inherits the cached lane",
  metaFinish.record && metaFinish.record.lane === laneOf("build", MODEL_B) && metaFinish.record.agent === "build")

// A session whose created event never reached the stream still gets a start from
// the cached session record (agent, model, parentID are all there).
resetProjection()
const lateStart = projectEvent(
  { type: "session.step.started", properties: { sessionID: "ses_meta_2" } },
  NOW,
  { metaFor: (sid) => sid === "ses_meta_2" ? { agent: "build", lane: laneOf("build", MODEL_B), parentID: "ses_root", time_created: NOW - 5000 } : null },
)
check("a missed start is recovered from the cached session record",
  lateStart.record && lateStart.record.type === "child.start" && lateStart.record.parent === "ses_root" && lateStart.record.lane === laneOf("build", MODEL_B))

// eventSessionID is the hook the plugin uses to look the session up first.
check("eventSessionID finds the id on a bare idle event",
  eventSessionID({ type: "session.idle", properties: { sessionID: "ses_abc" } }) === "ses_abc")
check("eventSessionID returns null on global noise",
  eventSessionID({ type: "shell.exited", properties: {} }) === null)

// A 429 row carries only the error payload; agent, lane, provider and model must
// all come from the session record resolved through the plugin API, or the record
// names a lane it cannot attribute to a provider.
resetProjection()
const bare429 = projectEvent(
  { type: "provider.updated", properties: { sessionID: "ses_rl_2", error: { type: "provider.rate-limit", status: 429 } } },
  NOW,
  { metaFor: () => ({ agent: "build", lane: "build@freepi/deepseek-v4.1-flash", model: "freepi/deepseek-v4.1-flash", provider: "freepi" }) },
)
check("a bare 429 inherits agent, lane, provider and model from the cached session",
  !!bare429.record && bare429.record.type === "provider.error" && bare429.record.agent === "build" &&
  bare429.record.lane === "build@freepi/deepseek-v4.1-flash" && bare429.record.provider === "freepi" &&
  bare429.record.model === "deepseek-v4.1-flash")

// A model that names only half the lane (an id with no provider) must not
// overwrite the full lane the session record already knows.
resetProjection()
const partialModel = projectEvent(
  { type: "session.idle", properties: { sessionID: "ses_part_1", outcome: "succeeded", info: { model: { id: "some-model" } } } },
  NOW,
  { metaFor: () => ({ agent: "build", lane: "build@freepi/deepseek-v4.1-flash" }) },
)
check("a half-named model still lands on the cached full lane",
  !!partialModel.record && partialModel.record.lane === "build@freepi/deepseek-v4.1-flash")

// ---------------------------------------------------------------- child.start dedupe

resetProjection()
const created = { type: "session.created", properties: { info: { id: "ses_child_1", parentID: "ses_root", agent: "build", model: JSON.stringify(MODEL_A) } } }
const firstStart = projectEvent(created, NOW)
const again = projectEvent({ ...created, type: "session.updated" }, NOW)
check("child.start is emitted once per session", firstStart.record && firstStart.record.type === "child.start" && again.record === null)

// A child with no parent must never be counted as a child start.
resetProjection()
const rootEvent = projectEvent({ type: "session.created", properties: { info: { id: "ses_root", agent: "build", model: MODEL_A } } }, NOW)
check("a root session is not a child.start", !rootEvent.record || rootEvent.record.type !== "child.start")

// ------------------------------------------------- plugin-level: one writer

// Two setup() calls in one process (what a plugin reload does) must not create a
// second subscription loop, or every event is written twice.
const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-cfg-"))
process.env.OPENCODE_CONFIG_DIR = tmpCfg
const pluginUrl = pathToFileURL(path.join(CFG, "plugins/lane-health.js")).href
const plugin = (await import(pluginUrl)).default

const childEvents = [
  { type: "session.created", properties: { info: { id: "ses_p1", parentID: "ses_root", agent: "build", model: { id: "subq-savant-1.4-free", providerID: "opencode" } } } },
  { type: "session.step.started", properties: { sessionID: "ses_p1" } },
  { type: "session.tool.called", properties: { sessionID: "ses_p1" } },
  { type: "session.idle", properties: { sessionID: "ses_p1", outcome: "succeeded", info: { time_busy: 61000 } } },
  { type: "project.updated", properties: {} },
  { type: "shell.exited", properties: {} },
]
let loops = 0
let afterHook = null
let release = null
// The gate lets the test run a tool call while the child is still tracked, which
// is the only window in which execute.after can attribute it to the child.
const gate = new Promise((r) => { release = r })
const fakeCtx = {
  event: {
    subscribe: async function* () {
      loops++
      yield childEvents[0]
      yield childEvents[1]
      await gate
      for (const e of childEvents.slice(2)) yield e
      await new Promise(() => {}) // stay subscribed like the real stream
    },
  },
  tool: {
    hook: (name, fn) => { if (name === "execute.after") afterHook = fn },
    transform: async (fn) => fn({ add: () => {} }),
  },
}
await plugin.setup(fakeCtx)
await plugin.setup(fakeCtx)
await new Promise((r) => setImmediate(r))
// A completed tool call while the child is live: it must reach the finish record.
try { await afterHook({ sessionID: "ses_p1" }) } catch {}
release()
await new Promise((r) => setImmediate(r))
const captured = readEvents(path.join(tmpCfg, "state", "lane")).events
const kinds = captured.map((r) => r.type + ":" + (r.session || r.eventType))
check("a reload does not start a second subscription loop", loops === 1)
check("each meaningful event is written exactly once", captured.length === 2 && new Set(kinds).size === 2)
check("child.start carries the lane and child.finish the busy seconds",
  captured[0].type === "child.start" && captured[0].lane === "build@opencode/subq-savant-1.4-free" &&
  captured[1].type === "child.finish" && captured[1].busySeconds === 61)
check("a completed tool call is counted on the child's finish record", captured[1].tools === 1)
check("environmental events (project.updated, shell.exited) write no line",
  !captured.some((r) => r.type === "event.unknown"))
check("a movement event and a terminal for the same session do not duplicate the start",
  captured.filter((r) => r.type === "child.start").length === 1)
fs.rmSync(tmpCfg, { recursive: true, force: true })

// A reload in a fresh process: the tail of the capture file already holds a
// finish, so re-emitting the same idle must write nothing. A second module
// instance with a cleared globalThis state reproduces that exact situation.
const tmpCfg2 = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-cfg2-"))
const laneDir2 = path.join(tmpCfg2, "state", "lane")
// Captured before the stream runs, so "finish at now" is genuinely later.
const metaCreatedAt = Date.now() - 300 * 1000
appendRecord(laneDir2, { at: iso(0), type: "child.finish", session: "ses_dup", agent: "build", lane: laneOf("build", MODEL_A), outcome: "succeeded", busySeconds: 10 })
process.env.OPENCODE_CONFIG_DIR = tmpCfg2
delete globalThis[Symbol.for("kraken.lane-health.state")]
const plugin2 = (await import(pluginUrl + "?reload=1")).default
const reloadEvents = [
  { type: "session.idle", properties: { sessionID: "ses_dup", outcome: "succeeded" } },
  { type: "session.idle", properties: { sessionID: "ses_meta_p", outcome: "succeeded" } },
]
const fakeCtx2 = {
  event: {
    subscribe: async function* () {
      for (const e of reloadEvents) yield e
      await new Promise(() => {})
    },
  },
  tool: {
    hook: () => {},
    transform: async (fn) => fn({ add: () => {} }),
  },
  // The plugin resolves the session once, through the plugin API, and uses it
  // to name the lane a bare idle event cannot name itself.
  session: {
    get: async ({ sessionID }) => sessionID === "ses_meta_p"
      ? { id: sessionID, parentID: "ses_root_2", agent: "build", model: "freepi/deepseek-v4.1-flash", time_created: metaCreatedAt }
      : { id: sessionID },
  },
}
await plugin2.setup(fakeCtx2)
await new Promise((r) => setImmediate(r))
const captured2 = readEvents(laneDir2).events
check("a re-setup does not re-emit a terminal already in the file tail",
  captured2.filter((r) => r.session === "ses_dup" && r.type === "child.finish").length === 1)
const metaRec = captured2.find((r) => r.session === "ses_meta_p")
check("a bare idle event is named from the cached session record",
  !!metaRec && metaRec.type === "child.finish" && metaRec.lane === "build@freepi/deepseek-v4.1-flash" && metaRec.agent === "build")
check("the cached time_created supplies busySeconds (300s), not null",
  !!metaRec && metaRec.busySeconds === 300)
fs.rmSync(tmpCfg2, { recursive: true, force: true })

// ------------------------------------- stale globalThis state (older build)
//
// A reload meets the state object the previous module instance left behind: same
// key, but a shape from before FIX 2 (no sessionCache). Reading the missing map
// used to throw inside the event loop, which the per-event try/catch swallowed:
// session-bearing events then stopped being recorded, silently, and the probe
// tool died on S.sessionCache.size. Migration must keep capture alive.
const tmpCfg3 = fs.mkdtempSync(path.join(os.tmpdir(), "lane-health-cfg3-"))
const STATE_KEY = Symbol.for("kraken.lane-health.state")
globalThis[STATE_KEY] = {
  subscribed: false,
  tracked: new Map(),
  meta: new Map(),
  started: new Set(),
  finished: new Set(),
  typeCounts: new Map(),
  probe: [],
  lastRotated: false,
}
const liveDir3 = path.join(tmpCfg3, "state", "live")
fs.mkdirSync(liveDir3, { recursive: true })
fs.writeFileSync(path.join(liveDir3, "ses_stale_root.json"), JSON.stringify({
  sessionID: "ses_stale_root", heavy: 6,
  delegated: [{ agent: "build", childSessionID: "ses_stale_child" }],
  updatedAt: "2026-12-07T22:00:00Z",
}))
fs.writeFileSync(path.join(liveDir3, "ses_stale_child.json"), JSON.stringify({
  sessionID: "ses_stale_child", heavy: 14, delegated: [], updatedAt: "2026-12-07T21:59:00Z",
}))
process.env.OPENCODE_CONFIG_DIR = tmpCfg3
const plugin3 = (await import(pluginUrl + "?stale=1")).default
const tools3 = new Map()
const fakeCtx3 = {
  event: {
    subscribe: async function* () {
      yield { type: "session.created", properties: { info: { id: "ses_stale_1", parentID: "ses_root_3", agent: "build", model: { id: "subq-savant-1.4-free", providerID: "opencode" } } } }
      yield { type: "session.idle", properties: { sessionID: "ses_stale_1", outcome: "succeeded" } }
      await new Promise(() => {})
    },
  },
  tool: {
    hook: () => {},
    transform: async (fn) => fn({ add: (def) => tools3.set(def.name, def) }),
  },
  session: {
    get: async ({ sessionID }) => ({
      id: sessionID, parentID: "ses_root_3", agent: "build",
      model: "opencode/subq-savant-1.4-free", time_created: Date.now() - 60000,
    }),
  },
}
await plugin3.setup(fakeCtx3)
await new Promise((r) => setImmediate(r))
const captured3 = readEvents(path.join(tmpCfg3, "state", "lane")).events
check("a state object from an older build is migrated, so capture keeps running",
  captured3.length === 2 && captured3[0].type === "child.start" &&
  captured3[1].type === "child.finish" && captured3[1].lane === "build@opencode/subq-savant-1.4-free")

let probeErr = null
let probeBody = null
try { probeBody = JSON.parse((await tools3.get("lane_health_probe").execute({}, {})).content) } catch (e) { probeErr = e }
check("the probe tool answers after a migration instead of throwing on a missing field",
  probeErr === null && probeBody && probeBody.ok === true && probeBody.cachedSessions >= 1)

const lhBody = JSON.parse((await tools3.get("lane_health").execute({ taskClass: "implementation" }, { sessionID: "ses_stale_root" })).content)
check("lane_health reads the caller's own ledger (6 + 14 = 70%), never a directory sum",
  lhBody.share.shareSource === "caller" && lhBody.share.sessionID === "ses_stale_root" &&
  lhBody.share.sharePct === 70 && lhBody.share.pinnedHeavy === 14 && lhBody.share.totalHeavy === 20)
check("the directive carries the same percent the guard shows",
  lhBody.directive.includes("70%"))
fs.rmSync(tmpCfg3, { recursive: true, force: true })

// ---------------------------------------------------------------- 12. fleet line
//
// One line per turn for the parent: open children, silence, STALL, denied
// providers. Synthesised event arrays with a fixed NOW, never the real clock.

const fsStart = (sid, agent, lane, ageMs) => ({ at: iso(ageMs), type: "child.start", session: sid, agent, lane })
const fsFinish = (sid, agent, lane, ageMs) => ({ at: iso(ageMs), type: "child.finish", session: sid, agent, lane, outcome: "succeeded" })
const fsMove = (sid, ageMs, type = "session.step.started") => ({ at: iso(ageMs), type, session: sid })
const fsStall = (sid, ageMs, type = "stall") => ({ at: iso(ageMs), type, session: sid })
const FL = (evs, opts = {}) => fleetLine(evs, NOW, opts)
const LANE_X = "build@opencode/subq-savant-1.4-free"

// 1. start without finish -> open=1 with its age.
const f1 = FL([fsStart("ses_f1", "build", LANE_X, 3 * MIN)])
check("fleet: a start with no finish is open=1 with its age",
  /^FLEET: open=1 /.test(f1) && f1.includes("build@opencode 3m") && !f1.includes("STALL"))

// 2. start + finish -> open=0 (event fallback is marked source=events).
check("fleet: a start followed by a finish is closed",
  FL([fsStart("ses_f2", "build", LANE_X, MIN), fsFinish("ses_f2", "build", LANE_X, 0)]) === "FLEET: open=0 | source=events")

// 3. finish then a later start for the same id -> open again (last wins).
const f3 = FL([
  fsStart("ses_f3", "build", LANE_X, 10 * MIN),
  fsFinish("ses_f3", "build", LANE_X, 8 * MIN),
  fsStart("ses_f3", "research", "research@freepi/particle", 2 * MIN),
])
check("fleet: a later start reopens the same session id (last wins)",
  f3.startsWith("FLEET: open=1 ") && f3.includes("research@freepi 2m"))

// 4. the stall boundary is exactly STALL_MS of silence.
check("fleet: 6:00.000 of silence is STALL", FL([fsStart("ses_f4a", "build", LANE_X, STALL_MS)]).includes("STALL"))
check("fleet: 5:59.999 of silence is not STALL", !FL([fsStart("ses_f4b", "build", LANE_X, STALL_MS - 1)]).includes("STALL"))

// 5. The rule implemented: a stall record marks the child until later movement,
//    and silence >= STALL_MS marks it regardless. Movement at T-1m clears a
//    stall from T-10m (silence 1m); a stall at T-1m survives movement at T-4m
//    (silence 4m) because the stall is the newer fact.
check("fleet: movement at T-1m clears a stall from T-10m (silence 1m)",
  !FL([fsStart("ses_f5a", "build", LANE_X, 12 * MIN), fsStall("ses_f5a", 10 * MIN), fsMove("ses_f5a", MIN)]).includes("STALL"))
check("fleet: a stall at T-1m after movement at T-4m still marks STALL",
  FL([fsStart("ses_f5b", "build", LANE_X, 12 * MIN), fsMove("ses_f5b", 4 * MIN), fsStall("ses_f5b", MIN)]).includes("STALL"))

// 6. at most 3 children, sorted by silence desc, then +N more.
const f6 = FL([["a", 8], ["b", 6], ["c", 4], ["d", 2]].map(([n, m]) => fsStart(`ses_f6_${n}`, n, `${n}@opencode/x`, m * MIN)))
check("fleet: 4 open children show 3 by silence and +1 more",
  /^FLEET: open=4 /.test(f6) && (f6.match(/;/g) || []).length === 2 &&
  f6.indexOf("a@opencode") < f6.indexOf("b@opencode") && f6.includes("+1 more") && !f6.includes(" d@"))

// 7. denied segment present only when a provider is denied.
const f7 = FL([], { deny: new Set(["freepi"]), denyUntil: { freepi: NOW + HOUR } })
check("fleet: a denied provider is named with its until time", /denied=freepi until \d{2}:\d{2}Z/.test(f7))
check("fleet: no denied providers, no denied segment", !FL([]).includes("denied="))

// 8. a malformed record is skipped, never thrown.
const f8 = FL([null, 42, "x", { at: "not-a-date", type: "child.start", session: "ses_bad" }, fsStart("ses_f8", "build", LANE_X, MIN)])
check("fleet: malformed records are ignored without throwing", /^FLEET: open=1 /.test(f8))

// 9. length stress: the entries are what gets trimmed, never the count.
const longAgent = "agent-" + "a".repeat(30)
const longLane = longAgent + "@" + "p".repeat(40) + "/" + "m".repeat(40)
const many = Array.from({ length: 25 }, (_, i) => fsStart(`ses_f9_${i}`, longAgent, longLane, (i + 1) * MIN))
const f9 = FL(many, { deny: new Set(["freepi"]), denyUntil: { freepi: NOW + HOUR } })
check("fleet: 25 long-named children stay <= 240 chars and keep FLEET: open=25",
  f9.length <= 240 && f9.startsWith("FLEET: open=25") && !/[\r\n\t]/.test(f9) && /^[\x20-\x7E]*$/.test(f9))

// 10. no events at all: open=0 from the event fallback.
check("fleet: no events is open=0", FL([]) === "FLEET: open=0 | source=events" && FL(undefined) === "FLEET: open=0 | source=events")

// 11. authoritative open set (watch.json open[]): it IS the open set, and the
// event-derived set is ignored for liveness even when events disagree.
const oc = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({
  agent: "build",
  lane: LANE_X,
  silent_min: n - i,
  stall: false,
  ...extra,
}))
const f11 = FL([], { openChildren: [{ agent: "build", lane: LANE_X, silent_min: 2, stall: false }] })
check("fleet: 1 authoritative open child -> open=1, no STALE, no source=events",
  /^FLEET: open=1 /.test(f11) && f11.includes("build@opencode 2m") &&
  !f11.includes("STALE") && !f11.includes("source=events"))
check("fleet: events never reopen a finished child when openChildren is provided",
  FL([fsStart("ses_f11", "build", LANE_X, 50 * MIN)], { openChildren: [] }) === "FLEET: open=0")
check("fleet: openChildren=[] is an explicit all-clear, not a fallback",
  FL([fsStart("ses_f11b", "build", LANE_X, 50 * MIN)], { openChildren: [] }).startsWith("FLEET: open=0"))
const f12 = FL([], { openChildren: oc(60) })
check("fleet: 60 authoritative children -> 3 shown, +57 more, <=240 chars",
  f12.startsWith("FLEET: open=60 ") && f12.includes("+57 more") &&
  f12.length <= 240 && !/[\r\n\t]/.test(f12))
const f13 = FL([fsStart("ses_f13", "build", LANE_X, 31 * MIN)])
check("fleet: event fallback labels a 31m entry STALE and ends with source=events",
  f13.includes("31m STALL STALE") && f13.endsWith("source=events"))
const f13b = FL([fsStart("ses_f13b", "build", LANE_X, 20 * MIN)])
check("fleet: event fallback does not label a 20m entry STALE",
  !f13b.includes("STALE") && f13b.endsWith("source=events"))
check("fleet: denied segment survives after the source marker is added",
  FL([], { deny: new Set(["freepi"]), denyUntil: { freepi: NOW + HOUR } }).includes("denied=freepi until"))

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed")
console.log(`total: ${total} checks, ${failed} failed`)
process.exit(failed ? 1 : 0)
