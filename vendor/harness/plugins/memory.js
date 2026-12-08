import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

// Persistent, editable memory.
//
// Two layers, resolved per session:
//   global  : ~/.config/opencode/memory          (normal chat; every session)
//   project : <project>/.opencode/factory/memory (Factory Mode; that project only)
//
// In Factory Mode writes stay at the project so a build's lessons never leak
// into every later chat; in normal chat they go global. Factory sessions still
// *read* global memory so standing conventions stay available (labelled).
//
// Two stores inside each layer, following the Hermes agent model:
//   memory : your own notes   (environment, conventions, tool quirks, lessons)
//   user   : who the user is  (name, role, preferences, style)
//
// Each store is a bounded list of entries. Budgets are characters and are
// checked against the FINAL state of an atomic batch, so one `memory` call can
// remove stale entries and add a new one even when the add alone would
// overflow. Entries are addressed by text (`old_text`) the way Hermes does it:
// a patch must match exactly one span in exactly one entry; a remove must
// match exactly one entry.
//
// The append-only event log is still the source of truth and `state.json` is a
// materialised view. Nothing is destroyed: `remove` archives with a reason and
// `memory_restore` brings it back, so a bad memory stays fixable and auditable.

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const GLOBAL_ROOT = path.join(GLOBAL_CONFIG, "memory")

// Mirrors Hermes's defaults: a small, always-injected block, not a document.
const STORES = {
  memory: { title: "MEMORY (your personal notes)", limit: 2200 },
  user: { title: "USER PROFILE (who the user is)", limit: 1375 },
}
const MAX_ENTRY_CHARS = 2000
const MAX_INJECT_CHARS = 5200

function now() { return new Date().toISOString() }
function ensureDir(p) { fs.mkdirSync(p, { recursive: true }) }
function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return fallback } }
function writeAtomic(p, text) {
  ensureDir(path.dirname(p))
  const tmp = `${p}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, p)
}
function appendEvent(root, event) {
  ensureDir(root)
  fs.appendFileSync(path.join(root, "events.jsonl"), JSON.stringify(event) + "\n")
}
function newId(text) {
  return "mem-" + crypto.createHash("sha256").update(text + "\n" + now() + "\n" + Math.random()).digest("hex").slice(0, 8)
}
function norm(text) { return String(text || "").toLowerCase().replace(/\s+/g, " ").trim() }
function tokens(text) {
  return [...new Set(norm(text).split(/[^a-z0-9_\u00c0-\u024f\u4e00-\u9fff]+/).filter((t) => t.length > 2))]
}
function storeOf(item) { return item.store === "user" ? "user" : "memory" }
function storeLimit(target) { return STORES[target]?.limit ?? STORES.memory.limit }

function loadState(root) {
  const statePath = path.join(root, "state.json")
  const s = readJson(statePath, null)
  if (s && Array.isArray(s.items)) return s
  const items = new Map()
  let text = ""
  try { text = fs.readFileSync(path.join(root, "events.jsonl"), "utf8") } catch { return { version: 2, items: [], rebuiltAt: now() } }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.action === "save" && e.after) items.set(e.id, { ...e.after })
    else if (e.action === "edit" && e.after && items.has(e.id)) items.set(e.id, { ...items.get(e.id), ...e.after })
    else if (e.action === "forget" && items.has(e.id)) items.set(e.id, { ...items.get(e.id), status: "archived", archivedAt: e.at, archiveReason: e.reason })
    else if (e.action === "restore" && items.has(e.id)) items.set(e.id, { ...items.get(e.id), status: "active", restoredAt: e.at })
  }
  return { version: 2, items: [...items.values()], rebuiltAt: now() }
}
function saveState(root, state) {
  state.updatedAt = now()
  writeAtomic(path.join(root, "state.json"), JSON.stringify(state, null, 2) + "\n")
  return state
}
function activeItems(state) { return state.items.filter((m) => m.status === "active") }
function entriesOf(state, target) { return activeItems(state).filter((m) => storeOf(m) === target) }
function charCount(items) {
  return items.reduce((n, m) => n + String(m.text || "").length, 0) + 2 * Math.max(0, items.length - 1)
}

// --- scope resolution -------------------------------------------------------
// A Factory state belongs to one session and one project. Read it instead of
// guessing from cwd: the server process is shared by every session.

const scopeCache = new Map() // sessionID -> { at, scope }

function factoryDirs() {
  return readJson(path.join(GLOBAL_CONFIG, "factory", "session-scopes.json"), {}) || {}
}

function liveFactoryDir(dir, acceptableIds) {
  if (!dir) return null
  const st = readJson(path.join(dir, ".opencode/factory/state.json"), null)
  if (!st) return null
  // Ownership decides the scope, not phase. A run that has just stopped or
  // finished still owes a close-out - the report, the durable project facts,
  // the standards gaps - and those belong to the project, never to the global
  // store. Treating DONE/STOPPED as "no project" silently redirected a
  // finished Factory run's lessons into global memory, where the budget then
  // rejected them. This session is still bound to this project.
  if (st.sessionID && !acceptableIds.includes(st.sessionID)) return null
  return dir
}

async function scopeFor(ctx, sessionID) {
  const cached = scopeCache.get(sessionID)
  if (cached && Date.now() - cached.at < 5000) return cached.scope
  let scope = { kind: "global", root: GLOBAL_ROOT, dir: null }
  if (sessionID) {
    try {
      const dirs = factoryDirs()
      const chain = [sessionID]
      let current = sessionID
      let dir = dirs[sessionID]?.dir || null
      // A subagent inherits its parent's factory project.
      for (let depth = 0; !dir && depth < 3; depth++) {
        const s = await ctx.session.get({ sessionID: current })
        if (!s?.parentID) break
        current = s.parentID
        chain.push(current)
        dir = dirs[current]?.dir || null
      }
      if (!dir) {
        const s = await ctx.session.get({ sessionID })
        dir = s?.directory || s?.location?.directory || null
      }
      const live = liveFactoryDir(dir, chain)
      if (live) {
        scope = { kind: "project", root: path.join(live, ".opencode/factory/memory"), dir: live, project: path.basename(live) }
      }
    } catch {}
  }
  if (sessionID) scopeCache.set(sessionID, { at: Date.now(), scope })
  return scope
}

function layersFor(scope) {
  if (scope.kind !== "project") return [{ scope, label: null }]
  return [
    { scope, label: null },
    { scope: { kind: "global", root: GLOBAL_ROOT, dir: null }, label: "GLOBAL" },
  ]
}

function findInScope(scope, id) {
  const st = loadState(scope.root)
  const item = st.items.find((m) => m.id === id)
  return item ? { state: st, item } : null
}

function score(item, query, nowMs) {
  let s = 0
  const q = tokens(query)
  if (q.length) {
    const hay = tokens(`${item.text} ${(item.tags || []).join(" ")}`)
    const set = new Set(hay)
    for (const t of q) if (set.has(t)) s += 2
    for (const tag of item.tags || []) if (norm(query).includes(norm(tag))) s += 3
  }
  const updated = Date.parse(item.updatedAt || item.createdAt || 0) || nowMs
  const days = Math.max(0, (nowMs - updated) / 86400000)
  s += Math.max(0, 3 - days / 30)
  if (item.kind === "rule") s += 2
  if (item.pinned) s += 3
  return s
}

function ordered(items) {
  const pinned = items.filter((m) => m.pinned || m.kind === "rule")
  const rest = items.filter((m) => !(m.pinned || m.kind === "rule"))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
  return [...pinned, ...rest]
}

function blockFor(state, target, label) {
  const items = ordered(entriesOf(state, target))
  if (!items.length) return null
  const used = charCount(items)
  const title = STORES[target].title
  const head = label ? `${label} ${title}` : title
  const lines = items.map((m) => `- [${m.id}] (${m.kind || "fact"}) ${String(m.text).replace(/\s+/g, " ")}`)
  return `${head} — ${items.length} entr${items.length === 1 ? "y" : "ies"}, ${used}/${storeLimit(target)} chars\n${lines.join("\n")}`
}

function injectText(scope) {
  const blocks = []
  for (const layer of layersFor(scope)) {
    const state = loadState(layer.scope.root)
    for (const target of ["user", "memory"]) {
      const b = blockFor(state, target, layer.label)
      if (b) blocks.push(b)
    }
  }
  if (!blocks.length) return null
  const where = scope.kind === "project" ? `project ${scope.project}` : "global"
  let text = `KRAKEN MEMORY (${where}; persistent — use the \`memory\` tool for add/patch/remove, memory_edit/forget for structured fixes):\n\n` + blocks.join("\n\n")
  if (text.length > MAX_INJECT_CHARS) text = text.slice(0, MAX_INJECT_CHARS) + "\n…"
  return text
}

// Find the single active entry in `target` containing `span`.
function findEntry(items, span) {
  if (!span || !String(span).trim()) return { error: "OLD_TEXT_REQUIRED" }
  const hits = items.filter((m) => String(m.text).includes(span))
  if (!hits.length) return { error: "NO_MATCH", hits: [] }
  if (hits.length > 1) return { error: "AMBIGUOUS", hits: hits.map((m) => m.id) }
  const occurrences = String(hits[0].text).split(span).length - 1
  if (occurrences > 1) return { error: "REPEATED_SPAN", id: hits[0].id, occurrences }
  return { item: hits[0] }
}

export default {
  id: "kraken-memory",
  async setup(ctx) {
    await ctx.session.hook("context", async (event) => {
      try {
        if (!Array.isArray(event?.system)) return
        const scope = await scopeFor(ctx, event?.sessionID)
        const text = injectText(scope)
        if (text) event.system.push({ type: "text", text })
      } catch {}
    })

    await ctx.tool.transform((editor) => {
      const add = (name, description, input, execute) => editor.add({ name, description, input, options: { codemode: true }, execute })
      const out = (obj) => ({ content: JSON.stringify(obj) })

      // Hermes-compatible surface: one call, many operations, final-budget check.
      add("memory", "Save durable facts that survive across sessions. In normal chat they go to GLOBAL memory; inside Factory Mode they stay in the PROJECT's memory. Two stores: 'user' = who the user is (name, role, preferences, style); 'memory' = your notes (environment, conventions, tool quirks, lessons). Make ALL changes to one store in ONE call via operations[{action:add|patch|remove, content?, old_text?}]; the batch is atomic and the char limit is checked on the FINAL result, so one call can free room and add. Keep entries compact: they are injected into every turn. Task procedures belong in a skill, not here.", {
        type: "object",
        properties: {
          target: { type: "string", enum: ["memory", "user"] },
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                action: { type: "string", enum: ["add", "patch", "remove"] },
                content: { type: "string", description: "add: the new entry. patch: the text that replaces old_text." },
                old_text: { type: "string", description: "patch/remove: text from exactly one entry. remove deletes the whole entry (archived, restorable)." },
              },
              required: ["action"],
              additionalProperties: false,
            },
          },
          action: { type: "string", enum: ["add", "patch", "remove"], description: "Flat single-op form (older callers)." },
          content: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string", description: "Alias for content on patch." },
        },
        required: ["target"],
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        const target = input.target === "user" ? "user" : "memory"
        const limit = storeLimit(target)
        let ops = Array.isArray(input.operations) ? input.operations.slice() : []
        if (!ops.length && input.action) {
          ops = [{ action: input.action, content: input.content, old_text: input.old_text, new_text: input.new_text }]
        }
        if (!ops.length) return out({ ok: false, error: "OPERATIONS_REQUIRED", message: "pass operations[] or a flat action" })

        const state = loadState(scope.root)
        const working = entriesOf(state, target).map((m) => ({ ...m }))
        const planned = []

        for (const [i, op] of ops.entries()) {
          const action = String(op.action || "")
          if (!["add", "patch", "remove"].includes(action)) {
            return out({ ok: false, error: "BAD_ACTION", index: i, action })
          }
          if (action === "add") {
            const text = String(op.content || "").trim()
            if (text.length < 8) return out({ ok: false, error: "TEXT_TOO_SHORT", index: i, message: "an entry needs at least 8 characters" })
            if (text.length > MAX_ENTRY_CHARS) return out({ ok: false, error: "TEXT_TOO_LONG", index: i, message: `keep one entry under ${MAX_ENTRY_CHARS} characters; split it` })
            if (working.some((m) => norm(m.text) === norm(text))) return out({ ok: false, error: "DUPLICATE", index: i, message: "that entry already exists in this store" })
            const at = now()
            const item = {
              id: newId(text), text, kind: "fact", scope: "global", store: target,
              tags: [], source: "task", evidence: null, pinned: false,
              status: "active", createdAt: at, updatedAt: at, revisions: 0,
            }
            working.push(item)
            planned.push({ type: "save", item })
            continue
          }
          const found = findEntry(working, op.old_text)
          if (found.error) {
            return out({ ok: false, error: found.error, index: i, action, old_text: String(op.old_text || "").slice(0, 120), hits: found.hits || [] })
          }
          const item = found.item
          if (action === "patch") {
            const replacement = String(op.content !== undefined ? op.content : (op.new_text ?? "")).trim()
            if (!replacement) return out({ ok: false, error: "CONTENT_REQUIRED", index: i, action })
            const before = item.text
            item.text = item.text.replace(String(op.old_text), replacement)
            if (item.text.length > MAX_ENTRY_CHARS) return out({ ok: false, error: "TEXT_TOO_LONG", index: i, message: `entry would be ${item.text.length} chars` })
            item.updatedAt = now()
            item.revisions = (item.revisions || 0) + 1
            planned.push({ type: "patch", item, before })
          } else {
            item.status = "archived"
            item.archivedAt = now()
            item.archiveReason = "memory tool remove"
            item.updatedAt = now()
            planned.push({ type: "remove", item })
          }
        }

        const finalEntries = working.filter((m) => m.status === "active")
        const total = charCount(finalEntries)
        if (total > limit) {
          return out({
            ok: false,
            error: "OVER_BUDGET",
            target,
            layer: scope.kind,
            current: total,
            limit,
            over: total - limit,
            message: `would put ${target} at ${total}/${limit} chars: free at least ${total - limit}. Reissue ONE batch that removes/shortens stale entries and adds the new one.`,
            entries: finalEntries.map((m) => ({ id: m.id, chars: m.text.length, text: m.text.slice(0, 160) })),
          })
        }

        const at = now()
        for (const p of planned) {
          if (p.type === "save") {
            state.items.push(p.item)
            appendEvent(scope.root, { at, action: "save", id: p.item.id, after: p.item })
          } else if (p.type === "patch") {
            const real = state.items.find((m) => m.id === p.item.id)
            if (!real) continue
            real.text = p.item.text
            real.updatedAt = p.item.updatedAt
            real.revisions = p.item.revisions
            appendEvent(scope.root, { at, action: "edit", id: real.id, reason: "memory tool patch", before: { text: p.before }, after: { text: real.text, revisions: real.revisions } })
          } else if (p.type === "remove") {
            const real = state.items.find((m) => m.id === p.item.id)
            if (!real) continue
            real.status = "archived"
            real.archivedAt = p.item.archivedAt
            real.archiveReason = p.item.archiveReason
            real.updatedAt = p.item.updatedAt
            appendEvent(scope.root, { at, action: "forget", id: real.id, reason: real.archiveReason })
          }
        }
        saveState(scope.root, state)
        return out({
          ok: true,
          layer: scope.kind,
          project: scope.project || null,
          target,
          applied: planned.length,
          current: total,
          limit,
          remaining: limit - total,
          entries: finalEntries.map((m) => ({ id: m.id, text: m.text })),
        })
      })

      add("memory_save", "Save one durable memory (technique, environment fact, user preference, rule). Exact duplicates return the existing item. In Factory Mode it stores in the project; otherwise globally.", {
        type: "object",
        properties: {
          text: { type: "string" },
          kind: { type: "string", enum: ["fact", "technique", "preference", "rule", "failure"] },
          target: { type: "string", enum: ["memory", "user"], description: "Which store: memory = your notes, user = who the user is." },
          scope: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          source: { type: "string", enum: ["user", "task", "import"] },
          evidence: { type: "string" },
          pinned: { type: "boolean" },
        },
        required: ["text"],
        additionalProperties: false,
      }, async (input, context) => {
        const text = String(input.text || "").trim()
        if (text.length < 8) return out({ ok: false, error: "TEXT_TOO_SHORT", message: "memories must be at least 8 characters" })
        if (text.length > MAX_ENTRY_CHARS) return out({ ok: false, error: "TEXT_TOO_LONG", message: `keep one memory under ${MAX_ENTRY_CHARS} characters; split it` })
        const scope = await scopeFor(ctx, context?.sessionID)
        const target = input.target === "user" ? "user" : "memory"
        const state = loadState(scope.root)
        const duplicate = entriesOf(state, target).find((m) => norm(m.text) === norm(text))
        if (duplicate) return out({ ok: true, duplicate: true, layer: scope.kind, id: duplicate.id, item: duplicate })
        const existing = entriesOf(state, target)
        const total = charCount(existing) + (existing.length ? 2 : 0) + text.length
        if (total > storeLimit(target)) {
          return out({ ok: false, error: "OVER_BUDGET", layer: scope.kind, target, current: charCount(existing), limit: storeLimit(target), message: `adding this would reach ${total} chars; use the memory tool with one batch that frees room first` })
        }
        const at = now()
        const item = {
          id: newId(text), text, kind: input.kind || "fact", scope: input.scope || "global", store: target,
          tags: (input.tags || []).map((t) => String(t)).slice(0, 12),
          source: input.source || "task", evidence: input.evidence || null,
          pinned: input.pinned === true, status: "active", createdAt: at, updatedAt: at, revisions: 0,
        }
        appendEvent(scope.root, { at, action: "save", id: item.id, after: item })
        state.items.push(item)
        saveState(scope.root, state)
        return out({ ok: true, layer: scope.kind, project: scope.project || null, id: item.id, item })
      })

      add("memory_recall", "Search persistent memory by keyword/tag and return the best matches. In Factory Mode 'auto' searches the project first and then global memory; elsewhere it searches global.", {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 20 },
          kind: { type: "string" },
          target: { type: "string", enum: ["memory", "user"] },
          layer: { type: "string", enum: ["auto", "global", "project", "all"] },
        },
        required: ["query"],
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        const wanted = input.layer || "auto"
        const layers = wanted === "all" ? layersFor(scope)
          : wanted === "global" ? [{ scope: { kind: "global", root: GLOBAL_ROOT } }]
          : wanted === "project" ? [{ scope }]
          : layersFor(scope)
        const nowMs = Date.now()
        const rows = []
        for (const layer of layers) {
          if (layer.scope.kind === "project" && !layer.scope.root) continue
          const state = loadState(layer.scope.root)
          for (const m of activeItems(state)) {
            if (input.kind && m.kind !== input.kind) continue
            if (input.target && storeOf(m) !== input.target) continue
            const s = score(m, input.query, nowMs)
            if (s > 0) rows.push({ item: m, score: s, layer: layer.scope.kind })
          }
        }
        rows.sort((a, b) => b.score - a.score)
        return out({ ok: true, query: input.query, returned: Math.min(rows.length, input.limit || 5), results: rows.slice(0, input.limit || 5) })
      })

      add("memory_list", "List memories by status (active|archived), newest first, with per-store char budgets. In Factory Mode defaults to the project; pass layer=global to inspect global memory.", {
        type: "object",
        properties: {
          status: { type: "string", enum: ["active", "archived", "all"] },
          target: { type: "string", enum: ["memory", "user"] },
          layer: { type: "string", enum: ["auto", "global", "project", "all"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          offset: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        const wanted = input.layer || "auto"
        const layers = wanted === "all" ? layersFor(scope)
          : wanted === "global" ? [{ scope: { kind: "global", root: GLOBAL_ROOT } }]
          : wanted === "project" ? [{ scope }]
          : layersFor(scope)
        const status = input.status || "active"
        const rows = []
        const budgets = {}
        for (const layer of layers) {
          if (layer.scope.kind === "project" && !layer.scope.root) continue
          const state = loadState(layer.scope.root)
          budgets[layer.scope.kind] = Object.fromEntries(Object.keys(STORES).map((t) => [t, { used: charCount(entriesOf(state, t)), limit: storeLimit(t) }]))
          for (const m of state.items) {
            if (status !== "all" && m.status !== status) continue
            if (input.target && storeOf(m) !== input.target) continue
            rows.push({ ...m, layer: layer.scope.kind })
          }
        }
        rows.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
        const offset = input.offset || 0
        const limit = input.limit || 20
        return out({ ok: true, layer: scope.kind, total: rows.length, offset, limit, budgets, items: rows.slice(offset, offset + limit) })
      })

      add("memory_edit", "Correct a memory. The previous text is kept in the event log and the revision counter increments. reason is required: an edit without a reason is not auditable.", {
        type: "object",
        properties: {
          id: { type: "string" },
          text: { type: "string" },
          kind: { type: "string", enum: ["fact", "technique", "preference", "rule", "failure"] },
          tags: { type: "array", items: { type: "string" } },
          pinned: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["id", "reason"],
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        let hit = findInScope(scope, input.id)
        let usedScope = scope
        if (!hit && scope.kind === "project") {
          const g = { kind: "global", root: GLOBAL_ROOT }
          const gh = findInScope(g, input.id)
          if (gh) { hit = gh; usedScope = g }
        }
        if (!hit) return out({ ok: false, error: "NOT_FOUND", id: input.id })
        const item = hit.item
        if (String(input.reason || "").trim().length < 4) return out({ ok: false, error: "REASON_REQUIRED" })
        if (input.text !== undefined && (String(input.text).trim().length < 8 || String(input.text).length > MAX_ENTRY_CHARS)) {
          return out({ ok: false, error: "TEXT_LENGTH" })
        }
        const before = { text: item.text, kind: item.kind, tags: item.tags, pinned: item.pinned }
        if (input.text !== undefined) item.text = String(input.text).trim()
        if (input.kind !== undefined) item.kind = input.kind
        if (input.tags !== undefined) item.tags = input.tags.map(String).slice(0, 12)
        if (input.pinned !== undefined) item.pinned = input.pinned === true
        item.updatedAt = now()
        item.revisions = (item.revisions || 0) + 1
        const at = now()
        appendEvent(usedScope.root, { at, action: "edit", id: item.id, reason: String(input.reason), before, after: { text: item.text, kind: item.kind, tags: item.tags, pinned: item.pinned, revisions: item.revisions } })
        saveState(usedScope.root, hit.state)
        return out({ ok: true, layer: usedScope.kind, id: item.id, item })
      })

      add("memory_forget", "Archive a wrong or obsolete memory with a reason. Reversible with memory_restore; the item stays in the log.", {
        type: "object",
        properties: { id: { type: "string" }, reason: { type: "string" } },
        required: ["id", "reason"],
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        let hit = findInScope(scope, input.id)
        let usedScope = scope
        if (!hit && scope.kind === "project") {
          const g = { kind: "global", root: GLOBAL_ROOT }
          const gh = findInScope(g, input.id)
          if (gh) { hit = gh; usedScope = g }
        }
        if (!hit) return out({ ok: false, error: "NOT_FOUND", id: input.id })
        if (String(input.reason || "").trim().length < 4) return out({ ok: false, error: "REASON_REQUIRED" })
        const item = hit.item
        const at = now()
        item.status = "archived"
        item.archivedAt = at
        item.archiveReason = String(input.reason)
        item.updatedAt = at
        appendEvent(usedScope.root, { at, action: "forget", id: item.id, reason: String(input.reason) })
        saveState(usedScope.root, hit.state)
        return out({ ok: true, layer: usedScope.kind, id: item.id, status: item.status })
      })

      add("memory_restore", "Restore an archived memory.", {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      }, async (input, context) => {
        const scope = await scopeFor(ctx, context?.sessionID)
        let hit = findInScope(scope, input.id)
        let usedScope = scope
        if (!hit && scope.kind === "project") {
          const g = { kind: "global", root: GLOBAL_ROOT }
          const gh = findInScope(g, input.id)
          if (gh) { hit = gh; usedScope = g }
        }
        if (!hit) return out({ ok: false, error: "NOT_FOUND", id: input.id })
        const item = hit.item
        const at = now()
        item.status = "active"
        item.restoredAt = at
        item.updatedAt = at
        appendEvent(usedScope.root, { action: "restore", at, id: item.id })
        saveState(usedScope.root, hit.state)
        return out({ ok: true, layer: usedScope.kind, id: item.id, status: item.status })
      })
    })
  },
}
