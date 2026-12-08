import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { evaluate, loadCases } from "../lib/eval-predicate.js"

// Eval corpus runner. The corpus in tests/eval is mined from real session
// history (scripts/eval_mine.py) and checked by predicates that are pure JSON:
// no model is ever called, no shell runs, no network is touched.

const GLOBAL_CONFIG = process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), ".config/opencode")
const EVAL_DIR = path.join(GLOBAL_CONFIG, "tests", "eval")
const MANIFEST = path.join(EVAL_DIR, "manifest.json")
const DOMAINS = ["shellpatch", "search", "browser", "media"]

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return fallback }
}

function loadManifest() { return readJson(MANIFEST, null) }

function loadDomainCases(domain) {
  const loaded = loadCases(EVAL_DIR, domain)
  return loaded
}

function findCase(domains, caseId) {
  for (const domain of domains) {
    const { cases } = loadDomainCases(domain)
    const found = cases.find((c) => c.id === caseId)
    if (found) return found
  }
  return null
}

function noHistory(domain, entry) {
  return {
    ok: true, domain, cases: 0, passed: 0, failed: 0, note: "insufficient_history",
    ...(entry || {}),
  }
}

function runEval(input) {
  const manifest = loadManifest()
  if (!manifest) return { ok: false, error: "NO_MANIFEST", message: "tests/eval/manifest.json missing; run python scripts/eval_mine.py" }

  const domain = input.domain
  const caseId = input.caseId
  const trace = input.trace

  if (domain && !DOMAINS.includes(domain)) return { ok: false, error: "UNKNOWN_DOMAIN", domain }

  // Model-free checker: evaluate a supplied trace against one case's predicate.
  if (trace !== undefined) {
    if (!caseId) return { ok: false, error: "CASE_ID_REQUIRED", message: "pass caseId with trace" }
    const searched = domain ? [domain] : DOMAINS
    const found = findCase(searched, caseId)
    if (!found) return { ok: false, error: "CASE_NOT_FOUND", caseId, domain: domain || "all" }
    const result = evaluate(found.predicate, trace, found.outcome)
    return { ok: true, domain: found.domain, caseId: found.id, pass: result.pass, failures: result.failures }
  }

  // Stored-trace evaluation: every case in the domain (or all domains).
  const domains = domain ? [domain] : DOMAINS
  let cases = 0, passed = 0, failed = 0
  const failures = []
  const perDomain = {}

  for (const d of domains) {
    const entry = (manifest.domains || {})[d]
    if (!entry || !entry.cases) {
      perDomain[d] = noHistory(d, entry)
      continue
    }
    const { cases: loaded, errors } = loadDomainCases(d)
    let dp = 0, df = 0
    for (const c of loaded) {
      const result = evaluate(c.predicate, c.tools, c.outcome)
      if (result.pass) { dp++ } else { df++; failures.push({ id: c.id, reasons: result.failures }) }
    }
    cases += loaded.length
    passed += dp
    failed += df
    perDomain[d] = { ok: true, domain: d, cases: loaded.length, passed: dp, failed: df, loadErrors: errors.length }
  }

  if (domain) {
    const result = perDomain[domain]
    return { ...result, manifest: { generatedAt: manifest.generatedAt, totalToolParts: manifest.totalToolParts, domain: manifest.domains?.[domain] } }
  }
  return {
    ok: true, domain: "all", cases, passed, failed, failures,
    domains: perDomain,
    manifest: { generatedAt: manifest.generatedAt, totalToolParts: manifest.totalToolParts, domains: manifest.domains },
  }
}

export default {
  id: "kraken-eval",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "eval_run",
        description: "Run the mined eval corpus in tests/eval with model-free predicates. Without trace: evaluates every stored case in a domain (or all domains). With caseId+trace: checks one supplied trace [{name,status}] against that case's predicate. Never calls a model, runs a shell command, or touches the network.",
        input: {
          type: "object",
          properties: {
            domain: { type: "string", enum: DOMAINS },
            caseId: { type: "string" },
            trace: {
              type: "array",
              items: {
                type: "object",
                properties: { name: { type: "string" }, status: { type: "string" } },
                required: ["name", "status"],
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => ({ content: JSON.stringify(runEval(input)) }),
      })
    })
  },
}
