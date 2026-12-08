import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { evaluate, loadCases } from "../lib/eval-predicate.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EVAL_DIR = path.join(HERE, "eval")
const manifest = JSON.parse(fs.readFileSync(path.join(EVAL_DIR, "manifest.json"), "utf8"))

let pass = 0
let fail = 0
function check(name, ok, detail = "") {
  if (ok) { pass++; console.log(`PASS ${name}${detail ? ` -- ${detail}` : ""}`) }
  else { fail++; console.log(`FAIL ${name}${detail ? ` -- ${detail}` : ""}`) }
}

function checkTarget(domain) {
  const n = manifest.domains[domain].cases
  if (n === 20) return check(`${domain} cases === 20`, true)
  if (n < 20) {
    console.log(`SHORT ${domain}: only ${n} real cases (< 20), candidate prompts ${manifest.domains[domain].prompts} -- not padded`)
    return check(`${domain} case count reported honestly (${n})`, n === manifest.domains[domain].written)
  }
  return check(`${domain} cases <= 20`, false, `got ${n}`)
}

checkTarget("shellpatch")
checkTarget("search")
check("browser cases === 0", manifest.domains.browser.cases === 0)
check("media cases === 0", manifest.domains.media.cases === 0)

const measuredTotal = Number(manifest.totalToolParts).toLocaleString("en-US")
for (const domain of ["browser", "media"]) {
  const reason = String(manifest.domains[domain].reason || "")
  check(`${domain} reason mentions ${measuredTotal} tool parts`, reason.includes("tool parts") && reason.includes(measuredTotal), reason)
}
if (measuredTotal !== "21,283") console.log(`note: brief said 21,283 tool parts; live DB measured ${measuredTotal}`)

let total = 0
let passed = 0
let failed = 0
const failures = []
for (const domain of ["shellpatch", "search", "browser", "media"]) {
  const { cases, errors } = loadCases(EVAL_DIR, domain)
  check(`${domain} JSONL parsed cleanly`, errors.length === 0, errors.length ? JSON.stringify(errors[0]) : `${cases.length} cases`)
  for (const c of cases) {
    const result = evaluate(c.predicate, c.tools, c.outcome)
    total++
    if (result.pass) passed++
    else { failed++; failures.push({ id: c.id, domain, reasons: result.failures }) }
  }
}
check("all real cases pass stored-trace evaluation", failed === 0 && passed === total, `${passed}/${total} passed, failed ${failed}`)
if (failures.length) console.log(JSON.stringify(failures.slice(0, 5), null, 2))

const { cases: shellCases } = loadCases(EVAL_DIR, "shellpatch")
const subject = shellCases.find((c) => c.outcome === "succeeded") || shellCases[0]
const dropped = evaluate(subject.predicate, [], subject.outcome)
check("negative control: dropped tools fails on anyTool",
  !dropped.pass && dropped.failures.some((f) => f.startsWith("anyTool")),
  dropped.failures.join("; "))
const wrongOutcome = evaluate(subject.predicate, subject.tools, "failed")
check("negative control: changed outcome fails on outcome",
  subject.outcome !== "failed" && !wrongOutcome.pass && wrongOutcome.failures.some((f) => f.startsWith("outcome")),
  wrongOutcome.failures.join("; "))

console.log(`\n${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
