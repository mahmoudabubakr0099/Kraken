// Deterministic tests for lib/subagent-lanes.js: pure resolver, synthetic
// fixtures, no network, no real state. The boundary cases (stop 50 vs 70
// minutes ago) go through lane-health's rollup at a fixed `now`, so nothing
// waits and nothing depends on the wall clock.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"

const CFG = process.env.OPENCODE_CONFIG_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const lanes = await import(pathToFileURL(path.join(CFG, "lib/subagent-lanes.js")).href)
const laneHealth = await import(pathToFileURL(path.join(CFG, "lib/lane-health.js")).href)

const {
  PROVIDER_OF, AGENT_CLASS, agentPins, loadDenyList, unhealthyProviders, chainFor, resolveDispatch,
  stripJsonc, frontmatterValue,
} = lanes
const { rollup } = laneHealth

let failed = 0
let total = 0
function check(name, ok, detail) {
  total++
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok || !detail ? "" : `  [${detail}]`))
  if (!ok) failed++
}

// ---------------------------------------------------------------- fixtures

const NOW = Date.parse("2026-12-08T06:00:00Z")
const MIN = 60 * 1000
const at = (minsAgo) => new Date(NOW - minsAgo * MIN).toISOString()

// Synthetic policy + catalog: no real state file is read.
const policy = {
  classes: {
    coding: ["freepi/deepseek-v4.1-flash", "deepai-free/deepseek-v4.1-flash", "freellmapi/deepseek-v4-flash"],
    long: ["freepi/particle", "deepai-free/glm-5.3-flash", "freellmapi/nemotron-3.5-lightning"],
    cheap: ["freepi/ling-3.0-flash", "deepai-free/glm-5.3-flash"],
    reasoning: ["deepai-free/claude-haiku-5-5", "freepi/glm-5.3-flash"],
  },
}
const catalog = {
  "freepi/deepseek-v4.1-flash": { provider: "freepi", id: "deepseek-v4.1-flash" },
  "deepai-free/deepseek-v4.1-flash": { provider: "deepai-free", id: "deepseek-v4.1-flash" },
  "freellmapi/deepseek-v4-flash": { provider: "freellmapi", id: "deepseek-v4-flash" },
  // Not in any policy list: the appended tail of a chain.
  "freepi/solar-mini-4": { provider: "freepi", id: "solar-mini-4" },
  "deepai-free/qwen-3.8-flash": { provider: "deepai-free", id: "qwen-3.8-flash" },
  "freellmapi/auto:smart": { provider: "freellmapi", id: "auto:smart" },
}

function stopRecords(lane, minsAgo, count) {
  const out = []
  for (let i = 0; i < count; i++) {
    out.push({ at: at(minsAgo + i), session: `ses_stop_${i}_${minsAgo}`, agent: lane.split("@")[0], lane, type: "child.finish", outcome: "failed", busySeconds: 30 })
  }
  return out
}

// ---------------------------------------------------------------- pins

check("PROVIDER_OF splits on the first slash only", PROVIDER_OF("free-pi-like/x") === "free-pi-like" && PROVIDER_OF("tokenrouter/deepseek/deepseek-v4.1-flash-1017-free") === "tokenrouter" && PROVIDER_OF("freepi/particle#high") === "freepi" && PROVIDER_OF("") === "")

check("AGENT_CLASS maps build/test/verify/criticize and the long/cheap lanes", AGENT_CLASS.build === "coding" && AGENT_CLASS.test === "coding" && AGENT_CLASS.verify === "coding" && AGENT_CLASS.research === "long" && AGENT_CLASS.explore === "long" && AGENT_CLASS["free-long"] === "long" && AGENT_CLASS["free-fast"] === "cheap" && AGENT_CLASS["free-reason"] === "reasoning" && AGENT_CLASS.criticize === "reasoning" && AGENT_CLASS["free-router"] === "coding" && AGENT_CLASS.general === "coding")

// agentPins: temp fixture dir with an agent file, another one, and a JSONC
// config carrying // comments, a block comment, a URL inside a string, a
// trailing comma, and agents.*.model as {providerID, model}.
const PIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-lanes-pins-"))
fs.mkdirSync(path.join(PIN_DIR, "agents"), { recursive: true })
fs.writeFileSync(path.join(PIN_DIR, "agents", "build.md"), [
  "---",
  "description: Implements code. See https://example.com/x // not a comment",
  "model: freepi/deepseek-v4.1-flash",
  "---",
  "",
  "You are Build.",
].join("\n"))
fs.writeFileSync(path.join(PIN_DIR, "agents", "research.md"), [
  "---",
  "description: Read-only researcher.",
  "model: \"freepi/particle\"",
  "---",
  "",
  "body",
].join("\n"))
fs.writeFileSync(path.join(PIN_DIR, "agents", "no-pin.md"), [
  "---",
  "description: inherits the parent model",
  "---",
  "",
  "body",
].join("\n"))
fs.writeFileSync(path.join(PIN_DIR, "opencode.jsonc"), [
  "{",
  '  "$schema": "https://opencode.ai/config.json", // line comment',
  "  /* block comment",
  "     spanning two lines */",
  '  "agents": {',
  '    "free-fast": {',
  '      "model": {',
  '        "providerID": "freepi",',
  '        "model": "ling-3.0-flash",',
  "      },",
  "    },",
  '    "free-router": { "model": { "providerID": "freellmapi", "model": "auto:smart" } },',
  '    "build": { "model": { "providerID": "deepai-free", "model": "deepseek-v4.1-flash" } },',
  "  },",
  "}",
].join("\n"))

const pins = agentPins(PIN_DIR)
check("agentPins parses agents/*.md frontmatter model:", pins.build === "deepai-free/deepseek-v4.1-flash" || pins.research === "freepi/particle", JSON.stringify(pins))
check("agentPins parses JSONC agents.*.model (line + block comments, trailing comma)", pins["free-fast"] === "freepi/ling-3.0-flash" && pins["free-router"] === "freellmapi/auto:smart", JSON.stringify(pins))
check("agentPins: config model overrides the file frontmatter, unpinned agent is absent", pins.build === "deepai-free/deepseek-v4.1-flash" && !("no-pin" in pins), JSON.stringify(pins))
check("stripJsonc keeps a // sequence inside a string and drops real comments", stripJsonc('{"a":"x // y"} // tail') === '{"a":"x // y"} \n')
check("frontmatterValue reads a quoted scalar, and ignores a file without frontmatter", frontmatterValue("---\nmodel: \"freepi/particle\"\n---\n", "model") === "freepi/particle" && frontmatterValue("body only", "model") === null)
try { fs.rmSync(PIN_DIR, { recursive: true, force: true }) } catch {}

// ---------------------------------------------------------------- boundaries

const stopOnly = (lane, minsAgo, count) => rollup(stopRecords(lane, minsAgo, count), NOW)
const seventy = unhealthyProviders(stopOnly("build@freepi/deepseek-v4.1-flash", 70, 2), NOW)
const fifty = unhealthyProviders(stopOnly("build@freepi/deepseek-v4.1-flash", 50, 1), NOW)
check("a stop 70 minutes ago does not make the provider unhealthy", !seventy.has("freepi"), `70min => ${[...seventy].join(",") || "empty"}`)
check("a stop 50 minutes ago does make the provider unhealthy", fifty.has("freepi") && fifty.reasons.freepi.includes("stopped at"), `50min => ${[...fifty].join(",") || "empty"} | ${JSON.stringify(fifty.reasons)}`)

const twoStops = unhealthyProviders(stopOnly("build@freepi/deepseek-v4.1-flash", 20, 2), NOW)
check("two stops in the last hour read as '2 stops' with a reason", twoStops.has("freepi") && /2 stops within the hour/.test(twoStops.reasons.freepi), JSON.stringify(twoStops.reasons))

const rate = rollup([{ at: at(10), session: "ses_429", agent: "free-fast", lane: "free-fast@freepi/ling-3.0-flash", type: "provider.error", errorType: "provider.rate-limit", httpStatus: 429, attempt: null, provider: "freepi", model: "ling-3.0-flash", retryAfterMs: 394000 }], NOW)
const rateSet = unhealthyProviders(rate, NOW)
check("a 429 in the last hour makes the provider unhealthy", rateSet.has("freepi") && /429 at/.test(rateSet.reasons.freepi), JSON.stringify(rateSet.reasons))

const stale = rollup([{ at: at(90), session: "ses_old429", agent: "free-fast", lane: "free-fast@freepi/ling-3.0-flash", type: "provider.error", httpStatus: 429, provider: "freepi", model: "ling-3.0-flash" }], NOW)
check("a 429 90 minutes ago does not (1h window, not 24h)", !unhealthyProviders(stale, NOW).has("freepi"))

// ---------------------------------------------------------------- chainFor

const chain = chainFor("coding", { policy, unhealthy: new Set(["freepi"]), healthOrder: ["deepai-free", "freepi", "freellmapi"], catalog })
const ids = chain.map((c) => c.id)
check("chainFor keeps the policy order first", ids.slice(0, 3).join(",") === policy.classes.coding.join(","), ids.join(","))
check("chainFor appends catalog entries not already listed", ids.includes("deepai-free/qwen-3.8-flash") && ids.includes("freepi/solar-mini-4") && ids.includes("freellmapi/auto:smart"), ids.join(","))
check("chainFor marks unhealthy-provider candidates kept:false and keeps them in the list", chain.filter((c) => c.provider === "freepi").length > 0 && chain.filter((c) => c.provider === "freepi").every((c) => c.kept === false), JSON.stringify(chain.filter((c) => c.provider === "freepi")))
check("chainFor picks the first kept:true (deepai-free, not the dead freepi head)", chain.find((c) => c.kept)?.id === "deepai-free/deepseek-v4.1-flash", JSON.stringify(chain.map((c) => [c.id, c.kept])))
check("chainFor ranks are dense and monotonic", chain.every((c, i) => c.rank === i))

// ---------------------------------------------------------------- resolve

const healthy = new Set()
const dead = new Set(["freepi"])
dead.reasons = { freepi: "2 stops within the hour; 429 at 05:07Z" }

// pin healthy -> source "pin", model unchanged
const pinnedOk = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", taskClass: "coding", unhealthy: healthy, policy, catalog })
check("healthy pin => source pin, model untouched", pinnedOk.source === "pin" && pinnedOk.model === "freepi/deepseek-v4.1-flash" && pinnedOk.from === null, JSON.stringify(pinnedOk))

// explicit model on a healthy provider -> "explicit", unchanged
const explicitOk = resolveDispatch({ agent: "build", requestedModel: "freellmapi/auto:smart", pin: "freepi/deepseek-v4.1-flash", taskClass: "coding", unhealthy: dead, policy, catalog })
check("explicit model on a healthy provider => source explicit, untouched", explicitOk.source === "explicit" && explicitOk.model === "freellmapi/auto:smart" && explicitOk.from === null, JSON.stringify(explicitOk))

// pin provider unhealthy -> "fallback" + first healthy chain entry
const fell = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", taskClass: "coding", unhealthy: dead, policy, catalog })
check("unhealthy pin => source fallback to the first healthy candidate", fell.source === "fallback" && fell.model === "deepai-free/deepseek-v4.1-flash" && fell.from === "freepi/deepseek-v4.1-flash", JSON.stringify(fell))
check("fallback carries the provider reason", /2 stops within the hour/.test(String(fell.reason)) && /429/.test(String(fell.reason)), String(fell.reason))

const longFallback = resolveDispatch({ agent: "research", pin: "freepi/particle", unhealthy: dead, policy, catalog })
check("agent without an explicit taskClass uses AGENT_CLASS: research => long", longFallback.model === "deepai-free/glm-5.3-flash" && longFallback.source === "fallback", JSON.stringify(longFallback))

// explicit model on an unhealthy provider -> "explicit-replaced"
const replaced = resolveDispatch({ agent: "build", requestedModel: "freepi/deepseek-v4.1-flash", pin: "freepi/deepseek-v4.1-flash", taskClass: "coding", unhealthy: dead, policy, catalog })
check("explicit model on an unhealthy provider => explicit-replaced", replaced.source === "explicit-replaced" && replaced.model === "deepai-free/deepseek-v4.1-flash" && replaced.from === "freepi/deepseek-v4.1-flash", JSON.stringify(replaced))
check("explicit-replaced never returns the requested dead model", replaced.model !== "freepi/deepseek-v4.1-flash")

// everything unhealthy -> "none", model null
const everything = new Set(["freepi", "deepai-free", "freellmapi"])
everything.reasons = { freepi: "2 stops within the hour" }
const none = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", taskClass: "coding", unhealthy: everything, policy, catalog })
check("everything unhealthy => source none and model null (never invented)", none.source === "none" && none.model === null && none.from === "freepi/deepseek-v4.1-flash", JSON.stringify(none))
const noneExplicit = resolveDispatch({ agent: "build", requestedModel: "freepi/particle", unhealthy: everything, policy, catalog })
check("everything unhealthy with an explicit model => source none, model null", noneExplicit.source === "none" && noneExplicit.model === null, JSON.stringify(noneExplicit))

// explicit healthy model on an unhealthy pin must NOT be touched
const keepExplicit = resolveDispatch({ agent: "build", requestedModel: "deepai-free/qwen-3.8-flash", pin: "freepi/particle", unhealthy: dead, policy, catalog })
check("a healthy explicit model survives even when the pin is dead", keepExplicit.source === "explicit" && keepExplicit.model === "deepai-free/qwen-3.8-flash", JSON.stringify(keepExplicit))

// ---------------------------------------------------------------- deny list

// The real deny file shape, in a temp dir: state/lane/deny-providers.json.
// `NOW` is the fixed clock, so expiry is deterministic.
const DENY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-lanes-deny-"))
const DENY_LANE = path.join(DENY_DIR, "state", "lane")
fs.mkdirSync(DENY_LANE, { recursive: true })
const DENY_FILE = path.join(DENY_LANE, "deny-providers.json")
const writeDeny = (doc) => fs.writeFileSync(DENY_FILE, typeof doc === "string" ? doc : JSON.stringify(doc))
const emptyRoll = rollup([], NOW)

check("loadDenyList: a missing file is an empty Set, never a throw", loadDenyList(DENY_DIR, NOW) instanceof Set && loadDenyList(DENY_DIR, NOW).size === 0)

writeDeny({ providers: ["freepi"], until: "2026-12-09T00:00:00Z", reason: "free-pi 429 all day 2026-12-08" })
const denyToday = loadDenyList(DENY_DIR, NOW)
const deniedNoEvents = unhealthyProviders(emptyRoll, NOW, { deny: denyToday })
check("deny: a denied provider is unhealthy with zero 429 events in the rollup", deniedNoEvents.has("freepi") && /free-pi/.test(deniedNoEvents.reasons.freepi), JSON.stringify([...deniedNoEvents]) + " | " + JSON.stringify(deniedNoEvents.reasons))
const deniedFallback = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", unhealthy: deniedNoEvents, policy, catalog })
check("deny: a pin on a denied provider resolves to fallback, not the pin", deniedFallback.source === "fallback" && deniedFallback.model === "deepai-free/deepseek-v4.1-flash" && deniedFallback.from === "freepi/deepseek-v4.1-flash", JSON.stringify(deniedFallback))
check("deny: the switch reason names free-pi and the deny", /freepi|free-pi/i.test(String(deniedFallback.reason)) && /denied/.test(String(deniedFallback.reason)), String(deniedFallback.reason))

writeDeny({ providers: ["freepi"], until: at(1), reason: "expired" })
const denyExpired = loadDenyList(DENY_DIR, NOW)
const expiredHealth = unhealthyProviders(emptyRoll, NOW, { deny: denyExpired })
const expiredPin = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", unhealthy: expiredHealth, policy, catalog })
check("deny: an `until` one minute ago is expired - provider healthy, pin honoured", denyExpired.size === 0 && !expiredHealth.has("freepi") && expiredPin.source === "pin" && expiredPin.model === "freepi/deepseek-v4.1-flash", JSON.stringify({ deny: [...denyExpired], expiredPin }))

writeDeny({ providers: ["freepi"], until: null, reason: "manual hold" })
const denyNoExpiry = loadDenyList(DENY_DIR, NOW)
check("deny: `until` null denies with no expiry", denyNoExpiry.has("freepi") && /manual hold/.test(denyNoExpiry.reasons.freepi), JSON.stringify(denyNoExpiry.reasons))

writeDeny("{ this is not json")
const denyMalformed = loadDenyList(DENY_DIR, NOW)
const malformedPin = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", unhealthy: unhealthyProviders(emptyRoll, NOW, { deny: denyMalformed }), policy, catalog })
check("deny: malformed JSON is an empty Set, no throw, pin honoured", denyMalformed.size === 0 && malformedPin.source === "pin" && malformedPin.model === "freepi/deepseek-v4.1-flash", JSON.stringify(malformedPin))

writeDeny({ providers: ["  FreePi  ", "DEEPAI-FREE"], until: "2026-12-09T00:00:00Z", reason: "case test" })
const denyNormalized = loadDenyList(DENY_DIR, NOW)
check("deny: provider ids are trimmed and lowercased", denyNormalized.has("freepi") && denyNormalized.has("deepai-free") && denyNormalized.size === 2, JSON.stringify([...denyNormalized]))

const allProviders = [...new Set(Object.values(catalog).map((m) => m.provider))]
const denyEverything = new Set(allProviders)
denyEverything.reasons = Object.fromEntries(allProviders.map((p) => [p, `${p} denied for the test`]))
const allDenied = resolveDispatch({ agent: "build", pin: "freepi/deepseek-v4.1-flash", unhealthy: new Set(), deny: denyEverything, policy, catalog })
check("deny: every candidate denied => source none, model null", allDenied.source === "none" && allDenied.model === null, JSON.stringify(allDenied))

const explicitDenied = resolveDispatch({ agent: "build", requestedModel: "freepi/deepseek-v4.1-flash", pin: "opencode/subq-savant-1.4-free", deny: denyToday, policy, catalog })
check("deny: an explicit freepi model is explicit-replaced, never honoured", explicitDenied.source === "explicit-replaced" && explicitDenied.model !== "freepi/deepseek-v4.1-flash" && PROVIDER_OF(explicitDenied.model) !== "freepi", JSON.stringify(explicitDenied))

try { fs.rmSync(DENY_DIR, { recursive: true, force: true }) } catch {}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed")
console.log(`total: ${total} checks, ${failed} failed`)
process.exit(failed ? 1 : 0)
