#!/usr/bin/env python3
"""Mine a real eval corpus from OpenCode session history.

No invented data: every case is a real user prompt with a bounded tool trace
read from opencode.db (opened read-only). Domains with fewer than 20 real
cases get 0 written cases plus a recorded count and reason.

Case unit: one user message with text.strip() length > 15. A prompt belongs to a
domain when its bounded trace has at least one completed matching tool (an
errored-only tool can never satisfy the anyTool predicate).
Trace bound: tool parts in the same session with
  prompt.time_created <= part.time_created < next user message.time_created
  (or session end).
Outcome: outcome of the last idle message in the prompt's turn (bounded like the
  tools), else "unknown" -- measured: 220/711 prompts have no idle in their own
  turn, and an unbounded lookup would mislabel them with a later turn's outcome.
Sampling: deterministic, evenly spaced across time, target 20 per domain,
  succeeding (and error-free) cases preferred, at most 5 non-succeeded.

Outputs tests/eval/<domain>.jsonl (UTF-8, LF) and tests/eval/manifest.json.
"""

import datetime
import hashlib
import json
import sqlite3
from bisect import bisect_right
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = Path.home() / ".local" / "share" / "opencode" / "opencode.db"
OUT_DIR = ROOT / "tests" / "eval"
TARGET = 20
MAX_NON_SUCCEEDED = 5
PROMPT_MIN_CHARS = 15
PROMPT_MAX_CHARS = 4000

TOOL_MATCHERS = {
    "shellpatch": lambda name: name in {"shell", "bash", "edit", "write", "patch"},
    "search": lambda name: name in {"webfetch", "websearch", "search"} or name.startswith("searxng"),
    "browser": lambda name: name in {
        "browse", "navigate", "snapshot", "screenshot", "click", "fill", "type",
        "scroll", "press", "hover", "drag", "tabs", "eval",
    },
    "media": lambda name: name in {
        "freellmapi_image", "freellmapi_video", "freellmapi_speech",
        "generate_image", "generate_video", "transcribe",
    },
}

# anyTool lists used in predicates (flat JSON, model-free).
PREDICATE_TOOLS = {
    "shellpatch": ["shell", "edit", "write", "patch", "bash"],
    "search": ["webfetch", "websearch", "search", "searxng_search"],
    "browser": ["browse", "navigate", "snapshot", "screenshot", "click", "fill", "type",
                "scroll", "press", "hover", "drag", "tabs", "eval"],
    "media": ["freellmapi_image", "freellmapi_video", "freellmapi_speech",
              "generate_image", "generate_video", "transcribe"],
}

# Figures from the task brief, printed only to show a measured difference.
REFERENCE_PROMPTS = {"shellpatch": 608, "search": 272, "browser": 0, "media": 0}
REFERENCE_TOOL_PARTS = 21283


def iso(ms):
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def digest(value):
    if value is None:
        return None
    text = json.dumps(value, ensure_ascii=False, sort_keys=True)
    return text[:160]


def evenly(items, count):
    """Deterministic, evenly spaced selection across an ordered list."""
    if count <= 0 or not items:
        return []
    if count >= len(items):
        return list(items)
    if count == 1:
        return [items[0]]
    n = len(items)
    return [items[round(i * (n - 1) / (count - 1))] for i in range(count)]


def sample_cases(candidates):
    """Prefer succeeded and error-free, cap non-succeeded at MAX_NON_SUCCEEDED."""
    clean = [c for c in candidates if c["outcome"] == "succeeded" and c["_hasError"] is False]
    succeeded = [c for c in candidates if c["outcome"] == "succeeded" and c["_hasError"] is True]
    other = [c for c in candidates if c["outcome"] != "succeeded"]
    picked = evenly(clean, TARGET)
    if len(picked) < TARGET:
        picked += evenly(succeeded, TARGET - len(picked))
    if len(picked) < TARGET:
        picked += evenly(other, min(MAX_NON_SUCCEEDED, TARGET - len(picked)))
    picked.sort(key=lambda c: c["_promptAt"])
    return picked


def load_history(con):
    con.execute("BEGIN")
    messages = con.execute(
        "select session_id, type, seq, time_created, data from session_message "
        "order by session_id, time_created, seq"
    ).fetchall()
    parts = con.execute(
        "select session_id, ordinal, time_created, data from session_part "
        "where type = 'tool' order by session_id, time_created, ordinal"
    ).fetchall()
    con.execute("COMMIT")
    return messages, parts


def main():
    if not DB.exists():
        raise SystemExit(f"DB unreadable: {DB} does not exist")
    con = sqlite3.connect(f"file:{DB.as_posix()}?mode=ro", uri=True)

    messages, parts = load_history(con)

    prompts_by_session = {}
    idles_by_session = {}
    for session_id, kind, seq, time_created, data in messages:
        if kind == "user":
            try:
                text = json.loads(data).get("text") or ""
            except (ValueError, AttributeError):
                continue
            if len(text.strip()) <= PROMPT_MIN_CHARS:
                continue
            prompts_by_session.setdefault(session_id, []).append(
                {"time": time_created, "text": text})
        elif kind == "idle":
            try:
                outcome = json.loads(data).get("outcome") or "unknown"
            except (ValueError, AttributeError):
                outcome = "unknown"
            idles_by_session.setdefault(session_id, []).append((time_created, outcome))

    tools_by_session = {}
    total_tool_parts = 0
    for session_id, ordinal, time_created, data in parts:
        total_tool_parts += 1
        try:
            payload = json.loads(data)
        except ValueError:
            continue
        state = payload.get("state") or {}
        tools_by_session.setdefault(session_id, []).append({
            "time": time_created,
            "name": payload.get("name") or "unknown",
            "status": state.get("status") or "unknown",
            "input": digest(state.get("input")) if "input" in state else None,
        })

    cases_by_domain = {d: [] for d in TOOL_MATCHERS}
    stats = {}
    for domain in TOOL_MATCHERS:
        matcher = TOOL_MATCHERS[domain]
        prompts = 0
        sessions = set()
        for session_id, session_prompts in prompts_by_session.items():
            session_prompts.sort(key=lambda p: p["time"])
            prompt_times = [p["time"] for p in session_prompts]
            idles = sorted(idles_by_session.get(session_id, []))
            session_tools = sorted(tools_by_session.get(session_id, []), key=lambda t: (t["time"], t["name"]))

            # Bound each tool part to the latest prompt at or before it.
            bounded = [[] for _ in session_prompts]
            for tool in session_tools:
                index = bisect_right(prompt_times, tool["time"]) - 1
                if index >= 0:
                    bounded[index].append(tool)

            for index, prompt in enumerate(session_prompts):
                trace = bounded[index]
                if not any(matcher(t["name"]) and t["status"] == "completed" for t in trace):
                    continue
                prompts += 1
                sessions.add(session_id)

                end = prompt_times[index + 1] if index + 1 < len(prompt_times) else float("inf")
                turn_idles = [o for t, o in idles if prompt["time"] <= t < end]
                outcome = turn_idles[-1] if turn_idles else "unknown"

                text = prompt["text"]
                truncated = len(text) > PROMPT_MAX_CHARS
                if truncated:
                    text = text[:PROMPT_MAX_CHARS]
                case = {
                    "id": hashlib.sha1(
                        (session_id + str(prompt["time"]) + prompt["text"]).encode("utf-8")
                    ).hexdigest()[:12],
                    "domain": domain,
                    "sessionID": session_id,
                    "prompt": text,
                    "promptAt": iso(prompt["time"]),
                    "outcome": outcome,
                    "tools": [
                        {"name": t["name"], "status": t["status"], "at": t["time"],
                         **({"input": t["input"]} if t["input"] is not None else {})}
                        for t in trace
                    ],
                    "predicate": {
                        "outcome": outcome,
                        "anyTool": PREDICATE_TOOLS[domain],
                        "forbidStatus": [] if any(t["status"] == "error" for t in trace) else ["error"],
                    },
                }
                if truncated:
                    case["promptTruncated"] = True
                case["_promptAt"] = prompt["time"]
                case["_hasError"] = any(t["status"] == "error" for t in trace)
                cases_by_domain[domain].append(case)

        stats[domain] = {"prompts": prompts, "sessions": len(sessions)}

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest = {
        "generatedAt": iso(int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)),
        "db": str(DB),
        "totalToolParts": total_tool_parts,
        "domains": {},
    }

    for domain, candidates in cases_by_domain.items():
        sampled = sample_cases(candidates)
        # No invented data: fewer than TARGET real cases means an empty file.
        if len(candidates) < TARGET:
            sampled = []
        cases = []
        for case in sampled:
            clean = {k: v for k, v in case.items() if not k.startswith("_")}
            cases.append(clean)
        path = OUT_DIR / f"{domain}.jsonl"
        with path.open("w", encoding="utf-8", newline="\n") as handle:
            for case in cases:
                handle.write(json.dumps(case, ensure_ascii=False) + "\n")
        entry = {
            "prompts": stats[domain]["prompts"],
            "sessions": stats[domain]["sessions"],
            "cases": len(cases),
            "written": len(cases),
        }
        if not cases:
            entry["status"] = "insufficient_history"
            if candidates:
                entry["reason"] = f"{len(candidates)} real cases (< {TARGET})"
            else:
                entry["reason"] = f"0 tool parts in {total_tool_parts:,}"
        manifest["domains"][domain] = entry

    (OUT_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    for domain in TOOL_MATCHERS:
        entry = manifest["domains"][domain]
        reference = REFERENCE_PROMPTS[domain]
        note = "" if entry["prompts"] == reference else f"  (reference {reference}, measured {entry['prompts']})"
        print(f"{domain}: prompts={entry['prompts']} sessions={entry['sessions']} "
              f"cases={entry['cases']} written={entry['written']}{note}")
    if total_tool_parts != REFERENCE_TOOL_PARTS:
        print(f"note: total tool parts measured {total_tool_parts:,}, brief said {REFERENCE_TOOL_PARTS:,} "
              f"(live DB grew; using measured)")
    for path in sorted(OUT_DIR.glob("*")):
        print(f"{path.name}: {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
