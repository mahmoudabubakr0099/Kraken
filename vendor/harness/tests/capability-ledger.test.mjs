// Proof for MCP reconciliation (step 4) and empirical reachability (step 5) in
// plugins/capability-ledger.js.
//
// OPENCODE_CONFIG_DIR must be set BEFORE importing the plugin: the plugin
// captures the config root at module load, exactly like a real session.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "capability-ledger-"))
process.env.OPENCODE_CONFIG_DIR = tmp

const configPath = path.join(tmp, "opencode.jsonc")
const storePath = path.join(tmp, "factory", "stores", "mcp-store.json")
const livePath = path.join(tmp, "state", "live", "capability-tools.json")
fs.mkdirSync(path.join(tmp, "skills"), { recursive: true })
fs.mkdirSync(path.dirname(storePath), { recursive: true })
fs.mkdirSync(path.dirname(livePath), { recursive: true })

// Hermetic fixtures: node itself is the local executable, so the loadable check
// exercises PATH resolution without depending on this machine's MCP binaries.
const NODE = process.execPath

function writeConfig(servers) {
  const body = JSON.stringify({ mcp: { servers } }, null, 2)
  // Insert a // comment right after the opening brace: the parser must strip it.
  fs.writeFileSync(configPath, "{\n  // JSONC comment: must be stripped before JSON.parse\n" + body.slice(2))
}

const browseEntry = { type: "local", command: [NODE, "mcp"] }
const searxngEntry = { type: "remote", url: "http://127.0.0.1:8888/mcp" }
// Browse and browse are the same executable under two spellings: the duplicate.
writeConfig({ Browse: browseEntry, browse: browseEntry, SearXNG: searxngEntry })

fs.writeFileSync(
  storePath,
  JSON.stringify(
    {
      version: 1,
      mcps: [
        { id: "Browse", name: "Browse", type: "local", enabled: true, config: {} },
        { id: "SearXNG", name: "SearXNG", type: "local", enabled: true, config: {} },
        { id: "Docker", name: "Docker", type: "local", enabled: false, config: {} },
        { id: "context7", name: "Context7", type: "remote", enabled: false, config: {} },
      ],
    },
    null,
    2,
  ),
)

const { compareMcps, computeCapabilities, readCapabilityTools, readConfigMcps } = await import(
  "../plugins/capability-ledger.js"
)

let pass = 0
const failures = []
function check(label, fn) {
  try {
    fn()
    pass += 1
    console.log(`PASS ${label}`)
  } catch (e) {
    failures.push(label)
    console.log(`FAIL ${label}: ${e.message}`)
    process.exitCode = 1
  }
}
const server = (report, id) => report.mcps.reachability.servers.find((s) => s.id === id)

// --- capability-tools.json absent: optional input, never an error -------------
check("readCapabilityTools tolerates an absent file", () => {
  const r = readCapabilityTools()
  assert.equal(r.available, false)
  assert.deepEqual(r.tools, {})
})
check("computeCapabilities does not throw with capability-tools.json absent", () => {
  const report = computeCapabilities()
  const text = JSON.stringify(report)
  assert.equal(typeof text, "string")
  assert.deepEqual(JSON.parse(text).scope, report.scope)
  assert.equal(server(report, "Browse").reachable, null)
  assert.equal(server(report, "Browse").reachableSource, "none")
})

// --- step 4: duplicate detection and drift accounting -------------------------
check("JSONC comments are stripped, URLs inside strings survive", () => {
  const cfg = readConfigMcps()
  assert.equal(cfg.error, undefined)
  assert.deepEqual(Object.keys(cfg.servers).sort(), ["Browse", "SearXNG", "browse"])
  assert.equal(cfg.servers.SearXNG.url, "http://127.0.0.1:8888/mcp")
})

const before = computeCapabilities()
check("duplicate Browse/browse detected case-insensitively", () => {
  assert.deepEqual(before.mcps.config.duplicates.map((d) => d.keys), [["Browse", "browse"]])
})
check("duplicate produces drift", () => assert.ok(before.mcps.driftCount > 0))
check("lowercase browse is unknown to the store by exact id", () => {
  assert.deepEqual(before.mcps.config.unknown, ["browse"])
})
check("lowercase browse is reported as a case mismatch", () => {
  assert.deepEqual(before.mcps.config.caseMismatch, [{ key: "browse", storeId: "Browse" }])
})
check("store enabled ids are all present in config (no missing)", () => {
  assert.deepEqual(before.mcps.config.missing, [])
  assert.deepEqual(before.mcps.store.enabledNotInConfig, [])
})
check("compareMcps is the same reconciliation computeCapabilities embeds", () => {
  const direct = compareMcps({ config: readConfigMcps(), store: JSON.parse(fs.readFileSync(storePath, "utf8")), records: readCapabilityTools() })
  assert.equal(direct.driftCount, before.mcps.driftCount)
  assert.deepEqual(direct.config.duplicates, before.mcps.config.duplicates)
})

// --- step 5: reachability from recorded outcomes ------------------------------
const t0 = "2026-12-07T00:00:00.000Z"
const t1 = "2026-12-07T01:00:00.000Z"
const t2 = "2026-12-07T02:00:00.000Z"
function writeRecords(tools) {
  fs.writeFileSync(livePath, JSON.stringify({ version: 1, tools }, null, 2))
}

writeRecords({
  browse_navigate: { lastOk: t1, lastFail: t0, lastError: null },
  searxng_search: { lastOk: null, lastFail: t1, lastError: "connect ECONNREFUSED" },
})
const withRecords = computeCapabilities()
check("readCapabilityTools reads the live record file", () => {
  const r = readCapabilityTools()
  assert.equal(r.available, true)
  assert.deepEqual(Object.keys(r.tools).sort(), ["browse_navigate", "searxng_search"])
})
check("browse_navigate lastOk newer than lastFail -> reachable true", () => {
  assert.equal(server(withRecords, "Browse").reachable, true)
  assert.equal(server(withRecords, "Browse").reachableSource, "live-record")
  assert.equal(server(withRecords, "Browse").lastOk, t1)
})
check("searxng_search only lastFail -> reachable false", () => {
  assert.equal(server(withRecords, "SearXNG").reachable, false)
})
check("Docker has no records -> reachable null, source none", () => {
  assert.equal(server(withRecords, "Docker").reachable, null)
  assert.equal(server(withRecords, "Docker").reachableSource, "none")
})
check("reachability summary counts", () => {
  assert.deepEqual(withRecords.mcps.reachability.summary, { reachable: 1, unreachable: 1, unknown: 2 })
})

// Flip the browse record: a newer failure must flip the answer. This proves the
// signal tracks the timestamps, not the tool name.
writeRecords({
  browse_navigate: { lastOk: t1, lastFail: t2, lastError: "navigate timeout" },
  searxng_search: { lastOk: null, lastFail: t1, lastError: "connect ECONNREFUSED" },
})
const flipped = computeCapabilities()
check("newer lastFail flips browse to unreachable", () => {
  assert.equal(server(flipped, "Browse").reachable, false)
  assert.equal(server(flipped, "Browse").lastFail, t2)
})
check("flipped summary counts", () => {
  assert.deepEqual(flipped.mcps.reachability.summary, { reachable: 0, unreachable: 2, unknown: 2 })
})

// Oversized and malformed record files are skipped, never thrown on.
fs.writeFileSync(livePath, " ".repeat(64 * 1024 + 1))
check("records file over 64KB is skipped", () => {
  const r = readCapabilityTools()
  assert.equal(r.available, false)
  assert.equal(r.reason, "too-large")
})
fs.writeFileSync(livePath, "not json")
check("malformed records file degrades to unavailable", () => {
  const r = readCapabilityTools()
  assert.equal(r.available, false)
  assert.deepEqual(r.tools, {})
})
writeRecords({
  browse_navigate: { lastOk: t1, lastFail: t2, lastError: "navigate timeout" },
  searxng_search: { lastOk: null, lastFail: t1, lastError: "connect ECONNREFUSED" },
})

// --- step 4: removing the duplicate must remove exactly its drift -------------
const dupKeys = new Set(before.mcps.config.duplicates.flatMap((d) => d.keys))
const duplicateContribution =
  before.mcps.config.duplicates.length +
  before.mcps.config.unknown.filter((k) => dupKeys.has(k)).length +
  before.mcps.config.caseMismatch.filter((m) => dupKeys.has(m.key)).length

writeConfig({ Browse: browseEntry, SearXNG: searxngEntry })
const after = computeCapabilities()
const decrease = before.mcps.driftCount - after.mcps.driftCount
console.log(
  `DRIFT_BEFORE=${before.mcps.driftCount} DRIFT_AFTER=${after.mcps.driftCount} ` +
    `DECREASE=${decrease} DUPLICATE_CONTRIBUTION=${duplicateContribution}`,
)

check("duplicates are empty after removing the lowercase key", () => {
  assert.deepEqual(after.mcps.config.duplicates, [])
})
check("unknown/caseMismatch are empty after removing the lowercase key", () => {
  assert.deepEqual(after.mcps.config.unknown, [])
  assert.deepEqual(after.mcps.config.caseMismatch, [])
})
check("drift decreased by exactly the duplicate contribution", () => {
  assert.equal(decrease, duplicateContribution)
})
check("fully reconciled MCP state has driftCount 0", () => assert.equal(after.mcps.driftCount, 0))

console.log(`PASS_COUNT=${pass} FAIL_COUNT=${failures.length}`)
if (failures.length) process.exitCode = 1
