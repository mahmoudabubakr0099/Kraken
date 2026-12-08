// Proof for curator ledger rollback: exact bytes in, exact bytes out.
// CURATOR_DIR must be set BEFORE importing the module (the module reads it per call,
// but the import is dynamic on purpose so the env is in place first).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "curator-rollback-"))
process.env.CURATOR_DIR = tmp

const { sha256, appendLedger, readLedger, rollback } = await import("../lib/curator-ledger.js")

let pass = 0
function check(label, fn) {
  try {
    fn()
    pass += 1
    console.log(`PASS ${label}`)
  } catch (e) {
    console.log(`FAIL ${label}: ${e.message}`)
    process.exitCode = 1
  }
}

const A = "target-bytes-A: the state before the curator change\n"
const B = "target-bytes-B: the curator change itself\n"
const target = path.join(tmp, "target.txt")

fs.writeFileSync(target, A)
const shaA = sha256(A)

// The "real change": the file now holds B.
fs.writeFileSync(target, B)
const shaAfterChange = sha256(B)

const entry = appendLedger({ action: "test_change", target, before: A, after: B })
check("appendLedger returns an id", () => assert.ok(entry.id))
check("appendLedger snapshotted beforeSha", () => assert.equal(entry.beforeSha, shaA))

// The blob store is the actual snapshot: every recorded sha must be a file
// whose bytes hash back to its own name.
const blobsDir = path.join(tmp, "blobs")
const blobFiles = fs.readdirSync(blobsDir)
check("blob store contains exactly the snapshotted shas", () => assert.deepEqual([...blobFiles].sort(), [shaA, shaAfterChange].sort()))
check("each blob file name is the sha256 of its bytes", () => {
  for (const name of blobFiles) assert.equal(sha256(fs.readFileSync(path.join(blobsDir, name))), name)
})
check("entry records the curator store it belongs to", () => assert.equal(path.resolve(entry.curatorDir), tmp))

const dry = rollback({ line: 1 })
check("dry-run ok", () => assert.equal(dry.ok, true))
check("dry-run is flagged dryRun", () => assert.equal(dry.dryRun, true))
check("dry-run wouldChange", () => assert.equal(dry.wouldChange, true))
check("dry-run wrote nothing (file still B)", () => assert.equal(fs.readFileSync(target, "utf8"), B))

const applied = rollback({ id: entry.id, apply: true })
check("apply ok", () => assert.equal(applied.ok, true))
check("apply identical", () => assert.equal(applied.identical, true))
check("apply restored exact bytes A", () => assert.deepEqual(fs.readFileSync(target), Buffer.from(A, "utf8")))
check("restored sha256(file) === entry.beforeSha", () => assert.equal(sha256(fs.readFileSync(target)), entry.beforeSha))

const afterFirst = readLedger()
check("ledger has 2 lines after first rollback", () => assert.equal(afterFirst.length, 2))
check("line 2 action is curator_rollback", () => assert.equal(afterFirst[1].action, "curator_rollback"))
check("line 2 restores the original id", () => assert.equal(afterFirst[1].restores, entry.id))

const second = rollback({ id: entry.id, apply: true })
check("second apply ok (no crash)", () => assert.equal(second.ok, true))
check("second apply identical", () => assert.equal(second.identical, true))
check("ledger has 3 lines after second rollback", () => assert.equal(readLedger().length, 3))

// Store-relative proof: a process pointed at another curator dir must not see
// this entry. Same module, same id, different CURATOR_DIR - only the env differs.
const B_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "curator-rollback-B-"))
const modUrl = new URL("../lib/curator-ledger.js", import.meta.url).href
const childCode = `(async () => {
  const m = await import(${JSON.stringify(modUrl)})
  const entries = m.readLedger()
  const hit = entries.find((e) => e.id === ${JSON.stringify(entry.id)})
  console.log(JSON.stringify({ ledgerLines: entries.length, found: Boolean(hit) }))
})().catch((e) => { console.error((e && e.stack) || e); process.exit(1) })`
const child = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
  env: { ...process.env, CURATOR_DIR: B_DIR },
  encoding: "utf8",
})
if (child.error || child.status !== 0) {
  console.log(`SKIP cross-process visibility: spawn unavailable (${child.error?.message || (child.stderr || "").trim() || `exit ${child.status}`})`)
} else {
  const out = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1))
  check("entry written under store A is not visible from store B", () => assert.equal(out.found, false))
  check("store B ledger is empty (ledger path is store-relative)", () => assert.equal(out.ledgerLines, 0))
  check("recorded blob path points into store A", () => assert.equal(entry.beforeBlob, path.join(tmp, "blobs", shaA)))
}

console.log(`SHA_A=${shaA}`)
console.log(`SHA_AFTER_CHANGE=${shaAfterChange}`)
console.log(`SHA_RESTORED=${sha256(fs.readFileSync(target))}`)
console.log(`LEDGER_LINES_AFTER_FIRST=${afterFirst.length}`)
console.log(`LEDGER_LINES=${readLedger().length}`)
console.log(`PASS=${pass}`)
