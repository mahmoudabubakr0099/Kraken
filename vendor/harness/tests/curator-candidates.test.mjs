// Proof for DONE candidate collection: idempotent per executionID, additive
// across runs, explicit error when the state has no executionID.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"

const { collectCandidates, candidatesPath } = await import("../lib/curator-candidates.js")

const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "curator-candidates-"))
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

const state1 = { executionID: "exec-1", sessionID: "ses_x" }
const first = collectCandidates(factoryDir, state1, {
  request: "build the thing",
  delegations: [{ agent: "build", at: "t1" }],
  matrix: { acs: [{ id: "AC-001", status: "PASS" }] },
  failures: [],
})
check("first call writes (ok, not skipped)", () => { assert.equal(first.ok, true); assert.equal(first.skipped, false) })

const p = candidatesPath(factoryDir)
const firstRaw = fs.readFileSync(p, "utf8")
const firstDoc = JSON.parse(firstRaw)
check("doc version is 1", () => assert.equal(firstDoc.version, 1))
check("exec-1 recorded", () => assert.ok(firstDoc.runs["exec-1"]))
check("exec-1 keeps the sessionID", () => assert.equal(firstDoc.runs["exec-1"].sessionID, "ses_x"))
check("exec-1 stores the request", () => assert.equal(firstDoc.runs["exec-1"].request, "build the thing"))

const second = collectCandidates(factoryDir, state1, { request: "different request" })
check("second call for exec-1 is skipped", () => assert.equal(second.skipped, true))
check("second call did not rewrite the file", () => assert.equal(fs.readFileSync(p, "utf8"), firstRaw))
check("exec-1 request was not overwritten", () => assert.equal(JSON.parse(fs.readFileSync(p, "utf8")).runs["exec-1"].request, "build the thing"))

const third = collectCandidates(factoryDir, { executionID: "exec-2", sessionID: "ses_x" }, { request: "second run" })
check("exec-2 writes", () => assert.equal(third.ok, true))
const doc2 = JSON.parse(fs.readFileSync(p, "utf8"))
check("two runs recorded", () => assert.equal(Object.keys(doc2.runs).length, 2))
check("exec-1 survived exec-2", () => assert.equal(doc2.runs["exec-1"].request, "build the thing"))

const missing = collectCandidates(factoryDir, { sessionID: "ses_x" })
check("missing executionID is an explicit error", () => assert.equal(missing.ok, false))
check("missing executionID error code", () => assert.equal(missing.error, "NO_EXECUTION_ID"))

console.log(`CANDIDATES_BYTES=${fs.statSync(p).size}`)
console.log(`PASS=${pass}`)
