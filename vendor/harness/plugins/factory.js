import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { appendLedger, rollback as rollbackLedgerEntry } from "../lib/curator-ledger.js"
import { collectCandidates } from "../lib/curator-candidates.js"

const PHASES = ["READ", "PLAN", "GOAL", "LOOP", "DONE", "STOPPED"]
const PHASE_PROMPTS = {
  READ: "FACTORY PHASE READ: Confirm real project with project_guard first. Read code/structure only. Use a read-only research subagent when you need outside docs/APIs. Write project profile via profile_write. No product code edits. No .opencode creation before REAL_PROJECT.",
  PLAN: "FACTORY PHASE PLAN: Choose skills/MCPs, assign agent roles (research/explore for investigation, build for implementation, test for independent tests, verify for evidence, criticize for review), define handoff. Write .opencode/factory/plan.md via plan_write. No product code edits.",
  GOAL: "FACTORY PHASE GOAL: Write .opencode/factory/goal.md via goal_create. Include objective, assumptions, acceptance criteria with stable IDs AC-001... each with measurable check. If request vague, make documented assumption; do not ask user.",
  LOOP: "FACTORY PHASE LOOP: You are the project manager. Do NOT write product code yourself: your write/edit/patch tools are disabled in this phase and product-file edits are denied. Investigate with research/explore when facts are missing, delegate implementation to build, independent tests to test, evidence to verify, and critique to criticize; fix only through build. Every AC PASS needs a build/test/verify subagent run after the AC was last updated, plus an existing evidence file. Continue until every AC PASS with evidence, or stop rule triggers. Use ac_set_status (PASS requires existing evidence file). Use matrix_show. If you refine/change the objective or ACs at any point, update goal.md and immediately sync native /goal (do not wait for user prompt). On user interruption first action is goal_amend. If you catch yourself about to edit, stop and call the subagent tool instead.",
  DONE: "FACTORY PHASE DONE: Report completion with evidence-backed matrix.",
  STOPPED: "FACTORY PHASE STOPPED: Report stop reason and evidence.",
}

const sessionPhase = new Map() // sessionID -> {dir, phase}
// Session -> Factory project binding, on disk, so other plugins (memory) can
// resolve a session's factory scope. The project's state.json stays the
// authority; this map only answers "which project should I look at?".
// Resolved lazily: GLOBAL_CONFIG is declared below and module init must not
// touch it before then.
function sessionScopesPath() { return path.join(GLOBAL_CONFIG, "factory/session-scopes.json") }
function saveSessionScope(sessionID, dir) {
  if (!sessionID || !dir) return
  const map = readJson(sessionScopesPath(), {}) || {}
  map[sessionID] = { dir, at: nowIso() }
  writeJson(sessionScopesPath(), map)
}
function clearSessionScope(sessionID) {
  if (!sessionID) return
  const map = readJson(sessionScopesPath(), {}) || {}
  if (map[sessionID]) { delete map[sessionID]; writeJson(sessionScopesPath(), map) }
}
// The authoritative project for a Factory session. A Factory session may be
// started from anywhere (a run from ~, a CI job, a child session); its cwd is
// NOT its project. The binding written at start is the truth, and it is on
// disk so it survives a plugin reload. Validated against the project's own
// state so a finished or deleted run cannot resurrect.
function readSessionScope(sessionID) {
  if (!sessionID) return null
  const map = readJson(sessionScopesPath(), {}) || {}
  const dir = map[sessionID]?.dir
  if (!dir) return null
  const state = loadState(dir)
  if (!state) return null
  if (["DONE", "STOPPED"].includes(String(state.phase || ""))) return null
  if (state.sessionID && state.sessionID !== sessionID) return null
  return path.resolve(dir)
}
// Synthetic prompts are plugin-injected, never user messages. The prompt hook must
// ignore them: otherwise a kick like "Factory Mode started..." gets re-wrapped in the
// giant FACTORY INTERRUPTION banner at session start.
let internalSynthetic = 0
async function say(ctx, args) {
  internalSynthetic += 1
  try { return await ctx.session.synthetic(args) } finally { internalSynthetic -= 1 }
}
const sessionDir = new Map()
const activeLoops = new Map() // sessionID -> {running:false}
// Child sessions are subagents (the `subagent` tool creates them with parentID).
// Cache the lookup because execute.before runs for every tool call.
const childSessionCache = new Map() // sessionID -> boolean
async function isChildSession(ctx, sessionID) {
  if (!sessionID) return false
  if (childSessionCache.has(sessionID)) return childSessionCache.get(sessionID)
  try {
    const info = await ctx.session.get({ sessionID })
    const isChild = !!info?.parentID
    childSessionCache.set(sessionID, isChild)
    return isChild
  } catch {
    return false
  }
}

// Resolve the directory a session actually works in. The session record is
// authoritative; the module cache is only a fallback. Never fall back to the
// server root: process.cwd() is shared by every session, and ctx.location is
// the workspace root, so using it made a yasta session read/write the goal of
// another project. Return null when the session's project cannot be resolved.
async function resolveSessionDir(ctx, sessionID) {
  if (sessionID) {
    // 1. The Factory binding wins. A session started from ~ (or a CI cwd) has
    // no relation between its cwd and the project it is building; trusting the
    // cwd silently pointed every factory lookup at the home directory.
    const bound = readSessionScope(sessionID) || sessionDir.get(sessionID) || null
    if (bound) {
      const resolved = path.resolve(bound)
      sessionDir.set(sessionID, resolved)
      return resolved
    }
    try {
      const s = await ctx.session.get({ sessionID })
      // The SDK returns the project directory at `location.directory`
      // (`directory` is only present on older shapes).
      const dir = s?.directory || s?.location?.directory
      if (dir) {
        const resolved = path.resolve(dir)
        sessionDir.set(sessionID, resolved)
        return resolved
      }
    } catch {}
    // No binding and no session record: refuse rather than guess from the
    // shared server location.
    return null
  }
  const loc = ctx.location?.directory ? path.resolve(ctx.location.directory) : null
  return loc && guardRealProject(loc).ok ? loc : null
}

// Tools may run without a sessionID; only an explicit dir or a verified
// session project is acceptable, never the shared workspace root.
async function resolveToolDir(ctx, input, context) {
  if (input && input.dir) return path.resolve(input.dir)
  return await resolveSessionDir(ctx, context?.sessionID)
}

function nowIso() { return new Date().toISOString() }
function norm(p) { return path.resolve(p || process.cwd()) }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }) }
function readJson(p, fallback=null) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }
function writeJson(p, obj) { ensureDir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n") }
function appendLog(dir, line) { const p = path.join(dir, ".opencode/factory/factory.log"); ensureDir(path.dirname(p)); fs.appendFileSync(p, `[${nowIso()}] ${line}\n`) }
function statePath(dir) { return path.join(dir, ".opencode/factory/state.json") }
function goalPath(dir) { return path.join(dir, ".opencode/factory/goal.md") }
function planPath(dir) { return path.join(dir, ".opencode/factory/plan.md") }
function profilePath(dir) { return path.join(dir, ".opencode/factory/project-profile.md") }
function matrixPath(dir) { return path.join(dir, ".opencode/factory/verification-matrix.json") }

// Capture the finished run for the curator. Best effort by design: a candidates
// failure must never block or reverse a DONE transition, but it is logged, never
// swallowed silently.
function collectCandidatesAtDone(dir, state) {
  try {
    if (!dir || !state) return { ok: false, error: "NO_DIR_OR_STATE" }
    let request = state.title || state.request || null
    try {
      if (fs.existsSync(goalPath(dir))) request = fs.readFileSync(goalPath(dir), "utf8").slice(0, 4000)
    } catch (e) {
      appendLog(dir, `curator.candidates goal-read warning: ${String(e?.message || e)}`)
    }
    const delegationsDoc = readJson(delegationPath(dir), null)
    const matrix = readJson(matrixPath(dir), null)
    const res = collectCandidates(dir, state, {
      request,
      delegations: delegationsDoc && Array.isArray(delegationsDoc.entries) ? delegationsDoc.entries : [],
      matrix,
      failures: Array.isArray(state.failures) ? state.failures : [],
    })
    if (res && res.ok === false) appendLog(dir, `curator.candidates ${res.error}${res.message ? `: ${res.message}` : ""}`)
    return res
  } catch (e) {
    try { appendLog(dir, `curator.candidates ERROR ${String(e?.message || e)}`) } catch {}
    return { ok: false, error: "CANDIDATES_FAILED", message: String(e?.message || e) }
  }
}

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const MCP_STORE = path.join(GLOBAL_CONFIG, "factory/stores/mcp-store.json")
const SKILL_STORE = path.join(GLOBAL_CONFIG, "factory/stores/skill-store.json")
const MODEL_ROUTING = path.join(GLOBAL_CONFIG, "factory/model-routing.json")

function loadStore(p, key) {
  const d = readJson(p, null)
  if (d && Array.isArray(d[key])) return d
  return { version: 1, updatedAt: nowIso(), [key]: [] }
}
function saveStore(p, obj) { obj.updatedAt = nowIso(); writeJson(p, obj); return obj }
function upsertById(list, item) {
  const i = list.findIndex(x => x.id === item.id)
  if (i >= 0) list[i] = { ...list[i], ...item }
  else list.push(item)
  return list
}

// --- explicit skill-store reconciliation ---------------------------------------
// The reconciler plugin may *report* drift; only an explicit action may change the
// store, so the drift audit trail is never lost to a silent repair. Never deletes:
// unloadable entries are disabled with a reason, project-scoped entries keep their
// scope, and newly discovered global skills are registered.
const BUILTIN_SKILL_IDS = new Set(["opencode", "report"])
const GLOBAL_SKILLS_ROOT = path.join(GLOBAL_CONFIG, "skills")
// The ledger module reads CURATOR_DIR per call; this mirror must agree with it
// so the ledger path reported here is the file that was actually appended to.
function curatorDir() {
  const override = process.env.CURATOR_DIR
  return override && String(override).trim()
    ? path.resolve(String(override))
    : path.join(GLOBAL_CONFIG, "curator")
}

function sha256Text(text) { return crypto.createHash("sha256").update(text).digest("hex") }

function isUnder(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function skillFilesIn(root, depth = 0, out = new Map()) {
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue
    const full = path.join(root, e.name)
    const skillMd = path.join(full, "SKILL.md")
    try {
      if (fs.statSync(skillMd).isFile()) { out.set(e.name, skillMd); continue }
    } catch {}
    if (depth < 6) skillFilesIn(full, depth + 1, out)
  }
  return out
}

function frontmatterField(file, field) {
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!m) return null
    const line = m[1].split(/\r?\n/).find((l) => l.trim().toLowerCase().startsWith(field.toLowerCase() + ":"))
    if (!line) return null
    return line.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/g, "") || null
  } catch { return null }
}

function projectScopeFor(skillFile) {
  let dir = path.dirname(skillFile)
  while (dir && dir !== path.dirname(dir)) {
    if (path.basename(dir) === ".opencode") {
      const project = path.dirname(dir)
      const rel = path.relative(os.homedir(), project).split(path.sep).join("/").toLowerCase()
      return rel ? `project:${rel}` : "project:."
    }
    dir = path.dirname(dir)
  }
  return null
}

function reconcileSkillStore({ dryRun }) {
  const store = loadStore(SKILL_STORE, "skills")
  // Snapshot the exact bytes on disk, not a re-serialization: the ledger blob is
  // the rollback source, so it must be byte-identical to the file it restores.
  let beforeText
  try { beforeText = fs.readFileSync(SKILL_STORE, "utf8") } catch { beforeText = JSON.stringify(store) }
  let beforeDoc
  try { beforeDoc = JSON.parse(beforeText) } catch { beforeDoc = store }
  const beforeSha = sha256Text(beforeText)
  const loadable = skillFilesIn(GLOBAL_SKILLS_ROOT)
  const actions = []
  const at = nowIso()

  for (const entry of store.skills) {
    if (BUILTIN_SKILL_IDS.has(entry.id) || entry.source === "builtin") continue
    const found = loadable.get(entry.id)
    if (found) {
      if (entry.path !== found) actions.push({ id: entry.id, action: "path-fixed", from: entry.path || null, to: found })
      entry.path = found
      delete entry.disabledReason
      continue
    }
    if (entry.enabled !== true) continue

    const onDisk = entry.path ? (() => { try { return fs.statSync(entry.path).isFile() } catch { return false } })() : false
    if (onDisk && !isUnder(entry.path, GLOBAL_SKILLS_ROOT)) {
      entry.scope = projectScopeFor(entry.path) || "project:unknown"
      entry.enabled = false
      entry.disabledReason = "outside-global-root"
      actions.push({ id: entry.id, action: "scope-project", scope: entry.scope, path: entry.path })
      continue
    }
    entry.enabled = false
    entry.disabledReason = entry.path ? "path-missing" : "no-path"
    actions.push({ id: entry.id, action: "disable", reason: entry.disabledReason, path: entry.path || null })
  }

  const declared = new Set(store.skills.map((s) => s.id))
  for (const [id, file] of loadable) {
    if (declared.has(id)) continue
    store.skills.push({
      id,
      name: frontmatterField(file, "name") || id,
      description: frontmatterField(file, "description") || "",
      enabled: true,
      source: "discovered",
      path: file,
      discoveredAt: at,
    })
    actions.push({ id, action: "register", path: file })
  }

  store.skills.sort((a, b) => a.id.localeCompare(b.id))
  // updatedAt is part of the file, so set it before serializing: afterText must be
  // exactly what gets written (and what the ledger stores as the after blob).
  store.updatedAt = at
  const afterText = JSON.stringify(store, null, 2) + "\n"
  const summary = {
    ok: true,
    dryRun: dryRun === true,
    store: SKILL_STORE,
    root: GLOBAL_SKILLS_ROOT,
    loadable: loadable.size,
    before: { entries: beforeDoc.skills.length, enabled: beforeDoc.skills.filter((s) => s.enabled).length, sha: beforeSha },
    after: { entries: store.skills.length, enabled: store.skills.filter((s) => s.enabled).length, sha: sha256Text(afterText) },
    actions,
  }
  if (dryRun) return summary

  const backup = `${SKILL_STORE}.bak-${Date.now()}`
  fs.copyFileSync(SKILL_STORE, backup)
  fs.writeFileSync(SKILL_STORE, afterText)
  ensureDir(curatorDir())
  // Every curator store write is snapshotted as content-addressed blobs, so the
  // change is reversible byte-for-byte through curator_rollback.
  const ledgerEntry = appendLedger({
    action: "skill_store_reconcile",
    target: SKILL_STORE,
    before: beforeText,
    after: afterText,
    extra: { backup, loadable: loadable.size, actions },
  })
  return { ...summary, backup, ledger: path.join(curatorDir(), "ledger.jsonl"), ledgerEntry }
}

function stripJsonc(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
}
function readJsonc(p, fallback=null) {
  try { return JSON.parse(stripJsonc(fs.readFileSync(p, "utf8"))) } catch { return fallback }
}
function writeJsonc(p, obj) { ensureDir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n") }

function loadModelRouting() {
  const d = readJson(MODEL_ROUTING, null)
  if (d && typeof d === "object") return { version: 1, updatedAt: d.updatedAt || nowIso(), default: d.default ?? null, routes: d.routes && typeof d.routes === "object" ? d.routes : {}, notes: d.notes || "" }
  return { version: 1, updatedAt: nowIso(), default: null, routes: {}, notes: "" }
}
function saveModelRouting(obj) { obj.updatedAt = nowIso(); writeJson(MODEL_ROUTING, obj); return obj }

function updateAgentModel(agentFile, model) {
  if (!fs.existsSync(agentFile)) return { ok:false, error:"AGENT_NOT_FOUND", path: agentFile }
  const raw = fs.readFileSync(agentFile, "utf8")
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return { ok:false, error:"NO_FRONTMATTER", path: agentFile }
  let fm = m[1]
  const body = m[2]
  if (/^model:\s*.*$/m.test(fm)) {
    if (model) fm = fm.replace(/^model:\s*.*$/m, `model: ${model}`)
    else fm = fm.replace(/^model:\s*.*\n?/m, "")
  } else if (model) {
    fm = fm + `\nmodel: ${model}`
  }
  const backup = agentFile + `.bak-${Date.now()}`
  fs.copyFileSync(agentFile, backup)
  fs.writeFileSync(agentFile, `---\n${fm}\n---\n${body}`)
  return { ok:true, path: agentFile, backup, model: model || null }
}

function loadState(dir) {
  return readJson(statePath(dir), null)
}
function saveState(dir, state) {
  state.updatedAt = nowIso()
  writeJson(statePath(dir), state)
  return state
}

function initState(dir, request, sessionID) {
  const s = {
    version: 1,
    status: "active",
    phase: "READ",
    request,
    sessionID: sessionID || null,
    dir,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    iteration: 0,
    milestone: "M1",
    maxIterationsPerMilestone: 5,
    milestones: { M1: { iterations: 0, failures: [] } },
    stopReason: null,
    executionID: crypto.randomUUID(),
  }
  saveState(dir, s)
  ensureDir(path.join(dir, ".temp", s.executionID))
  ensureDir(path.join(dir, ".opencode/specs"))
  const gi = path.join(dir, ".gitignore")
  let giText = fs.existsSync(gi) ? fs.readFileSync(gi, "utf8") : ""
  if (!giText.split(/\r?\n/).includes(".temp/")) {
    giText += (giText.endsWith("\n") || giText==="" ? "" : "\n") + ".temp/\n"
    fs.writeFileSync(gi, giText)
  }
  appendLog(dir, `START request=${JSON.stringify(request)} session=${sessionID||""}`)
  return s
}

function getActiveDir(ctxDir) { return ctxDir || process.cwd() }

// A factory state belongs to the session that started it. Tools must not mutate
// a state owned by a different session in the same project.
function ownedState(dir, sessionID) {
  const st = loadState(dir)
  if (!st) return null
  if (sessionID && st.sessionID && st.sessionID !== sessionID) return null
  return st
}

function parseGoalAcIds(md) {
  const ids = []
  const re = /\b(AC-\d{3,})\b/g
  let m
  while ((m = re.exec(md))) if (!ids.includes(m[1])) ids.push(m[1])
  return ids
}

// Set/replace the `## Objective` section of goal.md. When no goal exists yet it
// creates one with AC-001 so `/goal` can drive the factory LOOP immediately.
function applyGoalObjective(dir, objective) {
  ensureDir(path.join(dir, ".opencode/factory"))
  const text = String(objective || "").trim()
  let md = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir), "utf8") : ""
  const replaceObjective = (src) => {
    const head = /^## Objective\s*$/m.exec(src)
    if (!head) return null
    const after = src.indexOf("\n", head.index) + 1
    const rest = src.slice(after)
    const next = /^## /m.exec(rest)
    const end = next ? after + next.index : src.length
    return src.slice(0, head.index) + `## Objective\n${text}\n\n` + src.slice(end)
  }
  if (!md.trim()) {
    md = [
      "# Goal",
      "",
      "## Objective",
      text,
      "",
      "## Acceptance Criteria",
      `- AC-001: ${text} — demonstrated with executable/observable evidence.`,
      "",
      "## Assumptions",
      "- Created by /goal; refine ACs as the work becomes concrete.",
      "",
    ].join("\n")
  } else {
    const replaced = replaceObjective(md)
    md = replaced !== null ? replaced : `## Objective\n${text}\n\n${md}`
  }
  fs.writeFileSync(goalPath(dir), md)
  const ids = parseGoalAcIds(md)
  const m = ensureMatrix(dir)
  for (const id of ids) if (!m.criteria[id]) m.criteria[id] = { id, status: "PENDING", evidence: null, note: null, updatedAt: nowIso() }
  writeJson(matrixPath(dir), m)
  return { path: goalPath(dir), objective: text, acIds: ids }
}

// ---- native /goal bridge -------------------------------------------------
// OpenCode's built-in goal plugin stores per-session goal state in the kv table
// as `plugin:<hex(utf16le plugin id)>:session:<sessionID>`. Reading it tells us
// whether the autonomous /goal loop is actually running for this session.
const GOAL_PLUGIN_ID = "opencode.goal"
// The kv key hex-encodes each UTF-16 code unit big-endian ("o" -> 006f).
function utf16beHex(s) {
  let h = ""
  for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).padStart(4, "0")
  return h
}
const GOAL_KV_PREFIX = "plugin:" + utf16beHex(GOAL_PLUGIN_ID) + ":session:"

function opencodeDbPath() {
  const dataHome = process.env.XDG_DATA_HOME || path.join(process.env.HOME || process.env.USERPROFILE || "", ".local", "share")
  return process.env.OPENCODE_DB || path.join(dataHome, "opencode", "opencode.db")
}

async function readNativeGoal(sessionID) {
  if (!sessionID) return null
  try {
    const { Database } = await import("bun:sqlite")
    const dbPath = opencodeDbPath()
    if (!fs.existsSync(dbPath)) return { __error: true }
    const db = new Database(dbPath, { readonly: true })
    try {
      const row = db.query("select value from kv where key = ?").get(GOAL_KV_PREFIX + sessionID)
      if (!row) return null
      const raw = typeof row.value === "string" ? row.value : String(row.value)
      return raw ? JSON.parse(raw) : { __error: true }
    } finally { try { db.close() } catch {} }
  } catch { return { __error: true } }
}

function sameObjective(a, b) {
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim()
  const x = norm(a), y = norm(b)
  if (!x || !y) return false
  const len = Math.min(80, x.length, y.length)
  return x.slice(0, len) === y.slice(0, len)
}

// Run the native /goal command. `mode` is an objective or pause/resume/clear.
async function nativeGoalCommand(ctx, sessionID, mode) {
  if (!sessionID || !mode) return null
  try { await ctx.session.command({ sessionID, name: "goal", text: String(mode) }) } catch { return null }
  return readNativeGoal(sessionID)
}

// Keep the native /goal aligned with an objective WITHOUT resetting a healthy
// running loop. `/goal <objective>` resets rounds, so only issue it when the
// goal is missing/paused/complete or its objective no longer matches.
async function syncNativeGoal(ctx, sessionID, objective) {
  if (!sessionID || !objective) return null
  const native = await readNativeGoal(sessionID)
  if (native && native.__error) return native
  if (native && native.status === "active" && sameObjective(native.objective, objective)) return native
  return nativeGoalCommand(ctx, sessionID, objective)
}

// Adopt a native /goal that was started directly with `/goal <objective>` into
// Factory Mode, so the same session gets the factory LOOP policy and goal.md.
async function adoptNativeGoal(ctx, sessionID, dir) {
  const native = await readNativeGoal(sessionID)
  if (!native || native.__error || native.status !== "active" || !native.objective) return null
  if (!guardRealProject(dir).ok) return null
  let st = loadState(dir)
  if (st) {
    // A factory state belongs to the session that started it. Never rebind it to
    // a different session (that is how a goal leaked across projects/sessions).
    if (st.sessionID && st.sessionID !== sessionID) return null
    if (["READ","PLAN","GOAL","LOOP"].includes(st.phase)) {
      if (!st.sessionID) { st.sessionID = sessionID; saveState(dir, st) }
      return st
    }
  }
  st = initState(dir, native.objective, sessionID)
  const applied = applyGoalObjective(dir, native.objective)
  st.phase = "LOOP"
  st.status = "active"
  st.stopReason = null
  saveState(dir, st)
  if (sessionID) {
    sessionDir.set(sessionID, dir)
    sessionPhase.set(sessionID, { dir, phase: "LOOP" })
  }
  appendLog(dir, `native_goal_adopt ids=${applied.acIds.join(",")}`)
  return st
}

// Plain-language goal requests become /goal: "update your goal to ...",
// "make your goal ...", "goal: ...", "add X to your goal".
function extractGoalIntent(text) {
  const t = String(text || "").trim()
  if (!t || t.startsWith("/")) return null
  const pats = [
    /^(?:please\s+)?(?:update|set|change|amend|adjust|extend|refocus|modify|revise)\s+(?:your\s+)?(?:goal|objective|mission)\b(?:\s*(?:to|so that|:))?\s*([\s\S]+)$/i,
    /^(?:make|let)\s+(?:it|this|that)\s+(?:your\s+)?(?:goal|objective)\b(?:\s*(?:to|:))?\s*([\s\S]+)$/i,
    /^(?:make|set)\s+(?:your\s+)?(?:goal|objective)\s+(?:to\s+)?([\s\S]+)$/i,
    /^(?:your\s+)?(?:goal|objective)\s*(?:is|should be|:)\s*([\s\S]+)$/i,
    /^goal\s*[-\u2014:]\s*([\s\S]+)$/i,
    /^(?:also\s+)?add\s+([\s\S]+?)\s+(?:to|into|in)\s+(?:your\s+|the\s+)?(?:goal|objective)\b([\s\S]*)$/i,
  ]
  for (const re of pats) {
    const m = re.exec(t)
    if (!m) continue
    const objective = (m[2] ? `${m[1]}${m[2]}` : m[1]).trim()
    if (objective.length >= 3) return objective
  }
  return null
}

function ensureMatrix(dir) {
  let m = readJson(matrixPath(dir), null)
  if (!m) { m = { criteria: {} }; writeJson(matrixPath(dir), m) }
  return m
}

function markAc(dir, id, status, evidence, note) {
  const m = ensureMatrix(dir)
  m.criteria[id] = { id, status, evidence: evidence || null, note: note || null, updatedAt: nowIso() }
  writeJson(matrixPath(dir), m)
  return m.criteria[id]
}

function allAcPass(dir) {
  const goal = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : ""
  const ids = parseGoalAcIds(goal)
  if (ids.length === 0) return false
  const m = ensureMatrix(dir)
  return ids.every(id => m.criteria[id]?.status === "PASS" && m.criteria[id]?.evidence && fs.existsSync(m.criteria[id].evidence))
}

function guardRealProject(dir) {
  // minimal check aligned with project_guard
  const signals = [".git","package.json","pyproject.toml","Cargo.toml","go.mod","pom.xml","pubspec.yaml","build.gradle","build.gradle.kts","composer.json","Gemfile","requirements.txt","setup.py","CMakeLists.txt","Makefile"]
  if (!dir) return { ok:false, reason:"no-project-dir" }
  const home = path.resolve(os.homedir())
  const n = path.resolve(dir)
  const forbidden = new Set([home, path.join(home,"Desktop"), path.join(home,"Downloads"), path.parse(n).root, "/"])
  if (forbidden.has(n)) return { ok:false, reason:"forbidden" }
  const signal = signals.find(s => fs.existsSync(path.join(n,s)))
  if (!signal) return { ok:false, reason:"no-strong-signal" }
  return { ok:true, reason:signal }
}

function isProductEditPath(p, dir) {
  const n = path.resolve(p)
  const factoryRoot = path.resolve(dir, ".opencode/factory")
  // Only factory artifacts are owner-editable. Everything else, including the
  // rest of .opencode (agents/skills/mcp/plugins), is project content that the
  // LOOP owner must delegate to a subagent.
  if (n === factoryRoot || n.startsWith(factoryRoot + path.sep)) return false
  return true
}

// --- Router enforcement -------------------------------------------------
// Kraken is the project manager in LOOP: it must delegate implementation,
// tests and verification instead of doing the work itself. The ledger records
// every subagent call so ac_set_status can require real delegation, and a
// shell heuristic blocks obvious product writes from the owner session.

const IMPLEMENTATION_AGENTS = new Set(["build", "test", "verify"])

function delegationPath(dir) { return path.join(dir, ".opencode/factory/delegations.json") }
function readDelegations(dir) {
  const d = readJson(delegationPath(dir), null)
  return d && Array.isArray(d.entries) ? d : { version: 1, entries: [] }
}
function appendDelegation(dir, entry) {
  const d = readDelegations(dir)
  d.entries.push({ at: nowIso(), ...entry })
  if (d.entries.length > 500) d.entries = d.entries.slice(-500)
  ensureDir(path.dirname(delegationPath(dir)))
  writeJson(delegationPath(dir), d)
  return d
}
function delegationsSince(dir, iso) {
  const since = iso ? Date.parse(iso) : 0
  return readDelegations(dir).entries.filter(e => {
    const t = Date.parse(e.at || "")
    return Number.isFinite(t) && t >= since
  })
}
function delegationSummary(dir) {
  const entries = readDelegations(dir).entries
  const byAgent = {}
  for (const e of entries) byAgent[e.agent || "unknown"] = (byAgent[e.agent || "unknown"] || 0) + 1
  return { count: entries.length, byAgent, last: entries.length ? entries[entries.length - 1] : null }
}

// The tool hook is the fast path, but the session's own history is the durable
// truth. If the ledger is empty (plugin reloaded, hook missed, older run), a
// PASS must still be provable from the messages themselves. Never let an
// unrecorded-but-real delegation turn into a false refusal, and never let a
// missing ledger turn into a false PASS: both paths require a real subagent
// call with an implementation agent.
async function sessionDelegations(ctx, sessionID, sinceIso) {
  if (!sessionID) return []
  let messages = []
  try { messages = await ctx.session.context({ sessionID }) } catch { return [] }
  const since = sinceIso ? Date.parse(sinceIso) : 0
  const out = []
  for (const message of messages || []) {
    for (const part of message?.parts || []) {
      if (part?.type !== "tool") continue
      if (String(part.tool || "") !== "subagent") continue
      const state = part.state || {}
      const agent = String(state.input?.agent || "")
      if (!IMPLEMENTATION_AGENTS.has(agent)) continue
      if (state.status && state.status !== "completed") continue
      const at = part.time?.start || part.time?.created || message?.time?.created || 0
      if (!Number.isFinite(at) || at < since) continue
      out.push({ at: new Date(at).toISOString(), agent, status: state.status || "completed", description: String(state.input?.description || "") })
    }
  }
  return out
}

// Backfill the ledger from history so status/matrix views show the same truth
// the gate used. Deduplicated by (at, agent, description) so repeated checks
// cannot inflate the count.
function backfillDelegations(dir, entries) {
  if (!entries.length) return
  const existing = readDelegations(dir)
  const seen = new Set(existing.entries.map((e) => `${e.at}|${e.agent}|${e.description || ""}`))
  let changed = false
  for (const e of entries) {
    const key = `${e.at}|${e.agent}|${e.description || ""}`
    if (seen.has(key)) continue
    seen.add(key)
    existing.entries.push(e)
    changed = true
  }
  if (changed) {
    if (existing.entries.length > 500) existing.entries = existing.entries.slice(-500)
    ensureDir(path.dirname(delegationPath(dir)))
    writeJson(delegationPath(dir), existing)
  }
}

// Conservative detector: does this shell command write to the workspace?
// Read-only commands (git status/diff/log, ls, cat, grep, tests) stay allowed;
// editors, redirects, git mutations and package installs are denied in LOOP.
function looksLikeProductWrite(cmd) {
  const c = String(cmd || "").trim()
  if (!c) return false
  // Output redirection to a real file (not /dev/null, not fd duplication like 2>&1).
  if (/(^|[^>0-9])>{1,2}\s*[^\s&|>]/.test(c) && !/\/dev\/null/.test(c)) return true
  // Git mutations and package installs anywhere in a pipeline.
  if (/\bgit\s+(commit|add|apply|checkout|switch|reset|merge|rebase|cherry-pick|stash|clean|push|pull|fetch|clone|init|rm|mv|restore)\b/.test(c)) return true
  if (/\b(npm|pnpm|yarn|bun)\s+(i|install|add|remove|uninstall|update|upgrade)\b/.test(c)) return true
  if (/\bpip[0-9.]*\s+install\b/.test(c)) return true
  // Mutating filesystem tools, but only at the start of a shell segment so a
  // read-only command like `grep "rm" file` is not mistaken for a write.
  const mutators = new Set(["rm","mv","cp","mkdir","touch","chmod","chown","ln","install","tee","dd","truncate"])
  for (const raw of c.split(/&&|\|\||[;|\n]/)) {
    let seg = raw.trim()
    if (!seg) continue
    // strip env assignments, sudo, command, and leading subshell wrappers
    while (/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+|sudo|command|env|time)\s+/.test(seg)) seg = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+|sudo|command|env|time)\s+/, "")
    const first = (seg.split(/\s+/)[0] || "").split("/").pop()
    if (!first) continue
    if (mutators.has(first)) return true
    if (first === "sed" && /(^|\s)-[A-Za-z]*i/.test(seg)) return true
    if (first === "perl" && /(^|\s)-[A-Za-z]*i/.test(seg)) return true
  }
  return false
}

function permissionCommand(event) {
  const candidates = [
    event?.command,
    event?.input?.command,
    event?.args?.command,
    event?.metadata?.command,
  ]
  for (const c of candidates) if (typeof c === "string" && c.trim()) return c
  if (Array.isArray(event?.resources)) {
    const res = event.resources.find(r => typeof r === "string" && /\s/.test(r))
    if (res) return res
  }
  return ""
}

function classifyAmendment(text) {
  const t = String(text||"").toLowerCase()
  if (/(revert|undo|go back|instead|don't want|do not want)/.test(t)) return "decision_reversal"
  if (/(bug|broken|error|fails|crash|regression)/.test(t)) return "bug"
  if (/(ui|ux|design|layout|style|css|color|font|button)/.test(t)) return "ui_ux"
  if (/(add|also|include|need|want|feature|support)/.test(t)) return "new_requirement"
  if (/(scope|change|different|replace|pivot)/.test(t)) return "scope_change"
  return "new_requirement"
}

function extractAcRefs(text) {
  const ids = []; const re=/\b(AC-\d{3,})\b/g; let m; while((m=re.exec(String(text||"")))) if(!ids.includes(m[1])) ids.push(m[1]); return ids
}

function isGoalChangeMessage(text) {
  const t = String(text || "").trim()
  if (!t) return false
  if (/^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|status|progress|what|how|why|where|when|who|which)\b/i.test(t)) return false
  if (/\?$/.test(t) && t.length < 200) return false
  return /\b(goal|objective|requirement|must|should|build|implement|create|make|use|control|integrate|setup|set up|configure|redesign|improve|optimize|refactor|document|deploy|publish|release|bug|broken|error|fail|crash|regression|fix|add|also|include|need|want|feature|support|change|scope|instead|revert|undo|go back|replace|pivot|remove|drop|update|adjust|ui|ux|design|layout|style|css|color|font|button|AC-\d{3,})\b/i.test(t)
}

function markAffectedStale(dir, amendmentText, explicitIds=[]) {
  const goal = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : ""
  const all = parseGoalAcIds(goal)
  let affected = explicitIds.filter(id => all.includes(id))
  if (affected.length === 0) affected = all // conservative: unknown impact marks all stale
  for (const id of affected) markAc(dir, id, "STALE", null, `stale due to amendment: ${amendmentText.slice(0,120)}`)
  return affected
}

function recordFailure(state, signature) {
  const ms = state.milestones[state.milestone] || (state.milestones[state.milestone]={iterations:0,failures:[]})
  ms.failures.push({ at: nowIso(), signature })
  const last2 = ms.failures.slice(-2)
  return last2.length===2 && last2[0].signature === last2[1].signature
}

export default {
  id: "kraken-factory",
  async setup(ctx) {
    const getSessionDir = (sessionID) => sessionDir.get(sessionID) || process.cwd()
    const getStateForSession = (sessionID) => {
      const dir = getSessionDir(sessionID)
      return { dir, state: loadState(dir) }
    }

    // phase prompt injection (only for active factory sessions)
    await ctx.session.hook("context", async (event) => {
      try {
        const sid = event.sessionID
        if (!sid) return
        // Always resolve from the session record, never from the shared server cwd.
        const dir = await resolveSessionDir(ctx, sid)
        if (!dir) return
        let state = loadState(dir)
        if (!state || state.sessionID !== sid || !["READ","PLAN","GOAL","LOOP"].includes(state.phase)) {
          // A native /goal started outside Factory Mode (`/goal <objective>`)
          // should adopt the factory loop instead of running without goal.md/ACs.
          const adopted = await adoptNativeGoal(ctx, sid, dir)
          if (!adopted) return
          state = adopted
        }
        if (sid) sessionDir.set(sid, dir)
        const prompt = PHASE_PROMPTS[state.phase]
        const goal = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : "(no goal yet)"
        // If the user started/refreshed the built-in /goal directly (e.g. typed
        // `/goal <objective>`), make the factory amend goal.md to match it.
        let promptText = prompt
        try {
          const native = await readNativeGoal(sid)
          if (native && !native.__error && native.status === "active" && native.objective) {
            const fileObjective = (goal.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim()
            if (!fileObjective || !sameObjective(native.objective, fileObjective)) {
              promptText += `\n\nNATIVE /goal SYNC REQUIRED: the active built-in goal objective is "${String(native.objective).slice(0,300)}" but goal.md says "${fileObjective.slice(0,300)}". Treat this as an amendment: call goal_amend, update goal.md and its ACs, mark affected ACs STALE, keep the built-in /goal in sync, then continue the loop.`
            }
          }
        } catch {}
        const subagentPolicy = "FACTORY SUBAGENT POLICY: The `subagent` tool is available in every Factory phase. In READ/PLAN use `explore`, `research`, or `general` for read-only research. In LOOP delegate implementation to `build`, independent tests to `test`, read-only evidence to `verify`, fresh-context critique to `criticize`, and research to `research`/`explore`/`general`. The primary agent's edit/write/patch tools may be gated early, but subagents can do the work you assign. Do not claim subagents are unavailable. Give each child a short, self-contained spec. For browser work, tell the child to load the `tab-hygiene` skill and close every tab it opens (keep at most 3-5), sweeping excessive tabs before finishing. Tell every child: if an MCP server, tool, or skill fails (error, timeout, will not load, or confidently wrong output), the child must STOP and return a CAPABILITY_FAILURE block (capability, error, evidence, impact, workaround) rather than repairing, reconfiguring, or silently substituting a weaker path — you own the repair, and its report is a blocking input you must act on before continuing."
        if (Array.isArray(event.system)) {
          event.system.push({ type:"text", text: `${promptText}\n\n${subagentPolicy}\n\nCURRENT GOAL FILE (.opencode/factory/goal.md):\n${goal.slice(0,6000)}` })
        }
        // tool gating by phase
        if (["READ","PLAN","GOAL"].includes(state.phase) && event.tools && typeof event.tools === "object") {
          try { delete event.tools.write } catch {}
          try { delete event.tools.edit } catch {}
          try { delete event.tools.patch } catch {}
          // keep execute/shell? shell could edit via redirection - risky, but Decision Table allows gating by permissions/tools; we also enforce via permission hook.
        }
      } catch {}
    })

    // user interruption -> goal_amend instruction (only for active factory sessions)
    await ctx.session.hook("prompt", async (event) => {
      try {
        if (internalSynthetic > 0) return
        const text = (event.prompt?.text || "").trim()
        const sid = event.sessionID
        // Resolve from the session record only; process.cwd() is shared by every
        // session and previously bound one project's goal to another session.
        let dir = sid ? await resolveSessionDir(ctx, sid) : null

        // Plain-language goal requests ("update your goal to ...") behave exactly
        // like /goal <objective>, in chat mode too: they start/continue the loop.
        const intent = extractGoalIntent(text)
        if (intent && sid) {
          if (!dir) dir = await resolveSessionDir(ctx, sid)
          if (dir) {
            const existing = loadState(dir)
            if (existing && existing.sessionID && existing.sessionID !== sid) {
              await say(ctx, {
                sessionID: sid,
                text: `Not amending: ${dir} already has an active Factory goal owned by another session (${existing.sessionID}). Continue that session, or run /factory init here to start a fresh goal for this session.`,
              })
              return
            }
            if (existing && ["READ","PLAN","GOAL","LOOP"].includes(existing.phase)) {
              sessionDir.set(sid, dir)
              event.prompt.text = `[factory] Goal update requested. Treat this exactly like /goal "${intent}": call goal_amend first with the new objective, update goal.md and its ACs, sync the native /goal, then continue the loop. Delegate implementation/tests/verification to subagents. Original message:\n${text}`
              appendLog(dir, `goal_intent_amend ${JSON.stringify(intent.slice(0,160))}`)
              return
            }
            if (guardRealProject(dir).ok) {
              const st = initState(dir, intent, sid)
              const applied = applyGoalObjective(dir, intent)
              st.phase = "LOOP"
              st.status = "active"
              st.stopReason = null
              saveState(dir, st)
              sessionDir.set(sid, dir)
              sessionPhase.set(sid, { dir, phase: "LOOP" })
              appendLog(dir, `goal_intent_set ids=${applied.acIds.join(",")}`)
              // Activate the built-in /goal loop; fire-and-forget from this hook.
              void nativeGoalCommand(ctx, sid, intent)
              event.prompt.text = [
                `GOAL SET from a plain-language request for ${dir}: ${intent}`,
                `Acceptance criteria: ${applied.acIds.join(", ") || "(none)"}.`,
                `Factory Mode is now in LOOP and the native /goal loop is being activated. Do not stop after one step: work until every AC is PASS with evidence.`,
                `Delegate implementation to build, tests to test, read-only evidence to verify; use matrix_show and ac_set_status.`,
              ].join("\n")
              return
            }
          }
          // Not a real project: let the message through so the agent can explain.
        }

        if (!dir) { if (text.startsWith("/factory")) return; return }
        const state = loadState(dir)
        // Another session owns this project's factory goal; never amend/stop it from here.
        if (state && state.sessionID && state.sessionID !== sid) return
        // Allow explicit exit from factory mode, even if /factory stop.
        if (state && ["READ","PLAN","GOAL","LOOP","DONE","STOPPED"].includes(state.phase)) {
          if (/^\/(chat|exit|stop)\b/i.test(text) || /^\/factory\s+(stop|exit|off)\b/i.test(text) || /^(exit|stop|quit|leave)\s+factory(\s+mode)?$/i.test(text) || /^(stop|exit|quit)$/i.test(text)) {
            state.phase = "STOPPED"; state.status = "stopped"; state.stopReason = `user requested exit: ${text.slice(0,120)}`
            saveState(dir, state)
            if (sid) sessionDir.delete(sid)
            appendLog(dir, `factory_exit user=${text.slice(0,120)}`)
            // The native /goal loop must stop too, otherwise it keeps re-prompting.
            void nativeGoalCommand(ctx, sid, "pause")
            event.prompt.text = `User requested exiting Factory Mode. Acknowledge that Factory Mode is STOPPED (state saved at .opencode/factory/state.json), then respond to the user normally in Chat Mode. Do not call goal_amend.`
            return
          }
        }
        if (text.startsWith("/factory")) return
        // Any other slash command is a command, not a goal amendment.
        if (text.startsWith("/")) return
        if (!state || !["READ","PLAN","GOAL","LOOP"].includes(state.phase)) return
        // Mark session as known factory session for subsequent hooks
        if (sid) sessionDir.set(sid, dir)
        // Only treat messages that actually change the goal as amendments. Ordinary chat/questions
        // pass through untouched so Factory Mode never becomes a chat prison.
        if (!isGoalChangeMessage(text)) return
        event.prompt.text = `[factory] Goal change detected. Call goal_amend first, then continue the work (delegate implementation/tests/verification to subagents). User message:\n${text}`
      } catch {}
    })

    // Keep native /goal in sync whenever goal.md is modified by any tool (proactive, no user prompt needed).
    try { await ctx.tool.hook("execute.after", async (event) => {
      try {
        const tool = String(event?.tool || "")
        if (!["write","edit","patch"].includes(tool)) return
        const p = norm(String(event?.input?.path || event?.input?.filePath || event?.input?.file || ""))
        if (!p.endsWith(path.join(".opencode","factory","goal.md"))) return
        const dir = p.split(path.join(".opencode","factory","goal.md"))[0].replace(/[\\/]+$/, "") || process.cwd()
        const sid = event?.sessionID || event?.context?.sessionID || [...sessionDir.entries()].find(([,d]) => norm(d)===norm(dir))?.[0]
        if (!sid) return
        const g = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : ""
        const objective = (g.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim().slice(0,400)
        if (!objective) return
        await syncNativeGoal(ctx, sid, objective)
        appendLog(dir, `native_goal_sync source=${tool}`)
      } catch {}
    }) } catch {}

    // Subagents must never block on a foreground shell command: force every
    // shell call from a child session into the background. The background
    // result streams to an output file and OpenCode resumes the child with the
    // completed output, so the subagent still gets what it needs.
    try { await ctx.tool.hook("execute.before", async (event) => {
      try {
        const tool = String(event?.tool || "")
        if (!event?.input || typeof event.input !== "object") return
        const sid = event?.sessionID
        if (!sid) return
        const isChild = await isChildSession(ctx, sid)

        // Subagents must never block on a foreground shell command: force every
        // shell call from a child session into the background. The background
        // result streams to an output file and OpenCode resumes the child with
        // the completed output, so the subagent still gets what it needs.
        if (isChild) {
          if (["shell", "bash"].includes(tool)) event.input.background = true
          return
        }

        // Router enforcement: in LOOP the owner session is the project manager.
        // It must delegate product edits and mutating shell commands to a
        // subagent instead of doing the work itself.
        const dir = await resolveSessionDir(ctx, sid)
        if (!dir) return
        const state = loadState(dir)
        if (!state || state.sessionID !== sid || state.phase !== "LOOP") return

        if (["edit", "write", "patch"].includes(tool)) {
          const p = String(event.input.path || event.input.filePath || event.input.file || "")
          if (p && isProductEditPath(p, dir)) {
            throw new Error(`FACTORY_ROUTER_BLOCK: the Factory LOOP owner session must not edit product files (${p}). Delegate the change to the build subagent (subagent tool, agent: "build"), then have test/verify check it.`)
          }
          return
        }

        if (["shell", "bash"].includes(tool)) {
          const cmd = String(event.input.command || "")
          if (looksLikeProductWrite(cmd)) {
            throw new Error(`FACTORY_ROUTER_BLOCK: the Factory LOOP owner session must not run mutating shell commands. Delegate implementation to the build subagent and tests to the test subagent. Command was: ${cmd.slice(0, 160)}`)
          }
        }
      } catch (e) {
        if (String(e?.message || e).includes("FACTORY_ROUTER_BLOCK")) throw e
      }
    }) } catch {}

    // Delegation ledger: record every subagent run so status, matrix_show and
    // ac_set_status can prove that implementation/testing/verification really
    // happened in subagents rather than in the owner session.
    try { await ctx.tool.hook("execute.after", async (event) => {
      try {
        // Probe: capture the real event contract for this build. Cheap, capped,
        // factory-scoped only, and safe to leave in place while it is small.
        {
          const sid0 = event?.sessionID
          const dir0 = sid0 ? await resolveSessionDir(ctx, sid0) : null
          const st0 = dir0 ? loadState(dir0) : null
          if (dir0 && st0 && st0.sessionID === sid0) {
            const probe = path.join(dir0, ".opencode/factory/hook-probe.jsonl")
            try {
              const size = fs.existsSync(probe) ? fs.statSync(probe).size : 0
              if (size < 512 * 1024) {
                fs.appendFileSync(probe, JSON.stringify({
                  at: nowIso(),
                  tool: event?.tool ?? null,
                  name: event?.name ?? null,
                  status: event?.status ?? null,
                  keys: Object.keys(event || {}),
                  inputKeys: event?.input && typeof event.input === "object" ? Object.keys(event.input) : null,
                  resultKeys: event?.result && typeof event.result === "object" ? Object.keys(event.result) : null,
                }) + "\n")
              }
            } catch {}
          }
        }
        const toolName = String(event?.tool || event?.name || "")
        if (toolName !== "subagent") return
        if (event?.status !== "completed") return
        const sid = event?.sessionID
        if (!sid) return
        const dir = await resolveSessionDir(ctx, sid)
        if (!dir) return
        const state = loadState(dir)
        if (!state || state.sessionID !== sid) return
        const agent = String(event?.input?.agent || "")
        const description = String(event?.input?.description || "")
        const childSessionID = String(event?.result?.metadata?.sessionID || "")
        appendDelegation(dir, { agent, description, childSessionID, status: event.status })
        appendLog(dir, `delegation agent=${agent} child=${childSessionID || "?"}`)
      } catch {}
    }) } catch {}

    // permission enforcement for factory phases (only for active factory sessions)
    await ctx.permission.hook("evaluate", async (event) => {
      try {
        const sid = event.sessionID
        const dir = sid ? await resolveSessionDir(ctx, sid) : null
        if (!dir) return
        const state = loadState(dir)
        if (!state || state.sessionID !== sid || !["READ","PLAN","GOAL","LOOP"].includes(state.phase)) return
        if (["READ","PLAN","GOAL"].includes(state.phase) && (event.action === "edit" || event.action === "shell")) {
          // deny product edits/shell writes during early phases; allow reads/searches. shell is too broad to fully parse; deny by default in these phases.
          if (event.action === "edit") {
            const targets = event.resources || []
            const allFactory = targets.length>0 && targets.every(r => !isProductEditPath(r, dir))
            if (!allFactory) { event.effect = "deny"; event.message = `FACTORY_PHASE_${state.phase}_BLOCK: product code edits not allowed in ${state.phase}.` }
          }
          if (event.action === "shell" && ["READ","PLAN","GOAL"].includes(state.phase)) {
            event.effect = "deny"
            event.message = `FACTORY_PHASE_${state.phase}_BLOCK: shell commands not allowed in ${state.phase}; use factory tools/read/search.`
          }
        }
      } catch {}
    })

    // command /factory
    await ctx.command.transform((editor) => {
      editor.add({
        name: "factory",
        description: "Factory Mode: `/factory init [request]` starts on this repo, `/factory stop` exits to chat, `/factory status` audits goal/work/subagents.",
        execute: async ({ sessionID, prompt }) => {
          const text = (prompt.text || "").trim()
          const dir = await resolveSessionDir(ctx, sessionID)
          if (!dir) {
            await say(ctx, {
              sessionID,
              text: `Cannot determine this session's project directory, so Factory Mode will not act. Open the repository folder in this session and retry.`,
            })
            return
          }

          // Stop / pause: leave Factory Mode, become a normal chat agent again.
          if (/^(stop|exit|off|pause)$/i.test(text)) {
            const state = loadState(dir)
            if (state && state.sessionID && state.sessionID !== sessionID) {
              await say(ctx, {
                sessionID,
                text: `Refusing to stop: ${dir} belongs to another Factory session (${state.sessionID}). Stop it from that session, or use /factory status to inspect it.`,
              })
              return
            }
            if (state) {
              state.phase = "STOPPED"
              state.status = "stopped"
              state.stopReason = `user requested /factory ${text}`
              saveState(dir, state)
              appendLog(dir, `factory_stop command=${text}`)
            }
            sessionDir.delete(sessionID)
            clearSessionScope(sessionID)
            sessionPhase.delete(sessionID)
            // Pause the built-in /goal loop; otherwise it keeps re-prompting.
            await nativeGoalCommand(ctx, sessionID, "pause")
            await say(ctx, {
              sessionID,
              text: `Factory Mode is STOPPED for ${dir}. The native /goal is paused and this session is a normal chat agent again. Say so briefly; do not call goal_amend or factory tools.`,
            })
            return
          }

          // Status: force a real self-audit, not a JSON dump.
          if (/^status$/i.test(text)) {
            let state = loadState(dir)
            let claimedFrom = null
            // This is a factory project and the user explicitly asked for status
            // here: claim the project's factory goal for THIS session so the
            // native /goal can be (re)activated in the session that is working.
            if (state && ["READ","PLAN","GOAL","LOOP"].includes(state.phase) && state.sessionID && state.sessionID !== sessionID) {
              claimedFrom = state.sessionID
              state.sessionID = sessionID
              state.status = "active"
              saveState(dir, state)
              sessionDir.set(sessionID, dir)
              sessionPhase.set(sessionID, { dir, phase: state.phase })
              appendLog(dir, `factory_status_rebind from=${claimedFrom} to=${sessionID}`)
            }
            if (!state || state.phase === "STOPPED") {
              const adopted = await adoptNativeGoal(ctx, sessionID, dir)
              if (adopted) {
                state = adopted
              } else {
                // State lost but the project still has a factory goal document:
                // restore the factory state from goal.md and activate /goal.
                const g = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir), "utf8") : ""
                const obj = (g.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim()
                if (obj && guardRealProject(dir).ok) {
                  state = initState(dir, obj, sessionID)
                  state.phase = "LOOP"
                  state.status = "active"
                  state.stopReason = null
                  saveState(dir, state)
                  sessionDir.set(sessionID, dir)
                  sessionPhase.set(sessionID, { dir, phase: "LOOP" })
                  appendLog(dir, "factory_status_restore_from_goal")
                } else {
                  await say(ctx, {
                    sessionID,
                    text: `No active Factory Mode in ${dir}${state?.stopReason ? ` (last session stopped: ${state.stopReason})` : ""}. This session is a normal chat agent. Use /factory init to start, or /goal <objective> to set a goal (Factory Mode adopts it automatically).`,
                  })
                  return
                }
              }
            }
            const goal = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir), "utf8") : ""
            const objective = (goal.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim()
            const m = ensureMatrix(dir)
            const ids = parseGoalAcIds(goal)
            const rows = ids.map(id => {
              const c = m.criteria[id] || { status: "PENDING", evidence: null }
              return `${id}: ${c.status}${c.evidence ? ` (evidence: ${c.evidence})` : ""}`
            })
            // Status is also a goal ping: only touch the native /goal when it is
            // missing/paused/stale, so an already-running loop is not reset.
            const native = await readNativeGoal(sessionID)
            let nativeLine
            if (native && native.__error) {
              nativeLine = `Could not read the native /goal state (state db busy). Left it untouched; verify with /goal if needed.`
            } else if (!objective) {
              nativeLine = `WARNING: no objective in goal.md, so there is no real native /goal to follow. Write the goal first.`
            } else if (native && native.status === "active" && sameObjective(native.objective, objective)) {
              nativeLine = `Native /goal is ACTIVE and matches the factory objective.`
            } else {
              const after = await nativeGoalCommand(ctx, sessionID, objective)
              if (after && !after.__error && after.status === "active") {
                nativeLine = `Native /goal was not active (${native?.status || "missing"}); it is now ACTIVE with the factory objective. Continue the loop.`
              } else if (after && after.__error) {
                nativeLine = `Native /goal was (re)issued with the factory objective; its new state could not be read back. Continue the loop and verify with /goal.`
              } else {
                nativeLine = `Native /goal is NOT active and auto-activation failed. Fix it now: ask the user to run /goal <objective> before continuing.`
              }
            }
            const del = delegationSummary(dir)
            const delLine = del.count
              ? `${del.count} subagent run(s): ${Object.entries(del.byAgent).map(([a,n])=>`${a}×${n}`).join(", ")}`
              : "none recorded"
            const audit = [
              `FACTORY STATUS AUDIT for ${dir}`,
              `Phase: ${state.phase}; status: ${state.status}; iteration: ${state.iteration || 0}; milestone: ${state.milestone}; mode: ${state.mode || "autonomous"}`,
              `Goal objective: ${objective || "(missing from goal.md)"}`,
              `Acceptance criteria: ${rows.length ? rows.join("; ") : "(none defined)"}`,
              `Delegation ledger: ${delLine}`,
              `Native goal: ${nativeLine}`,
              ...(claimedFrom ? [`Ownership: claimed from session ${claimedFrom} for this session, because status was run in the factory project.`] : []),
              ``,
              `This status check is also a goal ping: if there is no active native /goal, activate it now before doing anything else.`,
              `Report back to the user with a short, honest audit. No raw JSON, no code blocks.`,
              `1. GOAL: one line on the objective. State whether a real native /goal is active and matches it; if not, fix /goal now.`,
              `2. WORK: what was actually produced (files, commits, artifacts) with paths. Say "nothing yet" if nothing exists.`,
              `3. VERIFICATION: per-AC status and evidence path. Mark anything unverified as unverified.`,
              `4. DELEGATION: compare the ledger above with what you actually did. List the subagent calls (research/explore/general/build/test/verify/criticize), what each produced, and whether coding, testing and verification really ran in subagents. If only the main agent did the work, say so plainly.`,
              `5. GAPS: what is not real, untested, or only claimed.`,
              `6. NEXT: one concrete next action.`,
              `Do not claim work that has no evidence. If Factory Mode is only ceremonial here, say so.`,
            ].join("\n")
            await say(ctx, { sessionID, text: audit })
            return
          }

          // init/start or bare request: initialize on THIS session's repo.
          const startMatch = /^(init|start)\b\s*([\s\S]*)$/i.exec(text)
          const request = startMatch
            ? (startMatch[2].trim() || "Initialize Factory Mode in this repository.")
            : text
          if (!request) {
            await say(ctx, {
              sessionID,
              text: `Usage: /factory init [request] to start, /factory status to audit, /factory stop to exit. Current dir: ${dir}`,
            })
            return
          }
          const guard = guardRealProject(dir)
          if (!guard.ok) {
            await say(ctx, {
              sessionID,
              text: `Factory Mode not started: ${dir} is not a real project (${guard.reason}). Open a repository (or run git init there) and use /factory init again.`,
            })
            return
          }
          const state = initState(dir, request, sessionID)
          sessionDir.set(sessionID, dir)
          saveSessionScope(sessionID, dir)
          sessionPhase.set(sessionID, { dir, phase: state.phase })
          appendLog(dir, `command /factory guard=${JSON.stringify(guard)} request=${JSON.stringify(request)}`)
          await say(ctx, {
            sessionID,
            text: `Factory Mode started: phase READ, project ${dir} (${guard.reason}). Request: ${request}. Next: call factory_phase({phase:"READ"}), then profile_write. Do not edit product code yet.`,
          })
        },
      })

    })

    // tools
    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options:{codemode:true}, execute })
      const jsonOut = (obj) => ({ content: JSON.stringify(obj) })

      add("factory_start", "Start Factory Mode state in a real project.", {
        type:"object", properties:{ request:{type:"string"}, dir:{type:"string"} }, required:["request"], additionalProperties:false
      }, async (input, context) => {
        const dir = input.dir ? path.resolve(input.dir) : await resolveSessionDir(ctx, context.sessionID)
        const guard = guardRealProject(dir)
        if (!guard.ok) return jsonOut({ ok:false, error:"PROJECT_GUARD_NOT_REAL", guard })
        const state = initState(dir, input.request, context.sessionID)
        sessionDir.set(context.sessionID, dir)
        saveSessionScope(context.sessionID, dir)
        return jsonOut({ ok:true, state })
      })

      add("factory_phase", "Get/set Factory Mode phase and phase prompt.", {
        type:"object", properties:{ phase:{type:"string", enum:PHASES}, dir:{type:"string"} }, additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID)
        if (!state) return jsonOut({ ok:false, error:"NO_STATE_OR_FOREIGN_OWNER" })
        if (input.phase) {
          state.phase = input.phase
          if (input.phase === "STOPPED" && !state.stopReason) state.stopReason = "stopped"
          if (input.phase === "DONE") {
            state.status = "done"
            collectCandidatesAtDone(dir, state)
          }
          saveState(dir, state)
          // Capture the finished run before the binding is cleared: DONE ends it.
          if (input.phase === "DONE") collectCandidatesAtDone(dir, state)
          // DONE/STOPPED end the factory binding: the session returns to normal chat.
          if (["DONE","STOPPED"].includes(input.phase) && context?.sessionID) {
            sessionDir.delete(context.sessionID)
            clearSessionScope(context.sessionID)
            // Never leave the native /goal loop running after the factory ends.
            try { await nativeGoalCommand(ctx, context.sessionID, "pause") } catch {}
          }
          // Entering LOOP makes the native /goal the loop driver. If it is
          // missing/paused/mismatched, activate it from goal.md.
          if (input.phase === "LOOP" && context?.sessionID) {
            try {
              const g = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : ""
              const objective = (g.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim().slice(0,400)
              if (objective) await syncNativeGoal(ctx, context.sessionID, objective)
            } catch {}
          }
        } else {
          sessionDir.set(context.sessionID, dir)
          saveSessionScope(context.sessionID, dir)
        }
        return jsonOut({ ok:true, phase: state.phase, prompt: PHASE_PROMPTS[state.phase], state })
      })

      add("profile_write", "Write .opencode/factory/project-profile.md (READ phase artifact).", {
        type:"object", properties:{ content:{type:"string"}, dir:{type:"string"} }, required:["content"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        ensureDir(path.dirname(profilePath(dir)))
        fs.writeFileSync(profilePath(dir), input.content)
        appendLog(dir, "profile_write")
        return jsonOut({ ok:true, path: profilePath(dir) })
      })

      add("plan_write", "Write .opencode/factory/plan.md (PLAN phase artifact).", {
        type:"object", properties:{ content:{type:"string"}, dir:{type:"string"} }, required:["content"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        fs.writeFileSync(planPath(dir), input.content)
        appendLog(dir, "plan_write")
        return jsonOut({ ok:true, path: planPath(dir) })
      })

      add("goal_create", "Create .opencode/factory/goal.md with AC IDs and measurable checks.", {
        type:"object", properties:{ content:{type:"string"}, dir:{type:"string"} }, required:["content"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        const ids = parseGoalAcIds(input.content)
        if (ids.length === 0) return jsonOut({ ok:false, error:"NO_AC_IDS", message:"goal must include AC IDs like AC-001" })
        fs.writeFileSync(goalPath(dir), input.content)
        const m = ensureMatrix(dir)
        for (const id of ids) if (!m.criteria[id]) m.criteria[id]={id,status:"PENDING",evidence:null,note:null,updatedAt:nowIso()}
        writeJson(matrixPath(dir), m)
        appendLog(dir, `goal_create ids=${ids.join(",")}`)
        // Spawn native OpenCode /goal only after goal is figured out.
        try {
          const objective = (input.content.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || input.request || "").trim().slice(0,400)
          if (objective && context?.sessionID) await syncNativeGoal(ctx, context.sessionID, objective)
        } catch {}
        return jsonOut({ ok:true, path: goalPath(dir), acIds: ids })
      })

      add("goal_amend", "Classify amendment, update goal, mark affected ACs STALE.", {
        type:"object", properties:{ message:{type:"string"}, classification:{type:"string"}, goalContent:{type:"string"}, affectedAcIds:{type:"array", items:{type:"string"}}, dir:{type:"string"} }, required:["message"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        const cls = input.classification || classifyAmendment(input.message)
        if (input.goalContent) fs.writeFileSync(goalPath(dir), input.goalContent)
        const affected = markAffectedStale(dir, input.message, input.affectedAcIds || extractAcRefs(input.message))
        if (["DONE","STOPPED"].includes(state.phase) || ["done","stopped"].includes(state.status)) {
          state.phase = "LOOP"
          state.status = "active"
          state.stopReason = null
        }
        saveState(dir, state)
        appendLog(dir, `goal_amend class=${cls} affected=${affected.join(",")}`)
        // Keep native /goal in sync after amendment (never resets an already-matching loop).
        try {
          const g = input.goalContent || (fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : "")
          const objective = (g.match(/^## Objective\n([\s\S]*?)(\n##|$)/m)?.[1] || "").trim().slice(0,400)
          if (objective && context?.sessionID) await syncNativeGoal(ctx, context.sessionID, objective)
        } catch {}
        return jsonOut({ ok:true, classification: cls, affectedAcIds: affected, goalPath: goalPath(dir) })
      })

      add("ac_set_status", "Set AC status. PASS requires existing evidence file path.", {
        type:"object", properties:{ id:{type:"string"}, status:{type:"string", enum:["PASS","FAIL","BLOCKED","STALE","PENDING"]}, evidence:{type:"string"}, note:{type:"string"}, dir:{type:"string"} }, required:["id","status"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        const prev = ensureMatrix(dir).criteria[input.id] || null
        if (input.status === "PASS") {
          if (!input.evidence) return jsonOut({ ok:false, error:"EVIDENCE_REQUIRED", message:"PASS requires evidence file path" })
          // Evidence paths are project-relative by nature ("evidence/x.json"),
          // but a Factory session may run with a cwd that is not the project
          // (e.g. `opencode run` from ~). Resolve against the project, then store
          // the absolute path so the matrix never depends on where the CLI ran.
          if (!path.isAbsolute(input.evidence)) input.evidence = path.resolve(dir, input.evidence)
          if (!fs.existsSync(input.evidence)) return jsonOut({ ok:false, error:"EVIDENCE_NOT_FOUND", message:`evidence file missing: ${input.evidence}` })
          if (state.phase === "LOOP") {
            const since = prev?.updatedAt || null
            let runs = delegationsSince(dir, since).filter(e => IMPLEMENTATION_AGENTS.has(e.agent))
            if (runs.length === 0) {
              // Ledger missed it (hook not fired / plugin reloaded). The session
              // history is authoritative: backfill, then decide from that.
              const derived = await sessionDelegations(ctx, context.sessionID, since)
              if (derived.length) {
                backfillDelegations(dir, derived)
                runs = derived
              }
            }
            if (runs.length === 0) {
              return jsonOut({
                ok:false,
                error:"DELEGATION_REQUIRED",
                message:`AC ${input.id} was last updated at ${since || "factory start"} but no build/test/verify subagent ran after that. Delegate the work (subagent tool), then set PASS.`,
                delegations: delegationSummary(dir),
              })
            }
          } else {
            // A stopped or finished run may still record final ACs from evidence
            // gathered during the run. What it may not do is skip the gate by
            // stopping first: the audit did exactly that - factory_stop, then six
            // PASSes - and the LOOP-only check above never ran. A PASS still
            // requires that a real implementation subagent ran at some point.
            let ever = readDelegations(dir).entries.filter(e => IMPLEMENTATION_AGENTS.has(e.agent))
            if (ever.length === 0) {
              const derived = await sessionDelegations(ctx, context.sessionID, null)
              if (derived.length) {
                backfillDelegations(dir, derived)
                ever = derived.filter(e => IMPLEMENTATION_AGENTS.has(e.agent))
              }
            }
            if (ever.length === 0) {
              return jsonOut({
                ok:false,
                error:"DELEGATION_REQUIRED",
                message:`AC ${input.id}: the factory is ${state.phase} and no build/test/verify subagent was ever recorded for this run. Stopping the factory does not bypass the delegation requirement - a PASS needs work that was actually delegated.`,
                delegations: delegationSummary(dir),
              })
            }
          }
        }
        const rec = markAc(dir, input.id, input.status, input.evidence, input.note)
        appendLog(dir, `ac_set_status ${input.id}=${input.status}`)
        return jsonOut({ ok:true, criterion: rec, allPass: allAcPass(dir) })
      })

      add("matrix_show", "Show verification matrix and summary.", {
        type:"object", properties:{ dir:{type:"string"} }, additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const m = ensureMatrix(dir)
        const goal = fs.existsSync(goalPath(dir)) ? fs.readFileSync(goalPath(dir),"utf8") : ""
        const ids = parseGoalAcIds(goal)
        const rows = ids.map(id => m.criteria[id] || {id,status:"PENDING",evidence:null})
        return jsonOut({ ok:true, rows, allPass: allAcPass(dir), matrixPath: matrixPath(dir), delegations: delegationSummary(dir) })
      })

      add("factory_stop", "Stop Factory Mode with reason.", {
        type:"object", properties:{ reason:{type:"string"}, dir:{type:"string"} }, required:["reason"], additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const state = ownedState(dir, context.sessionID); if (!state) return jsonOut({ok:false,error:"NO_STATE_OR_FOREIGN_OWNER"})
        state.status = "stopped"; state.phase = "STOPPED"; state.stopReason = input.reason
        saveState(dir, state); appendLog(dir, `STOP reason=${input.reason}`)
        if (context?.sessionID) sessionDir.delete(context.sessionID)
        return jsonOut({ ok:true, state })
      })

      add("mcp_store_list", "List MCPs in the global Factory MCP store catalog.", {
        type:"object", properties:{}, additionalProperties:false
      }, async () => {
        const store = loadStore(MCP_STORE, "mcps")
        return jsonOut({ ok:true, path:MCP_STORE, count: store.mcps.length, mcps: store.mcps })
      })

      add("mcp_store_add", "Add or update an MCP entry in the global Factory MCP store catalog.", {
        type:"object", properties:{
          id:{type:"string"}, name:{type:"string"}, description:{type:"string"},
          type:{type:"string", enum:["local","remote"]}, enabled:{type:"boolean"},
          config:{type:"object"}, source:{type:"string"}
        }, required:["id","name","type","config"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(MCP_STORE, "mcps")
        upsertById(store.mcps, {
          id: input.id, name: input.name, description: input.description || "", type: input.type,
          enabled: input.enabled === true, config: input.config, source: input.source || "manual"
        })
        saveStore(MCP_STORE, store)
        return jsonOut({ ok:true, path:MCP_STORE, id: input.id, count: store.mcps.length })
      })

      add("mcp_store_remove", "Remove an MCP entry from the global Factory MCP store catalog.", {
        type:"object", properties:{ id:{type:"string"} }, required:["id"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(MCP_STORE, "mcps")
        const before = store.mcps.length
        store.mcps = store.mcps.filter(x => x.id !== input.id)
        saveStore(MCP_STORE, store)
        return jsonOut({ ok:true, path:MCP_STORE, removed: before !== store.mcps.length, count: store.mcps.length })
      })

      add("skill_store_list", "List skills in the global Factory skill store catalog.", {
        type:"object", properties:{}, additionalProperties:false
      }, async () => {
        const store = loadStore(SKILL_STORE, "skills")
        return jsonOut({ ok:true, path:SKILL_STORE, count: store.skills.length, skills: store.skills })
      })

      add("skill_store_add", "Add or update a skill entry in the global Factory skill store catalog.", {
        type:"object", properties:{
          id:{type:"string"}, name:{type:"string"}, description:{type:"string"},
          enabled:{type:"boolean"}, source:{type:"string"}, path:{type:"string"}
        }, required:["id","name"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(SKILL_STORE, "skills")
        upsertById(store.skills, {
          id: input.id, name: input.name, description: input.description || "",
          enabled: input.enabled !== false, source: input.source || "manual", path: input.path || null
        })
        saveStore(SKILL_STORE, store)
        return jsonOut({ ok:true, path:SKILL_STORE, id: input.id, count: store.skills.length })
      })

      add("skill_store_remove", "Remove a skill entry from the global Factory skill store catalog.", {
        type:"object", properties:{ id:{type:"string"} }, required:["id"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(SKILL_STORE, "skills")
        const before = store.skills.length
        store.skills = store.skills.filter(x => x.id !== input.id)
        saveStore(SKILL_STORE, store)
        return jsonOut({ ok:true, path:SKILL_STORE, removed: before !== store.skills.length, count: store.skills.length })
      })

      add("mcp_store_enable", "Enable or disable an MCP entry in the global Factory MCP store catalog.", {
        type:"object", properties:{ id:{type:"string"}, enabled:{type:"boolean"} }, required:["id","enabled"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(MCP_STORE, "mcps")
        const item = store.mcps.find(x => x.id === input.id)
        if (!item) return jsonOut({ ok:false, error:"NOT_FOUND", id: input.id })
        item.enabled = input.enabled === true
        saveStore(MCP_STORE, store)
        return jsonOut({ ok:true, id: input.id, enabled: item.enabled })
      })

      add("skill_store_enable", "Enable or disable a skill entry in the global Factory skill store catalog.", {
        type:"object", properties:{ id:{type:"string"}, enabled:{type:"boolean"} }, required:["id","enabled"], additionalProperties:false
      }, async (input) => {
        const store = loadStore(SKILL_STORE, "skills")
        const item = store.skills.find(x => x.id === input.id)
        if (!item) return jsonOut({ ok:false, error:"NOT_FOUND", id: input.id })
        item.enabled = input.enabled === true
        saveStore(SKILL_STORE, store)
        return jsonOut({ ok:true, id: input.id, enabled: item.enabled })
      })

      add("skill_store_reconcile", "Explicit repair: make the global skill store match what actually loads. Disables enabled entries whose path is gone or project-scoped, registers loadable global skills missing from the store, fixes stale paths. Never deletes. Backs up the store and appends curator/ledger.jsonl. dryRun:true reports without writing.", {
        type:"object", properties:{ dryRun:{type:"boolean"} }, additionalProperties:false
      }, async (input) => {
        try {
          return jsonOut(reconcileSkillStore({ dryRun: input.dryRun === true }))
        } catch (e) {
          return jsonOut({ ok:false, error:"RECONCILE_FAILED", message:String(e?.message || e) })
        }
      })

      add("curator_rollback", "Restore one curator ledger entry from its before-blob. Dry-run by default: reports the entry, target, current sha and wouldChange without writing. apply:true verifies sha256(before blob) === beforeSha, writes the bytes atomically, re-reads the target and reports identical; it also appends a curator_rollback ledger line. Pass exactly one selector: id, afterSha or 1-based line.", {
        type:"object", properties:{
          id:{type:"string"},
          afterSha:{type:"string"},
          line:{type:"integer", minimum:1},
          apply:{type:"boolean", default:false}
        }, additionalProperties:false
      }, async (input) => {
        return jsonOut(await rollbackLedgerEntry({ id: input.id, afterSha: input.afterSha, line: input.line }, { apply: input.apply === true }))
      })

      function resolveConfigTarget(scope, dir) {
        if (scope === "project") {
          const base = path.resolve(dir || process.cwd())
          const cands = [path.join(base,"opencode.jsonc"), path.join(base,"opencode.json"), path.join(base,".opencode","opencode.jsonc"), path.join(base,".opencode","opencode.json")]
          return cands.find(p => fs.existsSync(p)) || path.join(base,"opencode.jsonc")
        }
        const g = [path.join(GLOBAL_CONFIG,"opencode.jsonc"), path.join(GLOBAL_CONFIG,"opencode.json")]
        return g.find(p => fs.existsSync(p)) || path.join(GLOBAL_CONFIG,"opencode.jsonc")
      }

      add("mcp_adopt", "Adopt MCP entries from Factory store into native OpenCode config (mcp.servers). Backs up config before writing.", {
        type:"object", properties:{
          ids:{type:"array", items:{type:"string"}},
          allEnabled:{type:"boolean"},
          scope:{type:"string", enum:["global","project"]},
          dir:{type:"string"}
        }, additionalProperties:false
      }, async (input, context) => {
        const scope = input.scope || "global"
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        if (scope === "project") {
          const guard = guardRealProject(dir)
          if (!guard.ok) return jsonOut({ ok:false, error:"PROJECT_GUARD_NOT_REAL", guard })
        }
        const store = loadStore(MCP_STORE, "mcps")
        const ids = Array.isArray(input.ids) && input.ids.length ? input.ids : (input.allEnabled ? store.mcps.filter(m=>m.enabled).map(m=>m.id) : [])
        if (!ids.length) return jsonOut({ ok:false, error:"NO_IDS", message:"provide ids or allEnabled:true" })
        const target = resolveConfigTarget(scope, dir)
        const cfg = readJsonc(target, {})
        cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {}
        cfg.mcp.servers = cfg.mcp.servers && typeof cfg.mcp.servers === "object" ? cfg.mcp.servers : {}
        const backup = fs.existsSync(target) ? target + `.bak-${Date.now()}` : null
        if (backup) fs.copyFileSync(target, backup)
        const adopted = [], missing = []
        for (const id of ids) {
          const item = store.mcps.find(m => m.id === id)
          if (!item) { missing.push(id); continue }
          cfg.mcp.servers[id] = item.config
          adopted.push(id)
        }
        writeJsonc(target, cfg)
        return jsonOut({ ok:true, scope, target, backup, adopted, missing, configKey:"mcp.servers" })
      })

      add("mcp_unadopt", "Remove MCP entries from native OpenCode config mcp.servers. Backs up config before writing.", {
        type:"object", properties:{
          ids:{type:"array", items:{type:"string"}},
          scope:{type:"string", enum:["global","project"]},
          dir:{type:"string"}
        }, required:["ids"], additionalProperties:false
      }, async (input, context) => {
        const scope = input.scope || "global"
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const target = resolveConfigTarget(scope, dir)
        const cfg = readJsonc(target, null)
        if (!cfg?.mcp?.servers) return jsonOut({ ok:false, error:"NO_MCP_SERVERS", target })
        const backup = target + `.bak-${Date.now()}`
        fs.copyFileSync(target, backup)
        const removed = []
        for (const id of input.ids) { if (cfg.mcp.servers[id]) { delete cfg.mcp.servers[id]; removed.push(id) } }
        writeJsonc(target, cfg)
        return jsonOut({ ok:true, scope, target, backup, removed })
      })

      add("skill_adopt", "Adopt a skill from Factory skill store into OpenCode skills directory (global or project). Builtins are reported as already available; path-based entries are copied.", {
        type:"object", properties:{
          id:{type:"string"},
          scope:{type:"string", enum:["global","project"]},
          dir:{type:"string"}
        }, required:["id"], additionalProperties:false
      }, async (input, context) => {
        const scope = input.scope || "global"
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        if (scope === "project") {
          const guard = guardRealProject(dir)
          if (!guard.ok) return jsonOut({ ok:false, error:"PROJECT_GUARD_NOT_REAL", guard })
        }
        const store = loadStore(SKILL_STORE, "skills")
        const item = store.skills.find(s => s.id === input.id)
        if (!item) return jsonOut({ ok:false, error:"NOT_FOUND", id: input.id })
        if (item.source === "builtin" || !item.path) {
          return jsonOut({ ok:true, id: input.id, status:"builtin-or-no-path", message:"Skill is builtin or has no local path; no copy needed." })
        }
        const src = path.resolve(item.path)
        if (!fs.existsSync(src)) return jsonOut({ ok:false, error:"SOURCE_NOT_FOUND", path: src })
        const targetBase = scope === "global" ? path.join(GLOBAL_CONFIG,"skills") : path.join(dir,".opencode","skills")
        const target = path.join(targetBase, item.id)
        ensureDir(target)
        // copy SKILL.md or directory contents
        const stat = fs.statSync(src)
        if (stat.isDirectory()) {
          fs.cpSync(src, target, { recursive: true })
        } else {
          fs.copyFileSync(src, path.join(target, path.basename(src)))
        }
        return jsonOut({ ok:true, id: input.id, scope, source: src, target, status:"copied" })
      })

      add("store_status", "Show Factory MCP/Skill store status and native adoption targets.", {
        type:"object", properties:{ dir:{type:"string"} }, additionalProperties:false
      }, async (input, context) => {
        const dir = await resolveToolDir(ctx, input, context)
        if (!dir) return jsonOut({ ok:false, error:"NO_PROJECT_DIR", message:"No project directory for this session; pass dir explicitly." })
        const mcp = loadStore(MCP_STORE, "mcps")
        const skill = loadStore(SKILL_STORE, "skills")
        const globalTarget = resolveConfigTarget("global", dir)
        const projectTarget = resolveConfigTarget("project", dir)
        const gcfg = readJsonc(globalTarget, {})
        const pcfg = readJsonc(projectTarget, {})
        return jsonOut({
          ok:true,
          mcpStore:{ path:MCP_STORE, count:mcp.mcps.length, enabled:mcp.mcps.filter(x=>x.enabled).map(x=>x.id) },
          skillStore:{ path:SKILL_STORE, count:skill.skills.length, enabled:skill.skills.filter(x=>x.enabled).map(x=>x.id) },
          native:{ globalTarget, projectTarget, globalMcpServers:Object.keys(gcfg?.mcp?.servers||{}), projectMcpServers:Object.keys(pcfg?.mcp?.servers||{}) }
        })
      })

      add("model_routing_get", "Get global Factory model routing config.", {
        type:"object", properties:{}, additionalProperties:false
      }, async () => {
        const routing = loadModelRouting()
        return jsonOut({ ok:true, path: MODEL_ROUTING, routing })
      })

      add("model_routing_set", "Set a model route for an agent/role in global Factory model routing config. Use model null/empty to clear.", {
        type:"object", properties:{
          agent:{type:"string"},
          model:{type:["string","null"]},
          setDefault:{type:"boolean"}
        }, required:["agent"], additionalProperties:false
      }, async (input) => {
        const routing = loadModelRouting()
        const model = input.model && String(input.model).trim() ? String(input.model).trim() : null
        if (input.setDefault) routing.default = model
        routing.routes[input.agent] = model
        saveModelRouting(routing)
        return jsonOut({ ok:true, path: MODEL_ROUTING, agent: input.agent, model, routing })
      })

      add("model_routing_apply", "Apply model routing to a global agent markdown file by setting/removing frontmatter model. Creates .bak backup.", {
        type:"object", properties:{
          agent:{type:"string"},
          model:{type:["string","null"]}
        }, required:["agent"], additionalProperties:false
      }, async (input) => {
        const routing = loadModelRouting()
        const model = (input.model !== undefined) ? (input.model && String(input.model).trim() ? String(input.model).trim() : null) : (routing.routes[input.agent] ?? routing.default ?? null)
        const agentFile = path.join(GLOBAL_CONFIG, "agents", `${input.agent}.md`)
        const res = updateAgentModel(agentFile, model)
        if (res.ok) {
          routing.routes[input.agent] = model
          saveModelRouting(routing)
        }
        return jsonOut({ ...res, routingPath: MODEL_ROUTING })
      })

      add("factory_risk_tier", "Classify request risk tier.", {
        type:"object", properties:{ request:{type:"string"} }, required:["request"], additionalProperties:false
      }, async (input) => {
        const t = input.request.toLowerCase()
        const risky = /(auth|login|password|payment|billing|data loss|migration|schema|database|infra|deploy|security|public api|structure)/.test(t)
        if (risky) return jsonOut({ tier:"LARGE", chain:["spec","build","test","verify","criticize"] })
        if (/(refactor|multi|feature|api|endpoint|component)/.test(t)) return jsonOut({ tier:"MEDIUM", chain:["spec","build","test","verify"] })
        return jsonOut({ tier:"SMALL", chain:["build","quick-verify"] })
      })
    })

    // loop driver on execution success (best-effort)
    ;(async () => {
      try {
        for await (const ev of ctx.event.subscribe()) {
          try {
            if (ev?.type !== "session.execution.succeeded") continue
            const sid = ev?.properties?.sessionID || ev?.sessionID || ev?.properties?.info?.sessionID || ev?.data?.sessionID || ev?.data?.session?.id || ev?.data?.info?.sessionID
            if (!sid) continue
            const dir = await resolveSessionDir(ctx, sid)
            if (!dir) continue
            const state = loadState(dir)
            if (!state || state.sessionID !== sid || state.phase !== "LOOP" || state.status !== "active") continue
            // Native /goal is the primary loop driver. The plugin only nudges the
            // session when no native goal is active (fallback), and it always
            // handles the terminal transitions so a completed factory stops.
            const native = await readNativeGoal(sid)
            const nativeActive = !!(native && !native.__error && native.status === "active")
            if (allAcPass(dir)) {
              state.phase="DONE"; state.status="done"; saveState(dir,state)
              collectCandidatesAtDone(dir, state)
              collectCandidatesAtDone(dir, state)
              if (nativeActive) await nativeGoalCommand(ctx, sid, "pause")
              await say(ctx, {sessionID:sid, text:"All ACs PASS with evidence. Call factory_phase DONE and report completion."})
              continue
            }
            const ms = state.milestones[state.milestone] || (state.milestones[state.milestone]={iterations:0,failures:[]})
            if (ms.iterations >= (state.maxIterationsPerMilestone||5)) {
              state.status="stopped"; state.phase="STOPPED"; state.stopReason=`iteration limit reached for ${state.milestone}`; saveState(dir,state)
              if (nativeActive) await nativeGoalCommand(ctx, sid, "pause")
              await say(ctx, {sessionID:sid, text:`STOPPED: iteration limit reached for ${state.milestone}. Call factory_stop/factory_phase and report reason.`}); continue
            }
            ms.iterations += 1; state.iteration = (state.iteration||0)+1; saveState(dir,state)
            if (!nativeActive) {
              await say(ctx, {sessionID:sid, text:`Factory LOOP iteration ${ms.iterations}/${state.maxIterationsPerMilestone} for ${state.milestone}. Continue: check matrix_show, address FAIL/STALE/BLOCKED ACs, run tests/verify, update ac_set_status with evidence.`})
            }
          } catch {}
        }
      } catch {}
    })()
  },
}
