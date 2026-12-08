// Real-dir proof for the curator ledger: snapshot -> verify -> rollback -> verify,
// against the actual curator store and the actual skill-store.json, with the
// exact bytes read from disk (no re-serialisation of the before image).
//
// Refuses to run with CURATOR_DIR set: a temp-dir proof would not prove that the
// real store can be rolled back, and this script exists precisely to prove that.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const TARGET = path.join(CONFIG, "factory", "stores", "skill-store.json")
const PROBE_ID = "zz-ledger-proof"

if (process.env.CURATOR_DIR !== undefined) {
  console.log(`REFUSE: CURATOR_DIR is set to "${process.env.CURATOR_DIR}".`)
  console.log("WHY: this proof must exercise the REAL curator store (default <config>/curator), not a temp store.")
  console.log("Unset CURATOR_DIR and rerun.")
  process.exit(2)
}

const { sha256, appendLedger, readLedger, rollback, blobPath } = await import("../lib/curator-ledger.js")

let failed = false
function assert(label, cond, detail) {
  const ok = Boolean(cond)
  if (!ok) failed = true
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` (${detail})`}`)
}

let before = fs.readFileSync(TARGET)
const parsedBefore = JSON.parse(before.toString("utf8"))

// Self-heal a probe left by a hard crash (the finally below prevents it, but a
// killed process may not have run it). The ledger proof then starts from the
// cleaned bytes, and the cleanup is reported rather than hidden.
if (Array.isArray(parsedBefore.skills) && parsedBefore.skills.some((s) => s && s.id === PROBE_ID)) {
  parsedBefore.skills = parsedBefore.skills.filter((s) => !(s && s.id === PROBE_ID))
  before = Buffer.from(JSON.stringify(parsedBefore, null, 2) + "\n", "utf8")
  fs.writeFileSync(TARGET, before)
  console.log("NOTE: stale zz-ledger-proof entry removed before starting")
}

const store = JSON.parse(before.toString("utf8"))
store.skills.push({ id: PROBE_ID, name: PROBE_ID, description: "rollback probe", enabled: false, source: "probe" })
const after = Buffer.from(JSON.stringify(store, null, 2) + "\n", "utf8")

const beforeSha = sha256(before)
const afterSha = sha256(after)
const ledgerBefore = readLedger().length

let entry = null
let rb = null
let restored = false
let mutated = false

try {
  fs.writeFileSync(TARGET, after)
  mutated = true
  assert("target on disk holds the probe (sha256 === afterSha)", sha256(fs.readFileSync(TARGET)) === afterSha)

  entry = appendLedger({ action: "ledger_proof", target: TARGET, before, after, extra: { note: "real-dir rollback proof" } })
  assert("appendLedger ok", entry.ok === true, entry.ok ? undefined : entry.error)
  if (!entry.ok) throw new Error(`appendLedger failed: ${entry.error}`)

  assert("entry.beforeSha is sha256(before bytes)", entry.beforeSha === beforeSha, entry.beforeSha)
  assert("entry.afterSha is sha256(after bytes)", entry.afterSha === afterSha, entry.afterSha)
  assert("entry.curatorDir is the real curator dir", path.resolve(String(entry.curatorDir)) === path.join(CONFIG, "curator"), entry.curatorDir)

  const beforeBlobExists = fs.existsSync(blobPath(entry.beforeSha))
  const afterBlobExists = fs.existsSync(blobPath(entry.afterSha))
  assert("curator/blobs/<beforeSha> exists", beforeBlobExists)
  assert("curator/blobs/<afterSha> exists", afterBlobExists)
  assert("sha256(beforeBlob) === beforeSha", beforeBlobExists && sha256(fs.readFileSync(blobPath(entry.beforeSha))) === beforeSha)
  assert("sha256(afterBlob) === afterSha", afterBlobExists && sha256(fs.readFileSync(blobPath(entry.afterSha))) === afterSha)
  assert("sha256(target) === afterSha before rollback", sha256(fs.readFileSync(TARGET)) === afterSha)

  rb = rollback({ id: entry.id, apply: true })
  assert("rollback ok", rb.ok === true, rb.ok ? undefined : rb.error)
  assert("rollback identical", rb.identical === true)
  const restoredSha = sha256(fs.readFileSync(TARGET))
  assert("sha256(target) === beforeSha after rollback", restoredSha === beforeSha, restoredSha)
  assert("target JSON no longer contains zz-ledger-proof", !fs.readFileSync(TARGET, "utf8").includes(PROBE_ID))
  restored = rb.ok === true && rb.identical === true && restoredSha === beforeSha
} finally {
  if (mutated && !restored) {
    fs.writeFileSync(TARGET, before)
    console.log("RESTORED original bytes in finally (proof did not complete its rollback)")
  }
}

const ledgerAfter = readLedger().length
const last = readLedger().at(-1)
assert(`ledger line count grew by exactly 2 (${ledgerBefore} -> ${ledgerAfter})`, ledgerAfter === ledgerBefore + 2)
assert("last ledger line action is curator_rollback", last?.action === "curator_rollback", last?.action)
assert("last ledger line restores the proof entry id", last?.restores === entry?.id, last?.restores)

console.log(`BEFORE_SHA=${beforeSha}`)
console.log(`AFTER_SHA=${afterSha}`)
console.log(`RESTORED_SHA=${sha256(fs.readFileSync(TARGET))}`)
console.log(`IDENTICAL=${rb?.identical === true}`)
console.log(`BLOBS_EXIST=${fs.existsSync(blobPath(beforeSha)) && fs.existsSync(blobPath(afterSha))}`)
console.log(`LEDGER_BEFORE=${ledgerBefore}`)
console.log(`LEDGER_AFTER=${ledgerAfter}`)
console.log(failed ? "RESULT=FAIL" : "RESULT=PASS")
process.exitCode = failed ? 1 : 0
