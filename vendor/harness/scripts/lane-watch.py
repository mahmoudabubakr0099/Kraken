#!/usr/bin/env python3
"""Fleet-wide subagent stall watchdog for OpenCode child sessions.

Reads (local only, no network):
  <home>/.local/share/opencode/opencode.db   session_v2, opened ?mode=ro
  state/lane/lane-events.jsonl               live capture written by lib/lane-health.js

Writes:
  state/lane/watch.json                     machine-readable result + alerted-id set
                                            + interrupted-id set + the full open
                                            list (open[], capped, with open_total)
  state/lane/lane-events.jsonl               one watch.stall line per newly-stalled child
                                            + one watch.interrupt line per interrupting run
  state/lane/deny-providers.json             providers denied for the rest of the local
                                            day after a confirmed interrupt (atomic)

Stall rule, both signals, the worse (larger) silence wins:
  * silence >= 6.0 min (STALL_MS / 60000 in lib/lane-health.js) is a stall;
  * a 429 provider.retry / session.retry / provider.error at or after the child's
    last DB movement is a stall regardless of silence. A retry followed by
    movement is normal and does not flag. Equality counts as "no movement
    since": OpenCode writes the retry and time_updated in the same instant
    (measured on this machine), so a strict "newer than" would never fire;
  * a child open longer than --limit minutes (45 default) is long_running even
    while it is still moving.

The event-silence signal only uses stuck-type events (retry/error/stall). A
child.start from ten minutes ago is not silence evidence for a child that moved
a second ago, so it is not allowed to flag a healthy child.

Interrupt mode (--interrupt, default off):
  a stalled child is interrupted only when all hold: silence >= 6.0 min; a
  429 retry/error or watch.stall for it from the last 60 min; its parent exists
  and is inactive (time_updated older than 2 min or idle_outcome set); it was
  not already interrupted (idle_outcome re-read as null just before the call).
  At most 5 per run, each call attempted once. --dry-run only prints.

Exit codes: 0 = no stalls, 1 = at least one stall, 2 = unusable input.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

# ---------------------------------------------------------------- constants

STALL_MIN = 6.0  # mirror of STALL_MS = 6 * 60 * 1000 in lib/lane-health.js
LONG_RUNNING_MIN = 45.0
MAX_ALERTS_PER_RUN = 50
MAX_INTERRUPTS_PER_RUN = 5
OPEN_LIST_CAP = 50  # watch.json open[] is capped; open_total keeps the true count
INTERRUPT_TIMEOUT_S = 60
STUCK_EVENT_WINDOW_MIN = 60.0
PARENT_IDLE_MIN = 2.0

CONFIG_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = Path.home() / ".local" / "share" / "opencode" / "opencode.db"
DEFAULT_EVENTS = CONFIG_ROOT / "state" / "lane" / "lane-events.jsonl"
DEFAULT_STATE = CONFIG_ROOT / "state" / "lane"
DENY_NAME = "deny-providers.json"
LOCAL_UTC_OFFSET_HOURS = 2  # Cairo (UTC+2): the local day boundary used by the deny file

# Types that mean "this session is in trouble", not "this session exists".
STUCK_TYPES = frozenset({"provider.retry", "session.retry", "provider.error", "stall", "watch.stall"})
RETRY_TYPES = frozenset({"provider.retry", "session.retry", "provider.error"})

OPEN_CHILD_SQL = (
    "select id, parent_id, agent, model, time_created, time_updated, idle_outcome "
    "from session_v2 where parent_id is not null and idle_outcome is null"
)


# ---------------------------------------------------------------- utilities


def iso_ms(value):
    """ISO-8601 (Z or offset) -> epoch ms, else None. Never raises."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    try:
        return int(dt.timestamp() * 1000)
    except (OverflowError, OSError, ValueError):
        return None


def ms_iso(ms):
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def ms_of(value):
    """Epoch-ms int/float, numeric string or ISO string -> epoch ms, else None."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return int(float(text))
        except ValueError:
            pass
        return iso_ms(text)
    return None


def model_parts(model):
    """(provider, model) from the DB JSON string. Malformed -> ('unknown', 'unknown')."""
    provider, model_id = "unknown", "unknown"
    try:
        if isinstance(model, bytes):
            model = model.decode("utf-8", "replace")
        obj = None
        if isinstance(model, str):
            text = model.strip()
            if not text:
                return provider, model_id
            if text[0] in "{[":
                obj = json.loads(text)
            else:
                body = text.split("#", 1)[0]
                if "/" in body:
                    prov, mid = body.split("/", 1)
                    return (prov.strip() or "unknown", mid.strip() or "unknown")
                return ("unknown", body or "unknown")
        elif isinstance(model, dict):
            obj = model
        if isinstance(obj, dict):
            prov = obj.get("providerID") or obj.get("providerId") or obj.get("provider")
            mid = obj.get("id") or obj.get("modelID") or obj.get("modelId") or obj.get("model")
            if isinstance(prov, str) and prov.strip():
                provider = prov.strip()
            if isinstance(mid, str) and mid.strip():
                model_id = mid.strip()
    except (ValueError, TypeError, AttributeError):
        pass
    return provider, model_id


def num_field(value):
    """A 429 status may be an int, a float or a numeric string."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        try:
            return int(float(value.strip()))
        except ValueError:
            return None
    return None


def is_429(rec):
    if rec.get("type") not in RETRY_TYPES:
        return False
    for key in ("status", "httpStatus", "statusCode"):
        if num_field(rec.get(key)) == 429:
            return True
    return False


def trunc(text, width):
    text = str(text)
    return text if len(text) <= width else text[: width - 2] + ".."


# ---------------------------------------------------------------- inputs


def open_db(path):
    """Read-only connection. Missing/locked/unreadable -> None (caller exits 2)."""
    if not path.exists():
        print(f"lane-watch: database not found: {path}", file=sys.stderr)
        return None
    uri = "file:" + path.as_posix() + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5)
        conn.execute("select 1 from session_v2 limit 1")
        return conn
    except sqlite3.Error as exc:
        print(f"lane-watch: cannot open {path} read-only: {exc}", file=sys.stderr)
        return None


def load_children(conn):
    """Every open child session, one dict per row. sqlite3.Error propagates."""
    rows = []
    for sid, parent_id, agent, model, created, updated, outcome in conn.execute(OPEN_CHILD_SQL):
        rows.append(
            {
                "id": str(sid),
                "parent": None if parent_id is None else str(parent_id),
                "agent": agent if isinstance(agent, str) and agent.strip() else "unknown",
                "model": model,
                "created": ms_of(created),
                "updated": ms_of(updated),
                "outcome": outcome,
            }
        )
    return rows


def read_events(path):
    """JSONL events with a parsed '_t'. Missing file is normal; bad lines are skipped."""
    events = []
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return events
    except OSError as exc:
        print(f"lane-watch: cannot read events {path}: {exc}", file=sys.stderr)
        return events
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        rec["_t"] = iso_ms(rec.get("at"))
        events.append(rec)
    return events


def events_for_children(events, children):
    """child id -> its events. Longest child id wins, so a prefix collision cannot double-count."""
    by_child = {c["id"]: [] for c in children}
    ids = sorted(by_child, key=len, reverse=True)
    for rec in events:
        sid = rec.get("session")
        if not isinstance(sid, str) or not sid:
            continue
        for cid in ids:
            if sid.startswith(cid):
                by_child[cid].append(rec)
                break
    return by_child


# ---------------------------------------------------------------- classification


def classify(child, events, now_ms, limit_min=LONG_RUNNING_MIN):
    """One child -> its measured row. Pure: no clock, no I/O, no throw on odd fields."""
    provider, model_id = model_parts(child.get("model"))
    agent = child.get("agent") or "unknown"
    created, updated = child.get("created"), child.get("updated")

    age = max(0.0, (now_ms - created) / 60000.0) if created is not None else None
    db_silent = max(0.0, (now_ms - updated) / 60000.0) if updated is not None else None
    last_move = updated if updated is not None else created

    newest_stuck = None
    newest_429 = None
    for rec in events:
        at = rec.get("_t")
        if at is None or rec.get("type") not in STUCK_TYPES:
            continue
        if newest_stuck is None or at > newest_stuck:
            newest_stuck = at
        if is_429(rec) and (newest_429 is None or at > newest_429):
            newest_429 = at

    event_silent = None
    if newest_stuck is not None and (last_move is None or newest_stuck >= last_move):
        event_silent = max(0.0, (now_ms - newest_stuck) / 60000.0)

    seen = [v for v in (db_silent, event_silent) if v is not None]
    silent = max(seen) if seen else None

    reasons = []
    if silent is not None and silent >= STALL_MIN:
        reasons.append(f"silent {round(silent, 3):.1f}m")
    if newest_429 is not None and (last_move is None or newest_429 >= last_move):
        retry_ago = max(0.0, (now_ms - newest_429) / 60000.0)
        reasons.append(f"429 retry {round(retry_ago, 3):.1f}m ago")

    long_running = age is not None and age > limit_min
    return {
        "id": child["id"],
        "agent": agent,
        "provider": provider,
        "model": model_id,
        "lane": f"{agent}@{provider}/{model_id}",
        "age_min": None if age is None else round(age, 3),
        "silent_min": None if silent is None else round(silent, 3),
        "silent_raw": silent,
        "stall": bool(reasons),
        "stall_reasons": reasons,
        "long_running": long_running,
    }


# ---------------------------------------------------------------- output


def entry(row, reason):
    return {
        "id": row["id"],
        "agent": row["agent"],
        "lane": row["lane"],
        "provider": row["provider"],
        "model": row["model"],
        "age_min": row["age_min"],
        "silent_min": row["silent_min"],
        "reason": reason,
    }


def fmt_min(value):
    return "?" if value is None else f"{value:.1f}m"


def summary_line(children_open, stalls, long_running, providers):
    prov = ",".join(f"{name}:{count}" for name, count in providers)
    return f"children_open={children_open} stalls={stalls} long_running={long_running} providers={prov}"


def table_lines(flagged):
    head = f"{'ID':<16} {'AGENT':<16} {'PROVIDER/MODEL':<34} {'AGE':>7} {'SILENT':>7}  REASON"
    out = [head]
    for row in flagged:
        reason = "; ".join(row["stall_reasons"])
        if row["long_running"]:
            reason = (reason + "; " if reason else "") + "long_running"
        out.append(
            f"{trunc(row['id'], 16):<16} {trunc(row['agent'], 16):<16} "
            f"{trunc(row['provider'] + '/' + row['model'], 34):<34} "
            f"{fmt_min(row['age_min']):>7} {fmt_min(row['silent_min']):>7}  {reason}"
        )
    return out


def read_seen(path):
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(doc, dict) or not isinstance(doc.get("alerted"), list):
        return []
    return [v for v in doc["alerted"] if isinstance(v, str)]


def write_atomic(path, text):
    """tmp file + os.replace: a concurrent reader sees the old file or the new one."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def append_alerts(path, alerts):
    if not alerts:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    data = "".join(json.dumps(a, ensure_ascii=False) + "\n" for a in alerts)
    with open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())


# ---------------------------------------------------------------- deny file


def next_local_midnight_utc(now_ms, offset_hours=LOCAL_UTC_OFFSET_HOURS):
    """End of the current local day (Cairo, UTC+2) as an ISO-8601 UTC instant."""
    offset = timedelta(hours=offset_hours)
    local = datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc) + offset
    midnight_local = datetime(local.year, local.month, local.day, tzinfo=timezone.utc) + timedelta(days=1)
    return (midnight_local - offset).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_deny(path, now_ms):
    """Valid, unexpired deny document. Missing/malformed/expired -> empty (never raises)."""
    empty = {"providers": [], "until": None, "reasons": {}}
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return empty
    if not isinstance(doc, dict):
        return empty
    until_ms = iso_ms(doc.get("until"))
    if until_ms is None or until_ms <= now_ms:
        return empty
    providers = []
    raw = doc.get("providers")
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, str) and item.strip():
                pid = item.strip().lower()
                if pid not in providers:
                    providers.append(pid)
    reasons = {}
    if isinstance(doc.get("reasons"), dict):
        for key, val in doc["reasons"].items():
            if isinstance(key, str) and isinstance(val, str):
                reasons[key.strip().lower()] = val
    return {"providers": providers, "until": doc.get("until"), "reasons": reasons}


def deny_after_interrupt(path, provider, silent_min, reason, now_ms):
    """Merge one interrupted provider into the deny file.

    Returns (providers_now, error): error is None when the atomic write worked.
    An unreadable file counts as empty; a write failure is reported, never raised.
    """
    doc = read_deny(path, now_ms)
    pid = (provider or "").strip().lower() or "unknown"
    providers = list(doc["providers"])
    if pid not in providers:
        providers.append(pid)
    providers.sort()
    reasons = dict(doc["reasons"])
    reasons[pid] = f"interrupted after {silent_min:.1f}m stall ({reason})"
    payload = {
        "providers": providers,
        "until": next_local_midnight_utc(now_ms),
        "reasons": reasons,
    }
    try:
        write_atomic(path, json.dumps(payload, indent=2) + "\n")
    except OSError as exc:
        return providers, f"{type(exc).__name__}: {exc}"
    return providers, None


# ---------------------------------------------------------------- interrupts


def read_interrupted(path):
    """Ids interrupted by an earlier run, persisted in watch.json."""
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    if not isinstance(doc, dict) or not isinstance(doc.get("interrupted"), list):
        return set()
    return {v for v in doc["interrupted"] if isinstance(v, str)}


def read_session(conn, session_id):
    """(idle_outcome, time_updated) of one session row, or None when it is gone."""
    row = conn.execute(
        "select idle_outcome, time_updated from session_v2 where id = ?", (session_id,)
    ).fetchone()
    if row is None:
        return None
    return {"outcome": row[0], "updated": ms_of(row[1])}


def stuck_within(events, now_ms, window_min=STUCK_EVENT_WINDOW_MIN):
    """Gate b: a 429 retry/error or a watch.stall for this child, no older than 60 min."""
    window_ms = window_min * 60000.0
    for rec in events:
        at = rec.get("_t")
        if at is None or now_ms - at > window_ms:
            continue
        if rec.get("type") == "watch.stall" or is_429(rec):
            return True
    return False


def parent_inactive(parent, now_ms):
    """Gate c: parent idle_outcome set, or its time_updated older than 2 min."""
    if parent is None:
        return False
    if parent["outcome"] is not None:
        return True
    if parent["updated"] is None:
        return False
    return (now_ms - parent["updated"]) / 60000.0 > PARENT_IDLE_MIN


def interrupt_argv(session_id):
    """The real opencode call, or the LANE_WATCH_INTERRUPT_CMD override (shell-split)."""
    override = os.environ.get("LANE_WATCH_INTERRUPT_CMD", "").strip()
    base = shlex.split(override) if override else ["opencode", "api", "session.interrupt"]
    return base + ["--param", "sessionID=" + session_id]


def with_windows_shim(argv):
    """CreateProcess only appends .exe; run npm-style .cmd/.bat shims through cmd /c."""
    if os.name != "nt" or not argv:
        return argv
    exe = shutil.which(argv[0])
    if exe and Path(exe).suffix.lower() in (".cmd", ".bat"):
        return ["cmd", "/c", exe] + argv[1:]
    return argv


def interrupt_ok(stdout):
    """True only when the output carries interrupted:true."""
    text = stdout or ""
    for chunk in [text] + text.splitlines():
        try:
            obj = json.loads(chunk)
        except ValueError:
            continue
        if isinstance(obj, dict) and obj.get("interrupted") is True:
            return True
    return re.search(r'"interrupted"\s*:\s*true', text) is not None


def run_interrupt(session_id):
    """One call, never retried. Returns (ok, error, stdout)."""
    argv = with_windows_shim(interrupt_argv(session_id))
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=INTERRUPT_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"{type(exc).__name__}: {exc}", ""
    stdout = proc.stdout or ""
    if proc.returncode != 0:
        detail = (proc.stderr or stdout).strip()
        return False, f"exit {proc.returncode}: {trunc(detail, 200)}", stdout
    if not interrupt_ok(stdout):
        return False, f"no interrupted:true in output: {trunc(stdout.strip(), 200)}", stdout
    return True, None, stdout


def interrupt_phase(stalls, child_by_id, by_child, conn, now_ms, seen, dry_run, deny_path):
    """Gate every stall, interrupt at most MAX_INTERRUPTS_PER_RUN, return one record."""
    record = {
        "dry_run": dry_run,
        "planned": [],
        "attempted": [],
        "ok": [],
        "failed": [],
        "skipped": [],
        "transitions": [],
        "denied": [],
        "deny_write_error": None,
    }
    ordered = sorted(stalls, key=lambda r: (-(r["silent_raw"] or 0.0), r["id"]))
    for row in ordered:
        sid = row["id"]
        if sid in seen:
            record["skipped"].append({"id": sid, "reason": "already interrupted"})
            continue
        if row["silent_raw"] is None or row["silent_raw"] < STALL_MIN:
            record["skipped"].append({"id": sid, "reason": "below 6m silence"})
            continue
        child = child_by_id.get(sid, {})
        if not stuck_within(by_child.get(sid, []), now_ms):
            record["skipped"].append({"id": sid, "reason": "no recent stuck event"})
            continue
        parent = read_session(conn, child.get("parent")) if child.get("parent") else None
        if parent is None:
            record["skipped"].append({"id": sid, "reason": "parent not found"})
            continue
        if not parent_inactive(parent, now_ms):
            record["skipped"].append({"id": sid, "reason": "parent active"})
            continue
        if len(record["planned"]) >= MAX_INTERRUPTS_PER_RUN:
            record["skipped"].append({"id": sid, "reason": "cap reached"})
            continue
        current = read_session(conn, sid)
        if current is None:
            record["skipped"].append({"id": sid, "reason": "session gone"})
            continue
        if current["outcome"] is not None:
            record["skipped"].append({"id": sid, "reason": f"already {current['outcome']}"})
            continue
        record["planned"].append(sid)
        if dry_run:
            continue
        record["attempted"].append(sid)
        ok, error, _stdout = run_interrupt(sid)
        after = read_session(conn, sid)
        record["transitions"].append(
            {
                "id": sid,
                "before": current["outcome"],
                "after": None if after is None else after["outcome"],
            }
        )
        if ok:
            record["ok"].append(sid)
            # A confirmed interrupt marks the child's provider for the rest of
            # the local day. Never let an unreadable/unwritable deny file break
            # the interrupt path.
            denied, deny_error = deny_after_interrupt(
                deny_path,
                row["provider"],
                row["silent_raw"] or 0.0,
                "; ".join(row["stall_reasons"]),
                now_ms,
            )
            provider_id = (row["provider"] or "").strip().lower() or "unknown"
            if deny_error is None and provider_id not in record["denied"]:
                record["denied"].append(provider_id)
            if deny_error is not None and record["deny_write_error"] is None:
                record["deny_write_error"] = deny_error
        else:
            record["failed"].append({"id": sid, "error": error})
    return record


def interrupt_event(record, now_ms):
    """The single watch.interrupt line for a run that attempted anything."""
    event = {
        "at": ms_iso(now_ms),
        "type": "watch.interrupt",
        "attempted": record["attempted"],
        "ok": record["ok"],
        "failed": record["failed"],
        "skipped": record["skipped"],
        "transitions": record["transitions"],
        "denied": record["denied"],
    }
    if record.get("deny_write_error"):
        event["deny_write_error"] = record["deny_write_error"]
    return event


def interrupt_summary(record):
    if record["dry_run"]:
        return f"interrupt=dry-run would={len(record['planned'])}"
    return (
        f"interrupt=attempted:{len(record['attempted'])} "
        f"ok:{len(record['ok'])} failed:{len(record['failed'])}"
    )


def interrupt_lines(record):
    out = [
        f"{'dry-run' if record['dry_run'] else 'interrupt'}: "
        f"planned={len(record['planned'])} attempted={len(record['attempted'])} "
        f"ok={len(record['ok'])} failed={len(record['failed'])} "
        f"skipped={len(record['skipped'])}"
    ]
    for sid in record["planned"]:
        if record["dry_run"]:
            out.append(f"  would interrupt {sid}")
        elif sid in record["ok"]:
            out.append(f"  interrupted {sid}")
    for item in record["failed"]:
        out.append(f"  failed {item['id']}: {item['error']}")
    for item in record["skipped"]:
        out.append(f"  skip {item['id']}: {item['reason']}")
    return out


# ---------------------------------------------------------------- main


def main(argv=None, now_ms=None):
    """CLI entry. now_ms is injectable so the 6-minute boundary can be proven exactly."""
    parser = argparse.ArgumentParser(
        description="Fleet-wide subagent stall watchdog (local DB + lane events, no network)."
    )
    parser.add_argument("--db", default=None, help=f"session DB (default {DEFAULT_DB})")
    parser.add_argument("--events", default=None, help=f"lane events JSONL (default {DEFAULT_EVENTS})")
    parser.add_argument("--state", default=None, help=f"state directory (default {DEFAULT_STATE})")
    parser.add_argument("--limit", type=float, default=LONG_RUNNING_MIN,
                        help="minutes a child may stay open before it is long_running (default 45)")
    parser.add_argument("--json", action="store_true", dest="json_out",
                        help="print the watch.json payload instead of the table")
    parser.add_argument("--quiet", action="store_true", help="print only the summary line")
    parser.add_argument("--interrupt", action="store_true",
                        help="interrupt stalled children whose parent is inactive (default off)")
    parser.add_argument("--dry-run", action="store_true",
                        help="evaluate --interrupt gates and print them, but call nothing")
    args = parser.parse_args(argv)

    if now_ms is None:
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    db_path = Path(args.db) if args.db else DEFAULT_DB
    events_path = Path(args.events) if args.events else DEFAULT_EVENTS
    state_dir = Path(args.state) if args.state else DEFAULT_STATE
    watch_path = state_dir / "watch.json"
    deny_path = state_dir / DENY_NAME

    conn = open_db(db_path)
    if conn is None:
        return 2
    try:
        try:
            children = load_children(conn)
        except sqlite3.Error as exc:
            print(f"lane-watch: cannot read session_v2 from {db_path}: {exc}", file=sys.stderr)
            return 2
    finally:
        conn.close()

    events = read_events(events_path)
    by_child = events_for_children(events, children)
    rows = [classify(child, by_child.get(child["id"], []), now_ms, args.limit) for child in children]

    stalls = [r for r in rows if r["stall"]]
    long_rows = [r for r in rows if r["long_running"]]
    providers = sorted(Counter(r["provider"] for r in rows).items(), key=lambda kv: (-kv[1], kv[0]))
    flagged = sorted(
        [r for r in rows if r["stall"] or r["long_running"]],
        key=lambda r: (not r["stall"], -(r["silent_min"] or 0.0), -(r["age_min"] or 0.0), r["id"]),
    )

    # One watch.stall line per session per stall episode. Ids still stalled stay
    # in the seen-set; an id that recovered (or closed) is dropped so a later
    # stall can alert again.
    alerted_before = set(read_seen(watch_path))
    stalled_ids = {r["id"] for r in stalls}
    kept = {sid for sid in alerted_before if sid in stalled_ids}
    fresh = [r for r in stalls if r["id"] not in kept][:MAX_ALERTS_PER_RUN]
    alert_lines = [
        {
            "at": ms_iso(now_ms),
            "type": "watch.stall",
            "session": r["id"],
            "agent": r["agent"],
            "lane": r["lane"],
            "silent_min": r["silent_min"],
            "reason": "; ".join(r["stall_reasons"]),
        }
        for r in fresh
    ]
    alerted_after = kept | {r["id"] for r in fresh}

    # Interrupt phase: re-read the DB, gate every stall, act at most five times.
    interrupted_before = read_interrupted(watch_path)
    open_ids = {r["id"] for r in rows}
    kept_interrupted = {sid for sid in interrupted_before if sid in open_ids}
    interrupt_record = None
    if args.interrupt or args.dry_run:
        iconn = open_db(db_path)
        if iconn is None:
            return 2
        try:
            interrupt_record = interrupt_phase(
                stalls,
                {c["id"]: c for c in children},
                by_child,
                iconn,
                now_ms,
                kept_interrupted,
                dry_run=args.dry_run or not args.interrupt,
                deny_path=deny_path,
            )
        except sqlite3.Error as exc:
            print(f"lane-watch: cannot re-read sessions for --interrupt: {exc}", file=sys.stderr)
            return 2
        finally:
            iconn.close()
    interrupted_after = kept_interrupted | (set(interrupt_record["ok"]) if interrupt_record else set())

    # The full open set for fleetLine: every open child from the DB, not just
    # the stalls, sorted by silence desc (the order the line shows). Capped so
    # watch.json stays small; open_total is the true count.
    open_sorted = sorted(rows, key=lambda r: (-(r["silent_raw"] or 0.0), r["id"]))
    open_entries = [
        {
            "session": r["id"],
            "agent": r["agent"],
            "provider": r["provider"],
            "model": r["model"],
            "lane": r["lane"],
            "age_min": r["age_min"],
            "silent_min": r["silent_min"],
            "stall": r["stall"],
        }
        for r in open_sorted[:OPEN_LIST_CAP]
    ]

    payload = {
        "at": ms_iso(now_ms),
        "children_open": len(rows),
        "open_total": len(rows),
        "open": open_entries,
        "stalls": [entry(r, "; ".join(r["stall_reasons"])) for r in stalls],
        "long_running": [entry(r, f"open {r['age_min']:.1f}m" if r["age_min"] is not None else "long_running")
                         for r in long_rows],
        "by_provider": dict(providers),
        "alerted": sorted(alerted_after),
        "interrupted": sorted(interrupted_after),
    }
    if interrupt_record is not None:
        payload["interrupt"] = {
            "dry_run": interrupt_record["dry_run"],
            "planned": interrupt_record["planned"],
            "attempted": interrupt_record["attempted"],
            "ok": interrupt_record["ok"],
            "failed": interrupt_record["failed"],
            "skipped": interrupt_record["skipped"],
            "transitions": interrupt_record["transitions"],
            "denied": interrupt_record["denied"],
        }
        if interrupt_record["deny_write_error"]:
            payload["interrupt"]["deny_write_error"] = interrupt_record["deny_write_error"]
    payload_text = json.dumps(payload, indent=2) + "\n"

    event_lines = alert_lines
    if interrupt_record is not None and interrupt_record["attempted"]:
        event_lines = alert_lines + [interrupt_event(interrupt_record, now_ms)]

    try:
        append_alerts(events_path, event_lines)
        write_atomic(watch_path, payload_text)
    except OSError as exc:
        print(f"lane-watch: cannot write state in {state_dir}: {exc}", file=sys.stderr)
        return 2

    summary = summary_line(len(rows), len(stalls), len(long_rows), providers)
    if args.json_out:
        sys.stdout.write(payload_text)
    elif args.quiet:
        if interrupt_record is not None:
            summary = summary + " " + interrupt_summary(interrupt_record)
        print(summary)
    else:
        for line in table_lines(flagged):
            print(line)
        print(summary)
        if interrupt_record is not None:
            for line in interrupt_lines(interrupt_record):
                print(line)

    return 1 if stalls else 0


if __name__ == "__main__":
    sys.exit(main())
