// Content-addressed curator ledger.
//
// Curator actions that rewrite a store must be reversible. Every ledger write
// therefore snapshots the exact bytes before and after into curator/blobs/<sha256>,
// so a restore is a byte-identical replay, not a reconstruction. History is never
// rewritten: new lines carry id/at/blob paths, old lines stay as they are and are
// simply unrollbackable (they have no blobs).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

// CURATOR_DIR is read per call (not at module load) so a test can point it at a
// temp directory before importing, and so a long-lived process cannot pin a stale
// value. The env override is required by the rollback proof.
function curatorDir() {
  const override = process.env.CURATOR_DIR
  return override && String(override).trim()
    ? path.resolve(String(override))
    : path.join(os.homedir(), ".config/opencode/curator")
}
function ledgerPath() { return path.join(curatorDir(), "ledger.jsonl") }
function blobsDir() { return path.join(curatorDir(), "blobs") }

export function sha256(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf === null || buf === undefined ? "" : String(buf), "utf8")
  return crypto.createHash("sha256").update(b).digest("hex")
}

export function blobPath(sha) { return path.join(blobsDir(), String(sha)) }

function toBuffer(value) {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return value
  return Buffer.from(String(value), "utf8")
}

// tmp + rename in the destination directory: a reader never sees a partial file.
// Throws on failure; callers convert that into an explicit error object.
function atomicWrite(file, buf) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`)
  try {
    fs.writeFileSync(tmp, buf)
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw e
  }
}

// Write bytes to the blob store and return their sha256. Identical bytes reuse the
// existing blob (same content address, same size). Throws on real I/O failure.
export function writeBlob(buf) {
  const bytes = toBuffer(buf) ?? Buffer.alloc(0)
  const sha = sha256(bytes)
  fs.mkdirSync(blobsDir(), { recursive: true })
  const target = blobPath(sha)
  try {
    const st = fs.statSync(target)
    if (st.isFile() && st.size === bytes.length) return sha
  } catch (e) {
    if (e?.code !== "ENOENT") throw e
  }
  atomicWrite(target, bytes)
  return sha
}

// A content-addressed name is not proof the bytes landed. Stat the blob we just
// wrote and require a regular file of exactly the expected size; otherwise the
// ledger must record nothing, because a path that cannot be replayed is worse
// than no entry at all.
function verifyBlobWrite(buf, sha) {
  const p = blobPath(sha)
  let st = null
  try {
    st = fs.statSync(p)
  } catch (e) {
    return { ok: false, error: "BLOB_WRITE_VERIFY_FAILED", sha, path: p, expected: buf.length, actual: null }
  }
  if (!st.isFile() || st.size !== buf.length) {
    return { ok: false, error: "BLOB_WRITE_VERIFY_FAILED", sha, path: p, expected: buf.length, actual: st.isFile() ? st.size : null }
  }
  return null
}

// Append one ledger line, snapshotting before/after bytes as blobs. Returns the
// entry, or an explicit error object. Identical before/after bytes are still
// recorded twice: a no-op change is still a change worth being able to undo.
export function appendLedger({ action, target, before, after, extra } = {}) {
  try {
    if (!action || !target) return { ok: false, error: "MISSING_ACTION_OR_TARGET" }
    const beforeBuf = toBuffer(before)
    const afterBuf = toBuffer(after)
    const fields = {}
    if (beforeBuf) {
      const sha = writeBlob(beforeBuf)
      const bad = verifyBlobWrite(beforeBuf, sha)
      if (bad) return bad
      fields.beforeSha = sha
      fields.beforeBlob = blobPath(sha)
    }
    if (afterBuf) {
      const sha = writeBlob(afterBuf)
      const bad = verifyBlobWrite(afterBuf, sha)
      if (bad) return bad
      fields.afterSha = sha
      fields.afterBlob = blobPath(sha)
    }
    const entry = {
      ...(extra && typeof extra === "object" ? extra : {}),
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      action,
      target,
      beforeSha: fields.beforeSha ?? null,
      afterSha: fields.afterSha ?? null,
      beforeBlob: fields.beforeBlob ?? null,
      afterBlob: fields.afterBlob ?? null,
      curatorDir: curatorDir(),
    }
    fs.mkdirSync(path.dirname(ledgerPath()), { recursive: true })
    fs.appendFileSync(ledgerPath(), JSON.stringify(entry) + "\n")
    return { ok: true, ...entry }
  } catch (e) {
    return { ok: false, error: "LEDGER_WRITE_FAILED", message: String(e?.message || e) }
  }
}

// Parse the ledger. A malformed line never throws: it is reported in place so a
// caller can still address the good lines around it.
export function readLedger() {
  const p = ledgerPath()
  let raw
  try {
    raw = fs.readFileSync(p, "utf8")
  } catch (e) {
    if (e?.code === "ENOENT") return []
    return [{ line: 0, parseError: "LEDGER_READ_FAILED", raw: "", message: String(e?.message || e) }]
  }
  const out = []
  const lines = raw.split(/\r?\n/)
  for (const text of lines) {
    if (!text.trim()) continue
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
      out.push(parsed)
    } catch (e) {
      out.push({ line: out.length + 1, parseError: String(e?.message || e), raw: text })
    }
  }
  return out
}

// Restore one ledger entry. Dry-run by default: it reports what it would do and
// writes nothing. With apply:true it verifies the before-blob's sha, restores the
// bytes atomically, re-reads the target from disk to prove the result, and appends
// a curator_rollback line so the restore is itself auditable.
export function rollback(selector = {}, { apply = false } = {}) {
  try {
    // apply may be given as the option (documented form) or inside the selector
    // (shorthand used by callers); either way it means the same thing.
    const doApply = apply === true || selector?.apply === true
    const hasId = selector?.id !== null && selector?.id !== undefined && String(selector.id) !== ""
    const hasAfter = selector?.afterSha !== null && selector?.afterSha !== undefined && String(selector.afterSha) !== ""
    const hasLine = selector?.line !== null && selector?.line !== undefined && String(selector.line) !== ""
    const selected = [hasId, hasAfter, hasLine].filter(Boolean).length
    if (selected === 0) return { ok: false, error: "NO_SELECTOR", message: "pass exactly one of id, afterSha, line" }
    if (selected > 1) return { ok: false, error: "MULTIPLE_SELECTORS", message: "pass exactly one of id, afterSha, line" }

    const entries = readLedger()
    let idx
    if (hasLine) {
      const n = Number(selector.line)
      if (!Number.isInteger(n) || n < 1 || n > entries.length) {
        return { ok: false, error: "LINE_OUT_OF_RANGE", line: selector.line, entries: entries.length }
      }
      idx = n - 1
    } else if (hasId) {
      idx = entries.findIndex((e) => e && e.id === selector.id)
      if (idx < 0) return { ok: false, error: "ENTRY_NOT_FOUND", id: selector.id }
    } else {
      idx = entries.findIndex((e) => e && e.afterSha === selector.afterSha)
      if (idx < 0) return { ok: false, error: "ENTRY_NOT_FOUND", afterSha: selector.afterSha }
    }

    const entry = entries[idx]
    if (!entry || entry.parseError) return { ok: false, error: "LEDGER_LINE_UNPARSABLE", line: idx + 1, raw: entry?.raw ?? null }
    if (!entry.target) return { ok: false, error: "NO_TARGET", line: idx + 1 }
    if (!entry.beforeSha || !entry.beforeBlob) return { ok: false, error: "NO_BEFORE_BLOB", line: idx + 1, message: "entry predates blob snapshots" }

    let restoredBytes
    try {
      restoredBytes = fs.readFileSync(entry.beforeBlob)
    } catch (e) {
      return { ok: false, error: "BLOB_MISSING", blob: entry.beforeBlob, message: String(e?.message || e) }
    }
    const restoredSha = sha256(restoredBytes)
    if (restoredSha !== entry.beforeSha) {
      return { ok: false, error: "BLOB_SHA_MISMATCH", blob: entry.beforeBlob, expected: entry.beforeSha, actual: restoredSha }
    }

    const target = path.resolve(String(entry.target))
    let current = null
    try {
      current = fs.readFileSync(target)
    } catch (e) {
      if (e?.code !== "ENOENT") return { ok: false, error: "TARGET_READ_FAILED", target, message: String(e?.message || e) }
    }
    const currentSha = current ? sha256(current) : null

    if (!doApply) {
      return {
        ok: true,
        dryRun: true,
        entry,
        target,
        currentSha,
        restoreSha: entry.beforeSha,
        wouldChange: currentSha !== entry.beforeSha,
      }
    }

    atomicWrite(target, restoredBytes)
    let disk
    try {
      disk = fs.readFileSync(target)
    } catch (e) {
      return { ok: false, error: "TARGET_VERIFY_FAILED", target, message: String(e?.message || e) }
    }
    const diskSha = sha256(disk)
    const rollbackEntry = appendLedger({
      action: "curator_rollback",
      target,
      before: current,
      after: disk,
      extra: { restores: entry.id || idx + 1 },
    })
    if (!rollbackEntry || rollbackEntry.ok === false) {
      return { ok: false, error: "ROLLBACK_LEDGER_FAILED", target, shaBefore: currentSha, shaAfter: diskSha, identical: diskSha === entry.beforeSha, rollbackEntry }
    }
    return {
      ok: true,
      dryRun: false,
      target,
      shaBefore: currentSha,
      shaAfter: diskSha,
      identical: diskSha === entry.beforeSha,
      rollbackEntry,
    }
  } catch (e) {
    return { ok: false, error: "ROLLBACK_FAILED", message: String(e?.message || e) }
  }
}
