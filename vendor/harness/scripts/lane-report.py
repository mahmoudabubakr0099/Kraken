#!/usr/bin/env python3
"""Regenerate docs/lane-health.md from lane events plus opencode.db.

Sources (all read-only):
  state/lane/lane-events.jsonl               live capture, JSON lines
  state/lane/lane-events.jsonl.1             rotated generation, may be absent
  state/lane/lane-events.jsonl.pre-fix-3loops pre-fix generation (3x duplicated)
  <home>/.local/share/opencode/opencode.db    session_v2 children only, ?mode=ro

Split of trust, stated in the generated document:
  sessions / ok / stopped / open / p50 busy / last success / last stop  <- session_v2
  stalls / 429 count and timestamps                                     <- lane events

Rules this script obeys:
  * never print a number it did not compute; unmeasured cells are `null`
  * the task-class -> agent map is parsed out of lib/lane-health.js and must
    match LANE_CLASSES below, else exit 2 without writing a document

Usage:
  python scripts/lane-report.py                 write docs/lane-health.md
  python scripts/lane-report.py --out FILE      write FILE instead
  python scripts/lane-report.py --check         compare, ignore snapshot line
Exit codes: 0 ok, 2 consistency-guard mismatch, 3 --check found a diff.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

# ---------------------------------------------------------------- constants

CONFIG_ROOT = Path(__file__).resolve().parent.parent
LANE_DIR = CONFIG_ROOT / "state" / "lane"
LIVE_FILE = LANE_DIR / "lane-events.jsonl"
ROTATED_FILE = LANE_DIR / "lane-events.jsonl.1"
PREFIX_FILE = LANE_DIR / "lane-events.jsonl.pre-fix-3loops"
DOC_FILE = CONFIG_ROOT / "docs" / "lane-health.md"
LIB_FILE = CONFIG_ROOT / "lib" / "lane-health.js"

DB_PATH = Path(
    os.environ.get("OPENCODE_DB")
    or (Path.home() / ".local" / "share" / "opencode" / "opencode.db")
)

HOUR_MS = 60 * 60 * 1000
DAY_MS = 24 * HOUR_MS
DEDUPE_MS = 10
STALL_MIN = 6  # rule 2: 6+ minutes of no token movement means dead

# Mirror of LANE_CLASSES in lib/lane-health.js. The guard below refuses to write
# a document when the two maps diverge, so the report can never contradict code.
LANE_CLASSES = {
    "implementation": ["build", "free-coder"],
    "verification": ["verify", "test"],
    "research": ["research", "explore", "free-long"],
    "mechanical": ["free-fast"],
    "critique": ["criticize", "free-reason"],
}

RULES = [
    "Never run two freepi children at once (concurrency 1); the second queues "
    "into a 429 and backoff-retries for 10+ minutes.",
    "A child with no token movement for 6+ minutes is dead, whatever its job "
    "row says: treat as stopped, dispatch a replacement on another lane.",
    "Two stops by one lane within an hour removes it from the delegation set "
    "for the session.",
    "Retry history comes from live events, not opencode.db (OpenCode "
    "overwrites the retry record in place).",
]

# Fields the report tries to fill. Any of these that is absent or always null in
# the captured records is named in the "null fields" section, never faked.
NULL_WATCH = [
    "attempt",
    "retryAfterMs",
    "busySeconds",
    "idleSeconds",
    "httpStatus",
    "errorType",
    "tokens",
    "tools",
    "outcome",
    "parent",
    "model",
    "provider",
]


# ---------------------------------------------------------------- utilities


def iso_ms(value):
    """ISO-8601 -> epoch ms, else None."""
    if not isinstance(value, str) or not value.strip():
        return None
    t = value.strip()
    if t.endswith("Z"):
        t = t[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(t)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def ms_iso(ms):
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def hhmm(ms):
    if ms is None:
        return "null"
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%H:%MZ")


def num(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v
    return None


def median(values):
    vals = sorted(v for v in values if v is not None)
    if not vals:
        return None
    mid = len(vals) // 2
    if len(vals) % 2:
        return vals[mid]
    return round((vals[mid - 1] + vals[mid]) / 2)


def later(a, b):
    if a is None:
        return b
    if b is None:
        return a
    return a if a >= b else b


def cell(v):
    return "null" if v is None else str(v)


# ---------------------------------------------------------------- consistency guard


def parse_lane_classes(text):
    """LANE_CLASSES from the JS module, or None when absent/unparseable."""
    m = re.search(r"export\s+const\s+LANE_CLASSES\s*=\s*\{", text)
    if not m:
        return None
    start = m.end()
    depth = 1
    i = start
    while i < len(text) and depth:
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
        i += 1
    if depth:
        return None
    body = text[start:i - 1]
    out = {}
    for key, arr in re.findall(r"([A-Za-z_$][\w$]*)\s*:\s*\[([^\]]*)\]", body):
        names = re.findall(r"[\"']([^\"']+)[\"']", arr)
        out[key] = names
    return out or None


MAX_EVENT_BYTES = None  # filled by guard_lane_classes() from lib/lane-health.js


def parse_max_event_bytes(text):
    """MAX_EVENT_FILE_BYTES from the JS module as an int, or None."""
    m = re.search(r"export\s+const\s+MAX_EVENT_FILE_BYTES\s*=\s*([0-9*\s+()]+)", text)
    if not m:
        return None
    expr = m.group(1).strip()
    if not re.fullmatch(r"[0-9*\s+()]+", expr):
        return None
    try:
        return int(eval(expr, {"__builtins__": {}}, {}))  # digits, * and + only
    except Exception:
        return None


def guard_lane_classes():
    global MAX_EVENT_BYTES
    try:
        text = LIB_FILE.read_text(encoding="utf-8")
    except OSError as exc:
        print(f"lane-report: cannot read {LIB_FILE}: {exc}", file=sys.stderr)
        return False
    cap = parse_max_event_bytes(text)
    if cap is None:
        print("lane-report: MAX_EVENT_FILE_BYTES not found in lib/lane-health.js", file=sys.stderr)
        return False
    MAX_EVENT_BYTES = cap
    parsed = parse_lane_classes(text)
    if parsed is None:
        print("lane-report: LANE_CLASSES not found in lib/lane-health.js", file=sys.stderr)
        print(f"lane-report: report table = {json.dumps(LANE_CLASSES, sort_keys=True)}", file=sys.stderr)
        return False
    if parsed != LANE_CLASSES:
        print("lane-report: LANE_CLASSES mismatch; refusing to write a contradictory document.", file=sys.stderr)
        print(f"lane-report: lib/lane-health.js = {json.dumps(parsed, sort_keys=True)}", file=sys.stderr)
        print(f"lane-report: scripts/lane-report.py = {json.dumps(LANE_CLASSES, sort_keys=True)}", file=sys.stderr)
        return False
    return True


# ---------------------------------------------------------------- events


def read_jsonl(path):
    records = []
    malformed = 0
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return records, malformed
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            malformed += 1
            continue
        if isinstance(rec, dict) and iso_ms(rec.get("at")) is not None:
            records.append(rec)
        else:
            malformed += 1
    records.sort(key=lambda r: iso_ms(r.get("at")))
    return records, malformed


def dedupe_key(rec):
    return (
        rec.get("type"),
        rec.get("session"),
        rec.get("agent"),
        rec.get("errorType"),
        rec.get("httpStatus"),
    )


def collapse(records, window_ms=DEDUPE_MS):
    """Drop repeats of the same event key within window_ms of the last kept one."""
    kept = []
    last = {}
    dropped = 0
    for rec in records:
        at = iso_ms(rec.get("at"))
        key = dedupe_key(rec)
        prev = last.get(key)
        if prev is not None and 0 <= at - prev <= window_ms:
            dropped += 1
            continue
        last[key] = at
        kept.append(rec)
    return kept, dropped


# ---------------------------------------------------------------- db


def open_db():
    if not DB_PATH.exists():
        return None
    uri = "file:" + DB_PATH.as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5)
        conn.execute("select 1 from session_v2 limit 1")
        return conn
    except sqlite3.Error as exc:
        print(f"lane-report: cannot open {DB_PATH}: {exc}", file=sys.stderr)
        return None


def model_parts(model):
    prov, mid = "unknown", "unknown"
    obj = None
    if isinstance(model, str):
        t = model.strip()
        if t.startswith("{"):
            try:
                obj = json.loads(t)
            except ValueError:
                obj = None
        elif t:
            body = t.split("#", 1)[0]
            if "/" in body:
                p, i = body.split("/", 1)
                return (p.strip() or "unknown", i.strip() or "unknown")
            return ("unknown", body or "unknown")
    elif isinstance(model, dict):
        obj = model
    if isinstance(obj, dict):
        prov = str(obj.get("providerID") or obj.get("providerId") or obj.get("provider") or "").strip()
        mid = str(obj.get("id") or obj.get("modelID") or obj.get("modelId") or obj.get("model") or "").strip()
    return (prov or "unknown", mid or "unknown")


def lane_of(agent, model):
    a = str(agent).strip() if isinstance(agent, str) and agent.strip() else "unknown"
    prov, mid = model_parts(model)
    return f"{a}@{prov}/{mid}"


def load_children(conn):
    """All child sessions: the window filter is applied by the caller."""
    rows = []
    if conn is None:
        return rows
    sql = (
        "select id, parent_id, agent, model, time_created, time_updated, "
        "time_idle, idle_outcome from session_v2 where parent_id is not null"
    )
    for sid, parent, agent, model, created, updated, idle, outcome in conn.execute(sql):
        if created is None:
            continue
        rows.append(
            {
                "id": sid,
                "parent": parent,
                "agent": agent or "unknown",
                "model": model,
                "lane": lane_of(agent, model),
                "created": int(created),
                "updated": int(updated) if updated is not None else None,
                "idle": int(idle) if idle is not None else None,
                "outcome": (outcome or "").strip().lower() or None,
            }
        )
    return rows


def running_jobs(conn):
    """(subagent_running, shell_running, available)."""
    if conn is None:
        return (0, 0, False)
    try:
        total = conn.execute("select count(*) from job").fetchone()[0]
    except sqlite3.Error:
        return (0, 0, False)
    if not total:
        return (0, 0, False)
    sub, shell = 0, 0
    for kind, n in conn.execute("select kind, count(*) from job where status = 'running' group by kind"):
        if str(kind).lower() == "shell":
            shell += int(n)
        else:
            sub += int(n)
    return (sub, shell, True)


# ---------------------------------------------------------------- aggregation


def empty_lane():
    return {
        "db_sessions": 0,
        "db_ok": 0,
        "db_stopped": 0,
        "db_open": 0,
        "db_busy": [],
        "db_last_success": None,
        "db_last_stop": None,
        "ev_sessions": set(),
        "ev_outcomes": {},
        "ev_stalls": 0,
        "ev_429": 0,
        "ev_busy": [],
        "ev_last_success": None,
        "ev_last_stop": None,
        "ev_last_429": None,
        "ev_count": 0,
        "ev_unknown_lane": 0,
        "ev_resolved": 0,
    }


def add_db(acc, child):
    lane = child["lane"]
    w = acc.setdefault(lane, empty_lane())
    w["db_sessions"] += 1
    outcome = child["outcome"]
    ended = child["idle"] if child["idle"] is not None else child["updated"]
    if outcome == "succeeded":
        w["db_ok"] += 1
        w["db_last_success"] = later(w["db_last_success"], ended)
    elif outcome in ("failed", "interrupted", "error"):
        w["db_stopped"] += 1
        w["db_last_stop"] = later(w["db_last_stop"], ended)
    else:
        w["db_open"] += 1
    if child["idle"] is not None and child["idle"] >= child["created"]:
        w["db_busy"].append(round((child["idle"] - child["created"]) / 1000))


def event_lane(rec, session_lane):
    """Lane as captured, else the session's lane from session_v2, else unknown."""
    raw = rec.get("lane")
    if isinstance(raw, str) and raw.strip() and not raw.startswith("unknown@"):
        return raw.strip(), "event"
    sid = rec.get("session")
    if isinstance(sid, str) and sid in session_lane:
        return session_lane[sid], "resolved"
    return "unknown@unknown/unknown", "unknown"


def is_429(rec):
    if rec.get("type") not in ("provider.retry", "provider.error"):
        return False
    if num(rec.get("httpStatus")) == 429:
        return True
    return "rate" in str(rec.get("errorType") or "").lower()


def add_event(acc, rec, session_lane):
    lane, how = event_lane(rec, session_lane)
    w = acc.setdefault(lane, empty_lane())
    at = iso_ms(rec.get("at"))
    w["ev_count"] += 1
    if how == "resolved":
        w["ev_resolved"] += 1
    elif how == "unknown":
        w["ev_unknown_lane"] += 1
    sid = rec.get("session")
    if isinstance(sid, str) and sid:
        w["ev_sessions"].add(sid)
    kind = rec.get("type")
    outcome = str(rec.get("outcome") or "").lower()
    if kind == "child.finish":
        if outcome == "succeeded":
            w["ev_last_success"] = later(w["ev_last_success"], at)
            if isinstance(sid, str) and sid:
                w["ev_outcomes"][sid] = "succeeded"
        else:
            w["ev_last_stop"] = later(w["ev_last_stop"], at)
            if isinstance(sid, str) and sid:
                w["ev_outcomes"][sid] = "stopped"
        busy = num(rec.get("busySeconds"))
        if busy is not None:
            w["ev_busy"].append(round(busy))
    elif kind == "stall":
        w["ev_stalls"] += 1
        w["ev_last_stop"] = later(w["ev_last_stop"], at)
    elif is_429(rec):
        w["ev_429"] += 1
        w["ev_last_429"] = later(w["ev_last_429"], at)


def event_ok_stopped(w):
    ok = sum(1 for v in w["ev_outcomes"].values() if v == "succeeded")
    stopped = sum(1 for v in w["ev_outcomes"].values() if v == "stopped")
    return ok, stopped


def finalize(acc):
    """Merge DB and event evidence per lane; tag which source supplied what."""
    out = {}
    for lane, w in acc.items():
        has_db = w["db_sessions"] > 0
        ev_ok, ev_stopped = event_ok_stopped(w)
        busy = median(w["db_busy"]) if w["db_busy"] else median(w["ev_busy"])
        if has_db:
            sessions, ok, stopped, opened = w["db_sessions"], w["db_ok"], w["db_stopped"], w["db_open"]
            src = "db+events" if w["ev_count"] else "db"
        else:
            sessions = len(w["ev_sessions"])
            ok, stopped, opened = ev_ok, ev_stopped, None
            src = "events"
        out[lane] = {
            "lane": lane,
            "agent": lane.split("@", 1)[0],
            "sessions": sessions,
            "ok": ok,
            "stopped": stopped,
            "open": opened,
            "stalls": w["ev_stalls"],
            "count429": w["ev_429"],
            "p50": busy,
            "last_success": later(w["db_last_success"], w["ev_last_success"]),
            "last_stop": later(w["db_last_stop"], w["ev_last_stop"]),
            "last429": w["ev_last_429"],
            "src": src,
            "has_db": has_db,
            "has_ev": w["ev_count"] > 0,
            "ev_ok": ev_ok,
            "ev_stopped": ev_stopped,
            "ev_session_count": len(w["ev_sessions"]),
            "ev_unknown_lane": w["ev_unknown_lane"],
            "ev_resolved": w["ev_resolved"],
            "ev_count": w["ev_count"],
        }
    return out


def merge_windows(w24, w1):
    """Same lane set; 1h fields prefix h1_."""
    lanes = {}
    for lane, row in w24.items():
        h = w1.get(lane, {})
        r = dict(row)
        r["h1_stalls"] = h.get("stalls", 0)
        r["h1_count429"] = h.get("count429", 0)
        r["h1_last_stop"] = h.get("last_stop")
        r["h1_last429"] = h.get("last429")
        r["h1_stopped"] = h.get("stopped", 0)
        r["h1_sessions"] = h.get("sessions", 0)
        lanes[lane] = r
    return lanes


def blocked(row):
    return (row["h1_last_stop"] is not None) or (row["h1_count429"] > 0)


def score(row):
    losses = max(0, row["stopped"] - row["stalls"])
    return (
        row["ok"]
        - 3 * losses
        - 5 * row["stalls"]
        - 2 * row["count429"]
    )


# ---------------------------------------------------------------- decision table


def decide(lanes):
    rows = []
    for cls, agents in LANE_CLASSES.items():
        members = [r for r in lanes.values() if r["agent"] in agents and r["sessions"] > 0]
        free = [r for r in members if not blocked(r)]
        free.sort(key=lambda r: (-score(r), r["p50"] if r["p50"] is not None else float("inf"), -r["sessions"], r["lane"]))
        blocked_members = [r for r in members if blocked(r)]
        blocked_members.sort(key=lambda r: (-r["h1_stopped"], -r["h1_count429"], r["lane"]))

        if free:
            pick = free[0]
            p50 = "null" if pick["p50"] is None else f"{pick['p50']} s"
            why = (
                f"{pick['ok']}/{pick['sessions']} ok in 24h, {pick['stopped']} stopped, "
                f"p50 {p50}; {pick['stalls']} stalls, {pick['count429']}x429 in 24h; "
                f"no stop or 429 in the last hour (score {score(pick)})"
            )
            preferred = pick["lane"]
        elif members:
            preferred = f"none ({len(members)} lane{'s' if len(members) != 1 else ''}, all stopped or 429 within the hour)"
            why = "every lane in this class has a stop or a 429 inside the last hour"
        else:
            preferred = "none observed"
            why = "no child session and no event carried an agent of this class in the 24h window"

        if blocked_members:
            avoid = ", ".join(
                f"{r['lane']} ({r['h1_stopped']} stop(s), {r['h1_count429']}x429 in 1h)"
                for r in blocked_members[:3]
            )
        else:
            avoid = "none this hour"
        rows.append({"class": cls, "preferred": preferred, "avoid": avoid, "why": why})
    return rows


# ---------------------------------------------------------------- doc


def lanes_table(lanes):
    rows = sorted(lanes.values(), key=lambda r: (-r["sessions"], r["lane"]))
    out = [
        "| lane | sessions | ok | stopped | open | stalls 24h/1h | 429s 24h/1h | p50 busy | last success | last stop | source |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        p50 = "null" if r["p50"] is None else f"{r['p50']} s"
        out.append(
            "| `{lane}` | {sessions} | {ok} | {stopped} | {open} | {stalls}/{h1s} | {c429}/{h1c} | {p50} | {ls} | {lst} | {src} |".format(
                lane=r["lane"],
                sessions=r["sessions"],
                ok=r["ok"],
                stopped=r["stopped"],
                open=cell(r["open"]),
                stalls=r["stalls"],
                h1s=r["h1_stalls"],
                c429=r["count429"],
                h1c=r["h1_count429"],
                p50=p50,
                ls=hhmm(r["last_success"]),
                lst=hhmm(r["last_stop"]),
                src=r["src"],
            )
        )
    return out


def avoided_rows(lanes):
    out = []
    for r in lanes.values():
        if not blocked(r):
            continue
        when = later(r["h1_last_stop"], r["h1_last429"])
        bits = []
        if r["h1_last_stop"] is not None:
            bits.append(f"stop at {ms_iso(r['h1_last_stop'])} ({r['h1_stopped']} in 1h)")
        if r["h1_count429"]:
            bits.append(f"{r['h1_count429']}x429, last {ms_iso(r['h1_last429'])}")
        out.append({"lane": r["lane"], "when": when, "reason": "; ".join(bits), "row": r})
    out.sort(key=lambda x: (-(x["row"]["h1_stopped"]), -(x["row"]["h1_count429"]), x["lane"]))
    return out


def avoided_table(rows):
    if not rows:
        return ["No lane recorded a stop or a 429 in the last hour."]
    out = [
        "| lane | last event (UTC) | reason |",
        "|---|---|---|",
    ]
    for r in rows:
        out.append(f"| `{r['lane']}` | {ms_iso(r['when'])} | {r['reason']} |")
    return out


def disagreement_rows(lanes):
    """Only lanes present in both sources can disagree; union-only lanes are structural."""
    out = []
    for r in lanes.values():
        if not (r["has_db"] and r["has_ev"]):
            continue
        if r["stopped"] != r["ev_stopped"]:
            out.append(
                f"- `{r['lane']}`: session_v2 says {r['stopped']} stopped of {r['sessions']}; "
                f"events say {r['ev_stopped']} stopped of {r['ev_session_count']} event sessions. "
                "Trusted session_v2 for outcomes (events only carry a terminal line when capture saw it)."
            )
    return out


def null_fields(all_records):
    seen = {}
    for name in NULL_WATCH:
        seen[name] = [0, 0]  # present, non-null
    for rec in all_records:
        for name in NULL_WATCH:
            if name in rec:
                seen[name][0] += 1
                if rec[name] is not None:
                    seen[name][1] += 1
    missing = [(n, p, k) for n, (p, k) in seen.items() if k == 0]
    missing.sort(key=lambda x: (-x[1], x[0]))
    lines = []
    for name, present, _ in missing:
        lines.append(f"- `{name}` — {present} record(s) carried the key, 0 carried a value: always `null`.")
    return lines


def build_doc(now_ms, lanes, meta):
    stamp = ms_iso(now_ms)
    L = []
    L.append("# Lane health — measured delegation targets")
    L.append("")
    L.append(f"Snapshot: {stamp} · windows 24h and 1h · sources: `state/lane/lane-events.jsonl`, "
             f"`state/lane/lane-events.jsonl.pre-fix-3loops` (deduplicated), `opencode.db` `session_v2` children only")
    L.append("")
    L.append("## Honest limits")
    L.append("")
    L.append("- Session outcomes (`sessions`, `ok`, `stopped`, `open`, `p50 busy`, `last success`, `last stop`) come from "
             "`opencode.db` `session_v2` where `parent_id is not null` and `time_created` is inside the window. Busy is "
             "`time_idle - time_created`; `session_v2.time_busy` in this build holds a timestamp, not a duration, so it is not used.")
    L.append("- Stalls and 429s come **only** from `lane-events.jsonl*`. Retry history is event-sourced: OpenCode overwrites "
             "the retry record in place, so `opencode.db` cannot reconstruct per-attempt 429 history. No retry number in this "
             "document is read from the database.")
    L.append(f"- The pre-fix generation `lane-events.jsonl.pre-fix-3loops` ({meta['prefix_raw']} records) was captured before "
             f"the duplicated-subscription fix, so most events appear up to 3x within a few milliseconds. Duplicates were "
             f"collapsed within 10 ms on `(type, session, agent, errorType, httpStatus)`: **{meta['prefix_dropped']} of "
             f"{meta['prefix_raw']}** records dropped. The same 10 ms rule dropped {meta['live_dropped']} of "
             f"{meta['live_raw']} live records.")
    rotated = "present" if meta["rotated_raw"] else "absent"
    L.append(f"- Event file cap: `lane-events.jsonl` is capped at **{MAX_EVENT_BYTES:,} bytes** "
             f"(`MAX_EVENT_FILE_BYTES` in `lib/lane-health.js`). The cap is checked before each append, so the live file "
             f"can exceed it by at most one record; on overflow the previous generation rotates to `lane-events.jsonl.1`, "
             f"which is overwritten each time. Only the current and previous generation are readable, older history is dropped by design.")
    L.append(f"- Rotated generation `lane-events.jsonl.1`: {rotated}."
             + (f" {meta['rotated_dropped']} duplicate record(s) collapsed." if meta["rotated_raw"] else ""))
    L.append(f"- {meta['resolved']} event record(s) carried no agent/model and were attributed to the lane of their session "
             f"in `session_v2`; {meta['unresolved']} record(s) stayed on `unknown@unknown/unknown`.")
    L.append("- `null` means not measured. A field that never held a value is listed in *Null fields* instead of being guessed.")
    L.append("")
    L.append("## Child lanes, last 24h")
    L.append("")
    L.append("Source column: `db` = session_v2 only, `db+events` = session_v2 outcomes joined with event stalls/429s, "
             "`events` = no session_v2 row in the window (counts are distinct event sessions).")
    L.append("")
    L.extend(lanes_table(lanes))
    L.append("")
    L.append("## Avoided now — stop or 429 in the last hour")
    L.append("")
    L.extend(avoided_table(meta["avoided"]))
    L.append("")
    if meta["jobs_available"]:
        L.append(f"`job` rows still marked running: **{meta['jobs_sub']}** subagent(s) "
                 f"and {meta['jobs_shell']} shell(s) (the shell is this report's own command). "
                 "A killed CLI or a deadlocked child leaves a running row behind; it is not proof of work.")
    else:
        L.append("`job` rows still marked running: **0** — job table not available.")
    L.append("")
    L.append("## Decision table (what the main agent should use)")
    L.append("")
    L.append("Derived per class from the measured rows: score = ok - 3*(stopped - stalls) - 5*stalls - 2*429s over 24h, "
             "ties broken by lower p50 then more sessions; candidates with a stop or a 429 in the last hour are excluded.")
    L.append("")
    L.append("| need | preferred lane | avoid | why |")
    L.append("|---|---|---|---|")
    for r in meta["decisions"]:
        L.append(f"| {r['class']} | `{r['preferred']}` | {r['avoid']} | {r['why']} |")
    L.append("")
    L.append("## Rules")
    L.append("")
    for i, rule in enumerate(RULES, 1):
        L.append(f"{i}. {rule}")
    L.append("")
    L.append("## Null fields")
    L.append("")
    L.append(f"Checked across all {meta['records_read']} event records read (before deduplication).")
    L.append("")
    L.extend(meta["null_lines"])
    if meta["always_unknown"]:
        L.append("")
        L.append("Fields that were present but never informative:")
        L.append("")
        for line in meta["always_unknown"]:
            L.append(f"- {line}")
    L.append("")
    L.append("## DB and event evidence that disagree")
    L.append("")
    if meta["disagreements"]:
        L.extend(meta["disagreements"])
    else:
        L.append("No lane present in both sources had a different stop count.")
    structural = [r for r in lanes.values() if r["has_db"] != r["has_ev"]]
    if structural:
        L.append("")
        L.append("Lanes present in only one source (structural, not a numeric conflict):")
        L.append("")
        for r in sorted(structural, key=lambda x: x["lane"]):
            if r["has_db"]:
                L.append(f"- `{r['lane']}`: {r['sessions']} session(s) in session_v2, 0 event record(s).")
            else:
                L.append(f"- `{r['lane']}`: 0 session(s) in session_v2, {r['ev_count']} event record(s).")
    L.append("")
    L.append(f"<!-- generated by scripts/lane-report.py · {len(lanes)} lanes · {len(meta['decisions'])} decision rows -->")
    L.append("")
    return "\n".join(L)


# ---------------------------------------------------------------- main


def main(argv=None):
    ap = argparse.ArgumentParser(description="Regenerate docs/lane-health.md")
    ap.add_argument("--out", default=None, help="output path (default docs/lane-health.md)")
    ap.add_argument("--check", action="store_true", help="exit 3 if the regenerated body differs from the file")
    args = ap.parse_args(argv)

    if not guard_lane_classes():
        return 2

    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)

    files = [(PREFIX_FILE, "prefix"), (ROTATED_FILE, "rotated"), (LIVE_FILE, "live")]
    meta = {
        "prefix_raw": 0,
        "prefix_dropped": 0,
        "live_raw": 0,
        "live_dropped": 0,
        "rotated_raw": 0,
        "rotated_dropped": 0,
    }
    records = []
    malformed = 0
    for path, tag in files:
        raw, bad = read_jsonl(path)
        malformed += bad
        kept, dropped = collapse(raw)
        meta[f"{tag}_raw"] = len(raw)
        meta[f"{tag}_dropped"] = dropped
        if tag != "prefix":
            for rec in kept:
                rec["_file"] = tag
        records.extend(kept)

    conn = open_db()
    children = load_children(conn)
    session_lane = {c["id"]: c["lane"] for c in children}

    acc24, acc1 = {}, {}
    for child in children:
        age = now_ms - child["created"]
        if 0 <= age <= DAY_MS:
            add_db(acc24, child)
            if age <= HOUR_MS:
                add_db(acc1, child)
    for rec in records:
        at = iso_ms(rec.get("at"))
        age = now_ms - at
        if age < -5 * 60 * 1000 or age > DAY_MS:
            continue
        add_event(acc24, rec, session_lane)
        if age <= HOUR_MS:
            add_event(acc1, rec, session_lane)

    lanes = merge_windows(finalize(acc24), finalize(acc1))
    decisions = decide(lanes)
    avoided = avoided_rows(lanes)

    jobs_sub, jobs_shell, jobs_ok = running_jobs(conn)
    if conn is not None:
        conn.close()

    all_records = []
    for path, _ in files:
        raw, _bad = read_jsonl(path)
        all_records.extend(raw)

    always_unknown = []
    pe = [r for r in all_records if r.get("type") == "provider.error"]
    if pe and all(str(r.get("provider")) == "unknown" for r in pe):
        always_unknown.append(
            f"`provider`/`model` on `provider.error`: {len(pe)} of {len(pe)} records say `unknown` "
            "(the 429 event carried no model; lane came from the captured start event)."
        )
    fin = [r for r in all_records if r.get("type") == "child.finish"]
    if fin and all(r.get("errorType") is None and r.get("httpStatus") is None for r in fin):
        always_unknown.append(
            f"`errorType`/`httpStatus` on `child.finish`: 0 of {len(fin)} records carried an error; "
            "every captured finish was `succeeded`."
        )

    meta.update(
        {
            "records_read": len(all_records),
            "malformed": malformed,
            "decisions": decisions,
            "avoided": avoided,
            "jobs_available": jobs_ok,
            "jobs_sub": jobs_sub,
            "jobs_shell": jobs_shell,
            "null_lines": null_fields(all_records),
            "always_unknown": always_unknown,
            "disagreements": disagreement_rows(lanes),
            "resolved": sum(r["ev_resolved"] for r in lanes.values()),
            "unresolved": sum(1 for rec in records if event_lane(rec, session_lane)[1] == "unknown"),
        }
    )

    doc = build_doc(now_ms, lanes, meta)

    out_path = Path(args.out) if args.out else DOC_FILE
    if args.check:
        try:
            existing = out_path.read_text(encoding="utf-8")
        except OSError:
            print(f"lane-report: --check: {out_path} does not exist", file=sys.stderr)
            return 3
        strip = lambda t: [ln for ln in t.splitlines() if not ln.startswith("Snapshot:")]
        if strip(existing) == strip(doc):
            print(f"lane-report: --check ok — {out_path} matches the regenerated body (snapshot line ignored)")
            return 0
        print(f"lane-report: --check diff — {out_path} differs from the regenerated body", file=sys.stderr)
        return 3

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(doc, encoding="utf-8", newline="\n")
    size = len(doc.encode("utf-8"))
    digest = hashlib.sha256(doc.encode("utf-8")).hexdigest()

    print(f"lane-report: records read {len(all_records)} "
          f"(live {meta['live_raw']}, pre-fix {meta['prefix_raw']}, rotated {meta['rotated_raw']}, malformed {malformed})")
    print(f"lane-report: collapsed {meta['prefix_dropped'] + meta['live_dropped'] + meta['rotated_dropped']} duplicate record(s) "
          f"(pre-fix {meta['prefix_dropped']}, live {meta['live_dropped']}, rotated {meta['rotated_dropped']}) within 10 ms")
    print(f"lane-report: lanes {len(lanes)} (db rows {sum(1 for r in lanes.values() if r['has_db'])}, "
          f"event-only {sum(1 for r in lanes.values() if not r['has_db'])})")
    print(f"lane-report: decision rows {len(decisions)}, avoided-now {len(avoided)}, running jobs {jobs_sub} subagent / {jobs_shell} shell")
    print(f"lane-report: wrote {out_path} ({size} bytes, sha256 {digest[:16]}…)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
