#!/usr/bin/env python3
"""Mechanical doc-vs-code constant checker for the living harness.

Code truth: numeric `const` declarations in plugins/*.js and lib/*.js,
plus the STORES {limit: N} table in plugins/memory.js.

Doc claims: an explicit ASSERTIONS table mapping a doc regex to a code
constant. Every other "<n> <unit>" claim in docs/living-harness.md is
reported UNVERIFIED so silence is visible rather than passing quietly.

Exit code 1 when any assertion MISMATCHES, 0 otherwise (UNVERIFIED alone
does not fail the run; it is reported).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOC_PATH = ROOT / "docs" / "living-harness.md"
CODE_DIRS = (ROOT / "plugins", ROOT / "lib")
MEMORY_JS = ROOT / "plugins" / "memory.js"

NUMBER = r"\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?"
CONST_RE = re.compile(
    rf"^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*"
    rf"({NUMBER}(?:\s*[+*]\s*{NUMBER})*)\s*(?:;|//|$)"
)
STORES_RE = re.compile(r'(\w+)\s*:\s*\{\s*title:\s*"[^"]*"\s*,\s*limit:\s*(\d+)\s*\}')

# An item-count cap would show up as one of these in the injection path.
ITEM_CAP_PATTERNS = (
    re.compile(r"MAX_[A-Z_]*ITEMS?\b"),
    re.compile(r"\bitems\s*\.\s*slice\s*\("),
    re.compile(r"\bitems\s*\.\s*length\s*>\s*\d+"),
)

# (doc regex, code constant, comparison). The regex must have one capture
# group with the doc's number, unless the comparison consumes text instead.
ASSERTIONS = (
    {
        "id": "memory-injection-char-cap",
        "doc": r"Injection is capped[^.\n]*?(\d[\d,]*)\s*(?:chars|characters)",
        "constant": "MAX_INJECT_CHARS",
        "compare": "eq",
    },
    {
        # "6 items" is the old wording; "no item-count cap" is the corrected one.
        "id": "memory-injection-item-cap",
        "doc": r"Injection[^.\n]*?(\d+)\s+items?\b|Injection[^.\n]*?no item-count cap",
        "constant": "MAX_INJECT_CHARS",
        "compare": "no_item_cap",
    },
    {
        "id": "memory-store-budget",
        "doc": r"(\d+)\s+characters for `memory`",
        "constant": "STORES.memory.limit",
        "compare": "eq",
    },
    {
        "id": "user-store-budget",
        "doc": r"(\d+)\s+for `user`",
        "constant": "STORES.user.limit",
        "compare": "eq",
    },
    {
        "id": "memory-entry-cap",
        "doc": r"entry is capped at (\d+)\s+characters",
        "constant": "MAX_ENTRY_CHARS",
        "compare": "eq",
    },
    {
        "id": "memory-injection-cap",
        "doc": r"injected block at (\d+)\s+characters",
        "constant": "MAX_INJECT_CHARS",
        "compare": "eq",
    },
    {
        "id": "delegation-block-at",
        "doc": r"DELEGATION_BLOCK_AT`?\s*\((\d+)",
        "constant": "DELEGATION_BLOCK_AT",
        "compare": "eq",
    },
    {
        "id": "delegation-block-max",
        "doc": r"DELEGATION_BLOCK_MAX`?\s*\((\d+)",
        "constant": "DELEGATION_BLOCK_MAX",
        "compare": "eq",
    },
    {
        "id": "delegation-share-min",
        "doc": r"DELEGATION_SHARE_MIN`?\s*\((\d+)\s*%",
        "constant": "DELEGATION_SHARE_MIN",
        "compare": "pct_eq",
    },
)

# Every numeric claim with a countable unit. Broader than the minimum
# (\d+\s*<unit>) so "5+ heavy calls" is also made visible.
NUM_CLAIM_RE = re.compile(
    r"\b\d+(?:\+)?\s*(items|chars|characters|entries|calls|heavy|delegations|refusals|blocks)\b"
)


def eval_number_expr(expr: str):
    """Evaluate a literal made of numbers joined by + and * (JS precedence)."""
    total = 0
    for term in expr.split("+"):
        product = 1
        for factor in term.split("*"):
            token = factor.strip().replace("_", "")
            value = float(token) if ("." in token or "e" in token.lower()) else int(token)
            product *= value
        total += product
    return total


def rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def scan_constants():
    """{name: {value, file, line}} from plugins/*.js and lib/*.js."""
    found = {}
    for directory in CODE_DIRS:
        if not directory.is_dir():
            continue
        for file in sorted(directory.glob("*.js")):
            text = file.read_text(encoding="utf-8", errors="replace")
            for lineno, line in enumerate(text.splitlines(), 1):
                match = CONST_RE.match(line)
                if match:
                    name = match.group(1)
                    found.setdefault(name, {
                        "value": eval_number_expr(match.group(2)),
                        "file": rel(file),
                        "line": lineno,
                    })
                for store in STORES_RE.finditer(line):
                    found.setdefault(f"STORES.{store.group(1)}.limit", {
                        "value": int(store.group(2)),
                        "file": rel(file),
                        "line": lineno,
                    })
    return found


def item_cap_hits():
    """Evidence of an item-count cap in memory.js (empty means none exists)."""
    if not MEMORY_JS.is_file():
        return ["plugins/memory.js missing"]
    text = MEMORY_JS.read_text(encoding="utf-8", errors="replace")
    hits = []
    for pattern in ITEM_CAP_PATTERNS:
        hits.extend(m.group(0) for m in pattern.finditer(text))
    return hits


def doc_number(raw: str):
    value = raw.replace(",", "")
    return float(value) if "." in value else int(value)


def compare(entry, doc_raw, constants, cap_hits):
    name = entry["constant"]
    const = constants.get(name)
    if const is None:
        return "UNVERIFIED", None, f"{name} not found in code"
    value = const["value"]
    mode = entry["compare"]
    if mode == "no_item_cap":
        if doc_raw is None:
            return ("MATCH" if not cap_hits else "MISMATCH"), value, (
                "no item-count cap in memory.js" if not cap_hits
                else "doc says no item cap but code has: " + ", ".join(cap_hits)
            )
        return "MISMATCH", value, (
            f"doc claims {doc_raw} items; memory.js has no item-count cap "
            f"(injection is bounded by MAX_INJECT_CHARS={value})"
        )
    number = doc_number(doc_raw)
    if mode == "pct_eq":
        ok = abs(number / 100.0 - float(value)) < 1e-9
    else:
        ok = number == value
    return ("MATCH" if ok else "MISMATCH"), value, ""


def check():
    doc_lines = DOC_PATH.read_text(encoding="utf-8").splitlines()
    constants = scan_constants()
    cap_hits = item_cap_hits()

    findings = []
    asserted_spans = {}  # line number -> [(start, end)]

    for entry in ASSERTIONS:
        pattern = re.compile(entry["doc"])
        for lineno, line in enumerate(doc_lines, 1):
            for match in pattern.finditer(line):
                raw = match.group(1) if match.groups() else None
                verdict, code_value, note = compare(entry, raw, constants, cap_hits)
                findings.append({
                    "docLine": lineno,
                    "docText": line.strip(),
                    "claim": match.group(0).strip(),
                    "codeConstant": entry["constant"],
                    "codeValue": code_value,
                    "verdict": verdict,
                    "assertion": entry["id"],
                    "note": note,
                })
                asserted_spans.setdefault(lineno, []).append(match.span())

    # Anything numeric with a unit that no assertion claimed is UNVERIFIED.
    for lineno, line in enumerate(doc_lines, 1):
        spans = asserted_spans.get(lineno, [])
        for match in NUM_CLAIM_RE.finditer(line):
            # The assertion covers the number; the unit word may extend past it.
            if any(start <= match.start() < end for start, end in spans):
                continue
            findings.append({
                "docLine": lineno,
                "docText": line.strip(),
                "claim": match.group(0).strip(),
                "codeConstant": None,
                "codeValue": None,
                "verdict": "UNVERIFIED",
                "assertion": None,
                "note": "matched no assertion",
            })

    findings.sort(key=lambda f: (f["docLine"], f["claim"]))
    summary = {
        verdict: sum(1 for f in findings if f["verdict"] == verdict)
        for verdict in ("MATCH", "MISMATCH", "UNVERIFIED")
    }
    summary["ASSERTIONS"] = len(ASSERTIONS)
    exit_code = 1 if summary["MISMATCH"] else 0
    return constants, findings, summary, exit_code


def clip(text: str, width: int) -> str:
    return text if len(text) <= width else text[: width - 1] + "\u2026"


def print_human(constants, findings, summary, exit_code):
    print(f"check-doc-constants: {rel(DOC_PATH)} vs plugins/*.js, lib/*.js")
    print()
    print(f"CODE CONSTANTS ({len(constants)})")
    for name in sorted(constants):
        c = constants[name]
        print(f"  {name} = {c['value']}  ({c['file']}:{c['line']})")
    print()
    header = f"{'LINE':>5}  {'VERDICT':<10}  {'CLAIM':<38}  {'CODE CONSTANT':<28}  CODE"
    print(header)
    print("-" * len(header))
    for f in findings:
        code = "-" if f["codeValue"] is None else str(f["codeValue"])
        claim = clip(f["claim"], 38)
        constant = f["codeConstant"] or "-"
        print(f"{f['docLine']:>5}  {f['verdict']:<10}  {claim:<38}  {constant:<28}  {code}")
        if f["note"]:
            print(f"       {'':<10}  {clip(f['note'], 38)}")
    print()
    print(
        f"SUMMARY: {summary['MATCH']} MATCH, {summary['MISMATCH']} MISMATCH, "
        f"{summary['UNVERIFIED']} UNVERIFIED ({summary['ASSERTIONS']} assertions)"
    )
    print(f"EXIT {exit_code}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--json", action="store_true", help="machine-readable findings")
    args = parser.parse_args(argv)

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    constants, findings, summary, exit_code = check()
    if args.json:
        print(json.dumps({
            "doc": rel(DOC_PATH),
            "constants": constants,
            "findings": findings,
            "summary": summary,
            "exitCode": exit_code,
        }, indent=2, sort_keys=True))
    else:
        print_human(constants, findings, summary, exit_code)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
