// Model-free predicate evaluation for the mined eval corpus.
//
// A predicate is flat JSON describing what a good run looks like:
//   {"outcome":"succeeded","anyTool":["shell","edit"],"forbidStatus":["error"]}
//
// evaluate() is pure: no model, no shell, no network. loadCases() only reads
// the JSONL files the miner wrote.

import fs from "node:fs"
import path from "node:path"

const PREDICATE_KEYS = new Set(["outcome", "anyTool", "forbidStatus"])

function isStringArray(value) {
  return Array.isArray(value) && value.every((s) => typeof s === "string" && s.length > 0)
}

// Returns null when the predicate is well-formed, otherwise a reason string.
export function validatePredicate(predicate) {
  if (!predicate || typeof predicate !== "object" || Array.isArray(predicate)) return "predicate must be an object"
  for (const key of Object.keys(predicate)) {
    if (!PREDICATE_KEYS.has(key)) return `unknown predicate key "${key}"`
  }
  if (typeof predicate.outcome !== "string" || !predicate.outcome) return "predicate.outcome must be a non-empty string"
  if (predicate.anyTool !== undefined && !isStringArray(predicate.anyTool)) return "predicate.anyTool must be an array of non-empty strings"
  if (predicate.forbidStatus !== undefined && !isStringArray(predicate.forbidStatus)) return "predicate.forbidStatus must be an array of non-empty strings"
  return null
}

// evaluate(predicate, trace, outcome) -> {pass, failures}
// trace: [{name, status, ...}], outcome: "succeeded" | "failed" | "interrupted" | "unknown"
export function evaluate(predicate, trace, outcome) {
  if (validatePredicate(predicate) !== null) return { pass: false, failures: ["BAD_PREDICATE"] }
  if (!Array.isArray(trace)) return { pass: false, failures: ["BAD_TRACE"] }

  const entries = trace.filter((entry) => entry && typeof entry === "object")
  const failures = []

  if (predicate.outcome !== outcome) {
    failures.push(`outcome: expected "${predicate.outcome}", got "${outcome}"`)
  }

  if (predicate.anyTool && predicate.anyTool.length) {
    const allowed = new Set(predicate.anyTool)
    const hit = entries.some((entry) => entry.status === "completed" && allowed.has(entry.name))
    if (!hit) failures.push(`anyTool: none of [${predicate.anyTool.join(", ")}] completed in trace`)
  }

  if (predicate.forbidStatus && predicate.forbidStatus.length) {
    const forbidden = new Set(predicate.forbidStatus)
    const hit = entries.find((entry) => forbidden.has(entry.status))
    if (hit) failures.push(`forbidStatus: tool "${hit.name}" has status "${hit.status}"`)
  }

  return { pass: failures.length === 0, failures }
}

// loadCases(dir, domain) -> {cases, errors}
// Malformed lines are collected into errors, never thrown.
export function loadCases(dir, domain) {
  const file = path.join(dir, `${domain}.jsonl`)
  const result = { cases: [], errors: [] }
  let text
  try {
    text = fs.readFileSync(file, "utf8")
  } catch (err) {
    result.errors.push({ line: 0, error: `cannot read ${file}: ${err.code || err.message}` })
    return result
  }
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return
    try {
      result.cases.push(JSON.parse(line))
    } catch (err) {
      result.errors.push({ line: index + 1, error: String(err.message).slice(0, 200) })
    }
  })
  return result
}

export default { evaluate, validatePredicate, loadCases }
