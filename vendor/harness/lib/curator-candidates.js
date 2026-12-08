// Factory run candidates for the curator.
//
// At DONE a run stops existing as a live thing, so what the curator would learn
// from it must be captured before the session returns to normal chat. Collection
// is keyed by executionID and idempotent: a DONE transition that fires twice (the
// loop driver and factory_phase can both land) records one candidate, never two,
// and never overwrites an earlier capture.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"

export function candidatesPath(factoryDir) {
  return path.join(path.resolve(factoryDir), ".opencode/factory/curator-candidates.json")
}

function atomicWrite(file, text) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`)
  try {
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw e
  }
}

// collectCandidates(factoryDir, state, { request, delegations, matrix, failures })
// Returns { ok, skipped, path, executionID, run } or an explicit error object.
export function collectCandidates(factoryDir, state, { request = null, delegations = [], matrix = null, failures = [] } = {}) {
  try {
    if (!factoryDir) return { ok: false, error: "NO_FACTORY_DIR" }
    const executionID = state && typeof state === "object" ? state.executionID : null
    if (!executionID) return { ok: false, error: "NO_EXECUTION_ID" }

    const p = candidatesPath(factoryDir)
    let doc = { version: 1, runs: {} }
    let existing = null
    try {
      existing = fs.readFileSync(p, "utf8")
    } catch (e) {
      if (e?.code !== "ENOENT") return { ok: false, error: "CANDIDATES_READ_FAILED", path: p, message: String(e?.message || e) }
    }
    if (typeof existing === "string" && existing.trim()) {
      let parsed
      try {
        parsed = JSON.parse(existing)
      } catch (e) {
        return { ok: false, error: "CANDIDATES_CORRUPT", path: p, message: String(e?.message || e) }
      }
      if (!parsed || typeof parsed !== "object" || !parsed.runs || typeof parsed.runs !== "object" || Array.isArray(parsed.runs)) {
        return { ok: false, error: "CANDIDATES_CORRUPT", path: p, message: "missing runs map" }
      }
      doc = { version: parsed.version || 1, runs: parsed.runs }
    }

    if (doc.runs[executionID]) {
      return { ok: true, skipped: true, path: p, executionID }
    }

    const run = {
      collectedAt: new Date().toISOString(),
      sessionID: (state && state.sessionID) || null,
      request: request === null || request === undefined ? null : String(request),
      delegations: Array.isArray(delegations) ? delegations : [],
      acs: matrix && typeof matrix === "object" ? (matrix.acs ?? matrix.criteria ?? null) : null,
      failures: Array.isArray(failures) ? failures : [],
    }
    doc.runs[executionID] = run
    atomicWrite(p, JSON.stringify(doc, null, 2) + "\n")
    return { ok: true, skipped: false, path: p, executionID, run }
  } catch (e) {
    return { ok: false, error: "CANDIDATES_WRITE_FAILED", message: String(e?.message || e) }
  }
}
