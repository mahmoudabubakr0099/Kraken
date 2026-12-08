// Capability ledger: compares what the skill store *claims* with what can
// actually load, and reports drift once per change.
//
// Deterministic and model-free: it only reads directory names and one JSON
// file. It never repairs anything — repair is an explicit decision, because a
// silent fix would erase the evidence of what the harness believed.
//
// Runs on the per-request `context` hook, which opencode fires for every turn
// in every session. Everything is wrapped so this plugin can never break a
// session.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const SKILL_STORE = path.join(GLOBAL_CONFIG, "factory", "stores", "skill-store.json")
const STATE_DIR = path.join(GLOBAL_CONFIG, "state")
const LEDGER = path.join(STATE_DIR, "effective-capabilities.json")
const HASH_FILE = path.join(STATE_DIR, "capabilities.hash")
const CURATOR_DIR = path.join(GLOBAL_CONFIG, "curator")
const FAILURES = path.join(CURATOR_DIR, "failures.jsonl")
const PENDING_DIR = path.join(CURATOR_DIR, "pending")

// MCP reconciliation inputs: what the config loads, what the store believes is
// enabled, and what tool calls actually did (the last one is optional).
const OPENCODE_CONFIG = path.join(GLOBAL_CONFIG, "opencode.jsonc")
const MCP_STORE = path.join(GLOBAL_CONFIG, "factory", "stores", "mcp-store.json")
const CAPABILITY_TOOLS = path.join(STATE_DIR, "live", "capability-tools.json")
const MAX_CAPABILITY_TOOLS_BYTES = 64 * 1024

// Tool failures only matter here when they mean a *capability* is broken, or
// when they happen inside a subagent (a child must escalate, never improvise).
// A missing-file `read` in the main session is ordinary work, not a defect.
const CAPABILITY_TOOL = /mcp|searxng|browse|graphify|docker|^skill$|websearch|webfetch/i

// Skills compiled into the opencode binary itself: they have no file on disk,
// so they cannot be discovered by scanning. Kept short and explicit on purpose:
// a missed builtin under-claims capability, which is the safe direction.
const BUILTIN_SKILLS = ["opencode", "report"]

function isDir(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

// A skill is "loadable" when a directory containing SKILL.md exists under <root>.
// OpenCode supports grouping directories (skills/<group>/<id>/SKILL.md), and a
// directory that contains SKILL.md is one skill it does not search further.
function skillIdsIn(root) {
  const ids = []
  const walk = (dir, depth) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const full = path.join(dir, entry.name)
      if (isFile(path.join(full, "SKILL.md"))) {
        ids.push(entry.name)
      } else if (depth < 5) {
        walk(full, depth + 1)
      }
    }
  }
  walk(root, 0)
  return ids
}

function readStore() {
  try {
    const d = JSON.parse(fs.readFileSync(SKILL_STORE, "utf8"))
    return Array.isArray(d.skills) ? d.skills : []
  } catch {
    return []
  }
}

// One ledger per scope: a project session and a global session compute different
// inventories, and a single shared file let whichever ran last clobber the other.
function ledgerPaths(projectDir) {
  if (!projectDir) return { ledger: LEDGER, hash: HASH_FILE }
  const key = crypto.createHash("sha1").update(path.resolve(projectDir)).digest("hex").slice(0, 8)
  return {
    ledger: path.join(STATE_DIR, `effective-capabilities-${key}.json`),
    hash: path.join(STATE_DIR, `capabilities-${key}.hash`),
  }
}

// Roots a skill file is allowed to live in for it to count as loadable.
function allowedRoots(projectDir) {
  const roots = [path.join(GLOBAL_CONFIG, "skills")]
  if (projectDir) roots.push(path.join(projectDir, ".opencode", "skills"))
  return roots.map((r) => path.resolve(r))
}

function isUnder(target, root) {
  const rel = path.relative(root, target)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

export function computeCapabilities(projectDir) {
  const roots = allowedRoots(projectDir)
  const discovered = new Map() // id -> root it was found in
  for (const root of roots) {
    for (const id of skillIdsIn(root)) {
      if (!discovered.has(id)) discovered.set(id, root)
    }
  }
  const effective = new Set([...BUILTIN_SKILLS, ...discovered.keys()])

  const entries = readStore()
  const declared = entries.filter((e) => e && e.enabled === true)
  const declaredIds = new Set(declared.map((e) => e.id))

  const declaredButUnloadable = []
  for (const e of declared) {
    if (effective.has(e.id)) continue
    if (!e.path) {
      declaredButUnloadable.push({ id: e.id, reason: "no-path-and-not-builtin" })
      continue
    }
    const abs = path.resolve(e.path)
    if (!isFile(abs)) {
      declaredButUnloadable.push({ id: e.id, reason: "path-missing", path: e.path })
      continue
    }
    const root = roots.find((r) => isUnder(abs, r))
    declaredButUnloadable.push({
      id: e.id,
      reason: root ? "not-discovered" : "outside-scope",
      path: e.path,
    })
  }

  const loadableButUndeclared = [...effective]
    .filter((id) => !declaredIds.has(id))
    // A project owns its own skills: OpenCode discovers them, but this store governs
    // only the global root, so a project skill is not harness drift.
    .filter((id) => discovered.get(id) === roots[0])
    .sort()

  const storeEntries = readStoreMcpEntries()
  const configMcps = readConfigMcps()
  const records = readCapabilityTools()
  const reconciliation = compareMcps({ config: configMcps, store: storeEntries, records })
  const reachServers = storeEntries
    .filter((m) => m && m.id)
    .map((m) => {
      const load = reconciliation.loadable.servers.find((s) => s.id === m.id)
      const reach = reachabilityFor(records.tools, m.id)
      return {
        id: m.id,
        enabled: m.enabled === true,
        loadable: load ? load.loadable : null,
        reachable: reach.reachable,
        reachableSource: reach.reachableSource,
        lastOk: reach.lastOk,
        lastFail: reach.lastFail,
      }
    })
    .sort((a, b) => keyCompare(a.id, b.id))
  const reachSummary = {
    reachable: reachServers.filter((s) => s.reachable === true).length,
    unreachable: reachServers.filter((s) => s.reachable === false).length,
    unknown: reachServers.filter((s) => s.reachable === null).length,
  }
  const mcps = {
    enabled: reconciliation.store.enabled,
    catalogued: reconciliation.store.total,
    config: reconciliation.config,
    store: reconciliation.store,
    loadable: reconciliation.loadable,
    driftCount: reconciliation.driftCount,
    reachability: { servers: reachServers, summary: reachSummary },
  }

  return {
    computedAt: new Date().toISOString(),
    scope: projectDir || "(global-only)",
    effective: [...effective].sort(),
    drift: {
      declaredButUnloadable: declaredButUnloadable.sort((a, b) => a.id.localeCompare(b.id)),
      loadableButUndeclared,
    },
    counts: {
      declared: declared.length,
      effective: effective.size,
      declaredButUnloadable: declaredButUnloadable.length,
      loadableButUndeclared: loadableButUndeclared.length,
    },
    mcps,
  }
}

// ---------------------------------------------------------------------------
// MCP reconciliation
//
// Three sources describe MCP capability and they can disagree:
//   1. opencode.jsonc                - what the harness actually loads
//   2. factory/stores/mcp-store.json - what the catalog believes is enabled
//   3. state/live/capability-tools.json - what tool calls actually did
// Each disagreement is reported as its own category instead of collapsing into
// one opaque "MCP drift" number.
// ---------------------------------------------------------------------------

// Strip // and /* */ comments without touching string literals: a URL such as
// "https://api.graphify.com/mcp" must survive, so a naive regex is not enough.
export function stripJsoncComments(text) {
  const src = String(text ?? "")
  let out = ""
  let i = 0
  let inString = false
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inString) {
      out += ch
      if (ch === "\\") {
        if (next !== undefined) out += next
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

// Parse the MCP server map out of opencode.jsonc. Never throws: a broken config
// is returned as {error} so the caller can report it as drift.
export function readConfigMcps() {
  let text
  try {
    text = fs.readFileSync(OPENCODE_CONFIG, "utf8")
  } catch (e) {
    return { error: `READ_FAILED: ${e?.code || e?.message || e}` }
  }
  let parsed
  try {
    parsed = JSON.parse(stripJsoncComments(text))
  } catch (e) {
    return { error: `PARSE_FAILED: ${e?.message || e}` }
  }
  const servers = parsed?.mcp?.servers
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { error: "NO_MCP_SERVERS" }
  }
  return { servers }
}

function readStoreMcpEntries() {
  try {
    const d = JSON.parse(fs.readFileSync(MCP_STORE, "utf8"))
    return Array.isArray(d.mcps) ? d.mcps.filter((m) => m && typeof m === "object") : []
  } catch {
    return []
  }
}

// Live tool outcomes, produced by another component. Optional by design: the
// file does not exist until something has run, and its absence is "unknown",
// never an error. Oversized files are skipped rather than read into memory.
export function readCapabilityTools() {
  let stat
  try {
    stat = fs.statSync(CAPABILITY_TOOLS)
  } catch {
    return { available: false, tools: {}, reason: "absent" }
  }
  if (!stat.isFile()) return { available: false, tools: {}, reason: "not-a-file" }
  if (stat.size > MAX_CAPABILITY_TOOLS_BYTES) return { available: false, tools: {}, reason: "too-large" }
  try {
    const d = JSON.parse(fs.readFileSync(CAPABILITY_TOOLS, "utf8"))
    const tools = d && typeof d.tools === "object" && d.tools !== null && !Array.isArray(d.tools) ? d.tools : {}
    return { available: true, tools }
  } catch (e) {
    return { available: false, tools: {}, reason: `parse-failed: ${e?.message || e}` }
  }
}

function existingFile(p) {
  try {
    return fs.statSync(p).isFile() ? path.resolve(p) : null
  } catch {
    return null
  }
}

// Resolve argv[0] the way a shell would: a path is used as given, a bare name
// goes through PATH lookup honouring PATHEXT (node -> node.exe on Windows).
function resolveExecutable(name, cwd) {
  if (typeof name !== "string" || !name) return null
  const base = cwd || process.cwd()
  if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    return existingFile(path.isAbsolute(name) ? name : path.resolve(base, name))
  }
  const exts =
    process.platform === "win32"
      ? ["", ...String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)]
      : [""]
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const hit = existingFile(path.join(dir, name + ext))
      if (hit) return hit
    }
  }
  return null
}

// An argv entry that a shell would treat as a path rather than a flag or a
// plain word: has a separator, is absolute, or carries a file extension.
function looksLikePathArg(value) {
  if (typeof value !== "string" || !value) return false
  if (value.startsWith("-")) return false
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith("/") || value.startsWith("\\")) return true
  if (value.includes("/") || value.includes("\\")) return true
  return path.extname(value) !== ""
}

// "Loadable" is a static statement about the config entry, not a live
// connection: can this server even start? For a local server that means the
// executable resolves and every argv path exists; for a remote server it means
// the URL is a parseable http(s) URL.
function loadableForServer(id, servers) {
  if (!servers || typeof servers !== "object") {
    return { id, loadable: null, evidence: "opencode.jsonc has no mcp.servers" }
  }
  let key = null
  if (Object.prototype.hasOwnProperty.call(servers, id)) key = id
  else key = Object.keys(servers).find((k) => k.toLowerCase() === String(id).toLowerCase()) || null
  if (!key) return { id, loadable: null, evidence: "not present in opencode.jsonc" }

  const entry = servers[key] || {}
  const type = entry.type || (entry.url ? "remote" : "local")

  if (type === "remote") {
    if (typeof entry.url !== "string" || !entry.url) {
      return { id, loadable: false, evidence: `remote server ${key} has no url` }
    }
    try {
      const u = new URL(entry.url)
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { id, loadable: false, evidence: `remote url is not http(s): ${entry.url}` }
      }
      return { id, loadable: true, evidence: `remote url parses: ${entry.url}` }
    } catch {
      return { id, loadable: false, evidence: `remote url does not parse: ${entry.url}` }
    }
  }

  if (type !== "local") return { id, loadable: null, evidence: `unknown server type: ${type}` }

  const argv = Array.isArray(entry.command) ? entry.command : []
  if (!argv.length) return { id, loadable: false, evidence: `local server ${key} has no command` }
  const cwd = typeof entry.cwd === "string" && entry.cwd ? entry.cwd : process.cwd()
  const exe = resolveExecutable(argv[0], cwd)
  if (!exe) return { id, loadable: false, evidence: `executable not found: ${argv[0]}` }
  const pathArgs = argv.slice(1).filter(looksLikePathArg)
  const missing = pathArgs.filter((a) => !fs.existsSync(path.isAbsolute(a) ? a : path.resolve(cwd, a)))
  if (missing.length) {
    return { id, loadable: false, evidence: `executable ${exe}; missing argv paths: ${missing.join(", ")}` }
  }
  return { id, loadable: true, evidence: `executable ${exe}; ${pathArgs.length} argv path(s) exist` }
}

// Case-insensitive comparison helper: lowercase first, then original case, so
// "Browse" sorts before "browse" deterministically.
function keyCompare(a, b) {
  const la = String(a).toLowerCase()
  const lb = String(b).toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareMcps({ config, store, records } = {}) {
  const cfg = config && typeof config === "object" ? config : { error: "NO_CONFIG" }
  const storeList = Array.isArray(store)
    ? store.filter((m) => m && typeof m === "object")
    : Array.isArray(store?.mcps)
      ? store.mcps.filter((m) => m && typeof m === "object")
      : []

  const servers =
    cfg.servers && typeof cfg.servers === "object" && !Array.isArray(cfg.servers) ? cfg.servers : null
  const keys = servers ? Object.keys(servers) : []
  const storeIds = new Set(storeList.map((m) => m.id).filter(Boolean))
  const enabled = storeList.filter((m) => m.enabled === true).map((m) => m.id).filter(Boolean).sort()

  // Duplicates are case-insensitive: Browse and browse are the same executable.
  const groups = new Map()
  for (const key of keys) {
    const lower = key.toLowerCase()
    if (!groups.has(lower)) groups.set(lower, [])
    groups.get(lower).push(key)
  }
  const duplicates = [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ keys: [...g].sort(keyCompare) }))
    .sort((a, b) => keyCompare(a.keys[0], b.keys[0]))

  const unknown = keys.filter((k) => !storeIds.has(k)).sort()
  const caseMismatch = keys
    .filter((k) => !storeIds.has(k))
    .map((k) => {
      const storeId = [...storeIds].find((id) => String(id).toLowerCase() === k.toLowerCase())
      return storeId ? { key: k, storeId } : null
    })
    .filter(Boolean)
    .sort((a, b) => keyCompare(a.key, b.key))
  const missing = enabled.filter((id) => !keys.includes(id))

  const loadableServers = [...new Set(storeList.map((m) => m.id).filter(Boolean))]
    .sort()
    .map((id) => loadableForServer(id, servers))

  const enabledSet = new Set(enabled)
  const unloadableEnabled = loadableServers.filter((s) => s.loadable === false && enabledSet.has(s.id)).length
  const driftCount =
    (cfg.error ? 1 : 0) + duplicates.length + unknown.length + caseMismatch.length + missing.length + unloadableEnabled

  return {
    config: {
      ...(cfg.error ? { error: cfg.error } : {}),
      keys: [...keys].sort(),
      duplicates,
      unknown,
      caseMismatch,
      missing,
    },
    store: { total: storeList.length, enabled, enabledNotInConfig: missing },
    loadable: {
      basis:
        "loadable = the server can start from its opencode.jsonc entry, not that it is connected: " +
        "local -> argv[0] resolves on disk (PATH lookup with PATHEXT) and every path-like argv entry exists; " +
        "remote -> url parses as http(s). No live MCP handshake is attempted here (that would be " +
        "'reachable', taken from state/live/capability-tools.json), and no OpenCode API on ctx reports " +
        "connected MCPs to this pure function.",
      servers: loadableServers,
    },
    driftCount,
  }
}

// Bare tool names the Browse MCP exposes (namespaced names such as
// browse_navigate or Browse.navigate already match by substring).
const SERVER_TOOL_ALIASES = {
  browse: [
    "navigate", "snapshot", "click", "fill", "hover", "drag", "tabs", "screenshot",
    "wait_for", "dialog", "handoff", "press", "scroll", "select", "type",
  ],
}

function normalizeToolName(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

// Empirical reachability from recorded tool outcomes: the newest success wins
// over an older failure, the newest failure wins over an older success, and no
// records at all means "unknown" (null), never a guessed success.
export function reachabilityFor(toolRecords, serverId) {
  const tools = toolRecords && typeof toolRecords === "object" ? toolRecords : {}
  const sid = normalizeToolName(serverId)
  const aliases = new Set((SERVER_TOOL_ALIASES[String(serverId).toLowerCase()] || []).map(normalizeToolName))
  const matched = []
  for (const [name, rec] of Object.entries(tools)) {
    if (!rec || typeof rec !== "object") continue
    const n = normalizeToolName(name)
    if (!n) continue
    if ((sid && n.includes(sid)) || aliases.has(n)) matched.push(name)
  }

  const ts = (v) => {
    const t = Date.parse(v)
    return Number.isFinite(t) ? t : null
  }
  let lastOk = null
  let lastFail = null
  let lastError = null
  let okTs = null
  let failTs = null
  for (const name of matched) {
    const rec = tools[name]
    const o = ts(rec.lastOk)
    const f = ts(rec.lastFail)
    if (o !== null && (okTs === null || o > okTs)) {
      okTs = o
      lastOk = rec.lastOk
    }
    if (f !== null && (failTs === null || f > failTs)) {
      failTs = f
      lastFail = rec.lastFail
      lastError = rec.lastError ?? null
    }
  }

  let reachable = null
  if (matched.length) {
    if (okTs !== null && (failTs === null || okTs > failTs)) reachable = true
    else if (failTs !== null) reachable = false
  }
  return {
    reachable,
    reachableSource: matched.length ? "live-record" : "none",
    lastOk,
    lastFail,
    lastError,
    matchedTools: matched.sort(),
  }
}

function driftFingerprint(report) {
  const cfg = report.mcps?.config || {}
  const basis = JSON.stringify({
    effective: report.effective,
    unloadable: report.drift.declaredButUnloadable.map((x) => `${x.id}:${x.reason}`),
    undeclared: report.drift.loadableButUndeclared,
    mcps: report.mcps.enabled,
    // Config-level drift must change the fingerprint on its own: a duplicate or
    // a missing server is a different harness belief even if every skill is fine.
    mcpConfig: {
      error: cfg.error || null,
      duplicates: (cfg.duplicates || []).map((d) => d.keys.join("|")).sort(),
      unknown: [...(cfg.unknown || [])].sort(),
      missing: [...(cfg.missing || [])].sort(),
      caseMismatch: (cfg.caseMismatch || []).map((m) => `${m.key}->${m.storeId}`).sort(),
    },
    // Reachability is not drift, but the ledger is the record of it: a change in
    // what actually worked should refresh the ledger without raising a warning.
    reachability: (report.mcps?.reachability?.servers || []).map(
      (s) => `${s.id}:${s.reachable === null ? "unknown" : s.reachable ? "ok" : "fail"}`,
    ),
  })
  return crypto.createHash("sha256").update(basis).digest("hex")
}

function readFileSafe(p) {
  try { return fs.readFileSync(p, "utf8").trim() } catch { return "" }
}

function writeFileSafe(p, text) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text)
    return true
  } catch {
    return false
  }
}

function appendJsonl(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(obj) + "\n")
    return true
  } catch {
    return false
  }
}

// A tool result can fail in several shapes; treat any of them as failure and
// never rely on a single field being present.
function looksFailed(event) {
  const status = String(event?.status || "").toLowerCase()
  if (status && status !== "completed" && status !== "success") return true
  if (event?.error) return true
  const r = event?.result
  if (r && typeof r === "object") {
    if (r.isError === true || r.is_error === true) return true
    if (r.error) return true
  }
  return false
}

function eventSummary(event) {
  const r = event?.result
  const parts = []
  if (event?.error) parts.push(String(event.error?.message || event.error))
  if (r && typeof r === "object") {
    if (r.error) parts.push(String(r.error?.message || r.error))
    const text = Array.isArray(r.content) ? r.content.map((c) => c?.text).filter(Boolean).join(" ") : ""
    if (text) parts.push(text)
  }
  const s = parts.join(" ").replace(/\s+/g, " ").trim()
  return s.length > 300 ? s.slice(0, 299) + "…" : s
}

// Failures raised inside a subagent are queued for its parent, so the parent
// learns about them even if the child never wrote its CAPABILITY_FAILURE block.
function queueForParent(parentID, record) {
  if (!parentID) return false
  return appendJsonl(path.join(PENDING_DIR, `${parentID}.jsonl`), { ...record, target: "parent" })
}

// The child gets its own notice as well: it may have failed and then carried on,
// so its next turn is told to stop and report instead of continuing.
function queueForChild(sessionID, record) {
  if (!sessionID) return false
  return appendJsonl(path.join(PENDING_DIR, `${sessionID}.jsonl`), { ...record, target: "self" })
}

function drainPending(sessionID) {
  if (!sessionID) return []
  const file = path.join(PENDING_DIR, `${sessionID}.jsonl`)
  if (!isFile(file)) return []
  const text = readFileSafe(file)
  try { fs.unlinkSync(file) } catch {}
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

export default {
  id: "capability-ledger",
  async setup(ctx) {
    await ctx.session.hook("context", async (event) => {
      try {
        const sessionID = event?.sessionID

        // Surface failures a subagent raised since the last turn, even if the
        // child ignored the protocol and ended with a normal message.
        const pending = drainPending(sessionID)
        if (pending.length && Array.isArray(event?.system)) {
          const forSelf = pending.filter((p) => p.target === "self")
          const forParent = pending.filter((p) => p.target !== "self")

          if (forSelf.length) {
            const lines = forSelf.slice(0, 5).map(
              (p) => `- ${p.tool || "tool"}: ${p.summary || "failed"}`,
            )
            event.system.push({
              type: "text",
              text:
                `CAPABILITY_FAILURE (${forSelf.length}) occurred in this session.\n` +
                `${lines.join("\n")}\n` +
                `STOP: do not repair or reconfigure anything, and do not silently substitute a weaker ` +
                `path. Return a CAPABILITY_FAILURE block (capability, error, evidence, impact, ` +
                `workaround) and end your turn. The main agent owns repair.`,
            })
          }

          if (forParent.length) {
            const lines = forParent.slice(0, 5).map(
              (p) => `- ${p.tool || "tool"}${p.agent ? ` [${p.agent}]` : ""}: ${p.summary || "failed"}`,
            )
            event.system.push({
              type: "text",
              text:
                `SUBAGENT CAPABILITY FAILURE (${forParent.length}), detected mechanically: child reported no failure block.\n` +
                `${lines.join("\n")}\n` +
                `Treat each as a blocking input: repair the capability yourself, or explicitly authorize ` +
                `a substitute that meets the same standard. Do not send the child back to retry unchanged.`,
            })
          }
        }

        let projectDir = null
        if (sessionID) {
          try {
            const s = await ctx.session.get({ sessionID })
            projectDir = s?.directory || s?.location?.directory || null
          } catch {}
        }

        const resolved = projectDir ? path.resolve(projectDir) : null
        const report = computeCapabilities(resolved)
        const fingerprint = driftFingerprint(report)
        const { ledger, hash } = ledgerPaths(resolved)
        const previous = readFileSafe(hash)

        const changed = fingerprint !== previous
        // Nothing changed and the ledger is present: stay silent.
        if (!changed && isFile(ledger)) return

        writeFileSafe(ledger, JSON.stringify(report, null, 2) + "\n")
        writeFileSafe(hash, fingerprint + "\n")

        // The ledger was missing and has just been rebuilt; the drift itself did
        // not change, so do not interrupt the session about it.
        if (!changed) return

        const { declaredButUnloadable, loadableButUndeclared } = report.drift
        const cfg = report.mcps?.config || {}
        const mcpDrift = []
        if (cfg.error) mcpDrift.push(`MCP config unreadable (${cfg.error})`)
        if (cfg.duplicates?.length) {
          mcpDrift.push(
            `${cfg.duplicates.length} MCP key group(s) duplicate case-insensitively ` +
              `(${cfg.duplicates.slice(0, 3).map((d) => d.keys.join("/")).join(", ")})`,
          )
        }
        if (cfg.unknown?.length) {
          mcpDrift.push(
            `${cfg.unknown.length} MCP key(s) in config are not in the store (${cfg.unknown.slice(0, 4).join(", ")})`,
          )
        }
        if (cfg.missing?.length) {
          mcpDrift.push(
            `${cfg.missing.length} store-enabled MCP(s) missing from config (${cfg.missing.slice(0, 4).join(", ")})`,
          )
        }
        if (cfg.caseMismatch?.length) {
          mcpDrift.push(
            `${cfg.caseMismatch.length} MCP key(s) differ from the store only by case ` +
              `(${cfg.caseMismatch.slice(0, 4).map((m) => `${m.key}~${m.storeId}`).join(", ")})`,
          )
        }
        // Clean state is the normal case: record it, but do not interrupt.
        if (declaredButUnloadable.length === 0 && loadableButUndeclared.length === 0 && mcpDrift.length === 0) return

        const parts = []
        if (declaredButUnloadable.length) {
          parts.push(`${declaredButUnloadable.length} store entries marked enabled cannot load`)
        }
        if (loadableButUndeclared.length) {
          parts.push(`${loadableButUndeclared.length} loadable skills are missing from the store`)
        }
        parts.push(...mcpDrift)
        const sample = [
          ...declaredButUnloadable.slice(0, 4).map((x) => `${x.id}(${x.reason})`),
          ...loadableButUndeclared.slice(0, 4),
        ].join(", ")

        if (event && Array.isArray(event.system)) {
          event.system.push({
            type: "text",
            text:
              `CAPABILITY DRIFT: ${parts.join("; ")}.${sample ? ` Examples: ${sample}.` : ""} ` +
              `Full ledger: ${LEDGER}. Do not claim these skills or MCPs exist until the drift is ` +
              `reconciled; the store is a catalog, not proof of loadability.`,
          })
        }
      } catch {
        // Never let bookkeeping break a session.
      }
    })

    // Mechanical failure capture. A subagent is told to stop and escalate, but
    // instructions can be ignored; this hook makes the failure observable
    // regardless, and routes it to the parent that is allowed to repair.
    if (!ctx.tool?.hook) return
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        const tool = String(event?.tool || "")
        const status = String(event?.status || "")
        if (!looksFailed(event)) return

        const sessionID = event?.sessionID || event?.context?.sessionID || ""
        let info = null
        try {
          if (sessionID) info = await ctx.session.get({ sessionID })
        } catch {}
        const isChild = !!info?.parentID
        const agent = String(info?.agent || event?.input?.agent || "")
        const capability = CAPABILITY_TOOL.test(tool)

        // Ordinary main-session failures are only interesting when they concern
        // a capability; every child failure is interesting because it must
        // reach the parent.
        if (!capability && !isChild) return

        const record = {
          at: new Date().toISOString(),
          tool,
          status: status || "error",
          agent,
          sessionID,
          isChild,
          summary: eventSummary(event),
        }
        appendJsonl(FAILURES, record)

        if (isChild) {
          queueForChild(sessionID, record)
          if (info?.parentID) queueForParent(info.parentID, record)
        }
      } catch {
        // Detection must never break a tool call.
      }
    })
  },
}
