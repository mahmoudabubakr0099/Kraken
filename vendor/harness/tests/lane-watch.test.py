#!/usr/bin/env python3
"""Synthetic tests for scripts/lane-watch.py --interrupt.

stdlib only, no network, no real sessions: every fixture is a temp sqlite DB,
a temp events file and a stub interrupt command that only writes a log line.
Prints PASS/FAIL per check, a total, and exits 1 on any failure.
"""

import contextlib
import importlib.util
import io
import json
import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "lane-watch.py"
NOW = 1_800_000_000_000  # fixed epoch ms so the 6:00.0 boundary is exact
TOTAL = 0
FAILED = []


def check(name, ok, detail=""):
    global TOTAL
    TOTAL += 1
    if ok:
        print(f"PASS {name}")
    else:
        FAILED.append(name)
        print(f"FAIL {name}" + (f"  [{detail}]" if detail else ""))


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def load_watch():
    spec = importlib.util.spec_from_file_location("lane_watch_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def model_json(provider="freepi", model="deepseek-v4.1-flash"):
    return json.dumps({"providerID": provider, "id": model})


def child(cid, parent="ses_parent", silence_ms=7 * 60_000, provider="freepi",
          model="deepseek-v4.1-flash", outcome=None, age_ms=15 * 60_000):
    return {
        "id": cid, "parent": parent, "silence_ms": silence_ms, "provider": provider,
        "model": model, "outcome": outcome, "age_ms": age_ms,
    }


def retry_event(session, ago_ms, status=429, kind="provider.error"):
    return {
        "at": iso(NOW - ago_ms), "session": session, "type": kind,
        "errorType": "provider.rate-limit", "httpStatus": status,
    }


def make_fixture(root, children, parents=(), events=()):
    """children: child() dicts; parents: {id, updated, outcome}; events: raw dicts."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    db = root / "opencode.db"
    conn = sqlite3.connect(db)
    conn.execute(
        "create table session_v2 (id text primary key, parent_id text, agent text, "
        "model text, time_created integer, time_updated integer, idle_outcome text)"
    )
    for p in parents:
        conn.execute(
            "insert into session_v2 values (?,?,?,?,?,?,?)",
            (p["id"], None, "kraken", model_json("opencode", "subq-savant-1.4-free"),
             NOW - 3_600_000, p.get("updated", NOW - 3_600_000), p.get("outcome")),
        )
    for c in children:
        conn.execute(
            "insert into session_v2 values (?,?,?,?,?,?,?)",
            (c["id"], c["parent"], "build", model_json(c["provider"], c["model"]),
             NOW - c["age_ms"], NOW - c["silence_ms"], c["outcome"]),
        )
    conn.commit()
    conn.close()
    events_path = root / "lane-events.jsonl"
    with open(events_path, "w", encoding="utf-8") as handle:
        for rec in events:
            handle.write(json.dumps(rec) + "\n")
    return db, events_path


def make_stub(root, mode="ok"):
    """A temp .py interrupt stub: logs sessionID args, prints interrupted:true."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    log = root / "stub.log"
    stub = root / "stub_interrupt.py"
    stub.write_text(
        "import json, sys\n"
        "args = sys.argv[1:]\n"
        "sid = ''\n"
        "for i, a in enumerate(args):\n"
        "    if a.startswith('sessionID='):\n"
        "        sid = a.split('=', 1)[1]\n"
        "    elif a == '--param' and i + 1 < len(args) and args[i + 1].startswith('sessionID='):\n"
        "        sid = args[i + 1].split('=', 1)[1]\n"
        f"with open({str(log)!r}, 'a', encoding='utf-8') as f:\n"
        "    f.write(sid + '\\n')\n"
        f"if {mode!r} == 'fail':\n"
        "    sys.stderr.write('stub refused\\n')\n"
        "    sys.exit(1)\n"
        "print(json.dumps({'interrupted': True}))\n",
        encoding="utf-8",
    )
    return stub, log


def stub_cmd(stub):
    return f'"{sys.executable}" "{stub}"'


def run_watch(module, db, events, state, extra=(), cmd=None):
    argv = ["--db", str(db), "--events", str(events), "--state", str(state)] + list(extra)
    old = os.environ.get("LANE_WATCH_INTERRUPT_CMD")
    if cmd is not None:
        os.environ["LANE_WATCH_INTERRUPT_CMD"] = cmd
    else:
        os.environ.pop("LANE_WATCH_INTERRUPT_CMD", None)
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            rc = module.main(argv, now_ms=NOW)
    finally:
        if old is None:
            os.environ.pop("LANE_WATCH_INTERRUPT_CMD", None)
        else:
            os.environ["LANE_WATCH_INTERRUPT_CMD"] = old
    return rc, buf.getvalue()


def event_lines(path):
    try:
        text = Path(path).read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def stub_calls(log):
    try:
        return [line for line in Path(log).read_text(encoding="utf-8").splitlines() if line]
    except FileNotFoundError:
        return []


def interrupt_lines(events_path):
    return [e for e in event_lines(events_path) if e.get("type") == "watch.interrupt"]


# ---------------------------------------------------------------- tests


def test_dry_run(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root)
    rc, out = run_watch(module, db, events, root / "state", ["--interrupt", "--dry-run"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    check("1 dry-run: exit is 1 (a stall exists)", rc == 1, f"rc={rc}")
    check("1 dry-run: 0 interrupts attempted", stub_calls(log) == [], stub_calls(log))
    check("1 dry-run: output lists what it would do", "would interrupt ses_child_a" in out, out)
    check("1 dry-run: no watch.interrupt line appended", interrupt_lines(events) == [])
    check(
        "1 dry-run: record has planned=1 attempted=0",
        doc["interrupt"]["planned"] == ["ses_child_a"] and doc["interrupt"]["attempted"] == [],
        doc["interrupt"],
    )


def test_default_off(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", [], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    check("2 no --interrupt: 0 attempts", stub_calls(log) == [], stub_calls(log))
    check("2 no --interrupt: no interrupt record", "interrupt" not in doc, sorted(doc))
    check("2 no --interrupt: no watch.interrupt line", interrupt_lines(events) == [])


def test_qualifying(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    lines = interrupt_lines(events)
    check("3 qualifying: exactly 1 attempt", stub_calls(log) == ["ses_child_a"], stub_calls(log))
    check(
        "3 qualifying: 1 ok, 0 failed",
        doc["interrupt"]["ok"] == ["ses_child_a"] and doc["interrupt"]["failed"] == [],
        doc["interrupt"],
    )
    check("3 qualifying: one watch.interrupt line", len(lines) == 1, lines)
    check(
        "3 qualifying: transition recorded (None -> None, stub does not touch the DB)",
        lines and lines[0]["transitions"] == [{"id": "ses_child_a", "before": None, "after": None}],
        lines[0]["transitions"] if lines else None,
    )


def test_active_parent(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")],
        [{"id": "ses_parent", "updated": NOW - 30_000, "outcome": None}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    skipped = {s["id"]: s["reason"] for s in doc["interrupt"]["skipped"]}
    check("4 parent updated 30s ago: 0 attempts", stub_calls(log) == [], stub_calls(log))
    check("4 parent updated 30s ago: skipped reason", skipped.get("ses_child_a") == "parent active", skipped)


def test_no_stuck_event(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}], []
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    skipped = {s["id"]: s["reason"] for s in doc["interrupt"]["skipped"]}
    check("5 healthy provider, no stuck event: 0 attempts", stub_calls(log) == [], stub_calls(log))
    check(
        "5 healthy provider, no stuck event: skipped reason",
        skipped.get("ses_child_a") == "no recent stuck event", skipped,
    )


def test_stub_failure(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root, mode="fail")
    rc, _out = run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    rec = doc["interrupt"]
    lines = interrupt_lines(events)
    check("6 failing stub: run still exits 1", rc == 1, f"rc={rc}")
    check("6 failing stub: attempted exactly once, never retried", len(stub_calls(log)) == 1, stub_calls(log))
    check(
        "6 failing stub: recorded as failed, not ok",
        rec["ok"] == [] and len(rec["failed"]) == 1 and rec["failed"][0]["id"] == "ses_child_a",
        rec,
    )
    check(
        "6 failing stub: failure carries the exit error",
        lines and lines[0]["failed"] and "exit 1" in lines[0]["failed"][0]["error"],
        lines[0]["failed"] if lines else None,
    )


def test_cap(module, root):
    children = [child(f"ses_child_{i:02d}") for i in range(7)]
    events_in = [retry_event(c["id"], 6 * 60_000) for c in children]
    db, events = make_fixture(
        root, children, [{"id": "ses_parent", "outcome": "succeeded"}], events_in
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    doc = read_json(root / "state" / "watch.json")
    rec = doc["interrupt"]
    check("7 seven stalls: at most 5 attempts", len(stub_calls(log)) <= 5, stub_calls(log))
    check("7 seven stalls: exactly 5 attempted", len(rec["attempted"]) == 5, rec["attempted"])
    check("7 seven stalls: 2 skipped for the cap", [s["reason"] for s in rec["skipped"]].count("cap reached") == 2, rec["skipped"])


def test_dedupe_two_runs(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a")], [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    stub, log = make_stub(root)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    first = stub_calls(log)
    run_watch(module, db, events, root / "state", ["--interrupt"], stub_cmd(stub))
    second = stub_calls(log)
    doc = read_json(root / "state" / "watch.json")
    skipped = {s["id"]: s["reason"] for s in doc["interrupt"]["skipped"]}
    check("8 dedupe: first run interrupts once", first == ["ses_child_a"], first)
    check("8 dedupe: second run does not re-interrupt", second == first, second)
    check("8 dedupe: second run skips as already interrupted", skipped.get("ses_child_a") == "already interrupted", skipped)
    check("8 dedupe: only one watch.interrupt line total", len(interrupt_lines(events)) == 1, interrupt_lines(events))
    check("8 dedupe: interrupted id persisted in watch.json", doc["interrupted"] == ["ses_child_a"], doc["interrupted"])


def test_boundary(module, root):
    results = {}
    for label, silence in (("5:59.9", 359_900), ("6:00.0", 360_000)):
        sub = Path(root) / label.replace(":", "")
        db, events = make_fixture(
            sub, [child("ses_child_b", silence_ms=silence)],
            [{"id": "ses_parent", "outcome": "succeeded"}],
            [retry_event("ses_child_b", silence)],
        )
        stub, log = make_stub(sub)
        run_watch(module, db, events, sub / "state", ["--interrupt"], stub_cmd(stub))
        results[label] = stub_calls(log)
    check("9 boundary: 5:59.9 is not interrupted", results["5:59.9"] == [], results)
    check("9 boundary: 6:00.0 is interrupted", results["6:00.0"] == ["ses_child_b"], results)


def test_deny_mark(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a", provider="freepi")],
        [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    state = root / "state"
    state.mkdir(parents=True, exist_ok=True)
    (state / "deny-providers.json").write_text(
        json.dumps({"providers": ["deepai-free"], "until": iso(NOW + 3_600_000),
                    "reasons": {"deepai-free": "already busy"}}),
        encoding="utf-8",
    )
    stub, _log = make_stub(root)
    run_watch(module, db, events, state, ["--interrupt"], stub_cmd(stub))
    doc = read_json(state / "deny-providers.json")
    until_ms = module.iso_ms(doc.get("until"))
    lines = interrupt_lines(events)
    check("10 deny: interrupted provider marked", "freepi" in doc.get("providers", []), doc)
    check("10 deny: until is in the future", until_ms is not None and until_ms > NOW, doc.get("until"))
    check("10 deny: second provider preserved", "deepai-free" in doc.get("providers", []), doc)
    check(
        "10 deny: reason names the stall",
        "interrupted after 7.0m stall" in doc.get("reasons", {}).get("freepi", ""),
        doc.get("reasons"),
    )
    check("10 deny: event records denied", bool(lines) and lines[0].get("denied") == ["freepi"], lines)


def test_deny_expired_replaced(module, root):
    db, events = make_fixture(
        root, [child("ses_child_a", provider="freepi")],
        [{"id": "ses_parent", "outcome": "succeeded"}],
        [retry_event("ses_child_a", 6 * 60_000)],
    )
    state = root / "state"
    state.mkdir(parents=True, exist_ok=True)
    (state / "deny-providers.json").write_text(
        json.dumps({"providers": ["stale-provider"], "until": iso(NOW - 60_000),
                    "reasons": {"stale-provider": "yesterday"}}),
        encoding="utf-8",
    )
    stub, _log = make_stub(root)
    run_watch(module, db, events, state, ["--interrupt"], stub_cmd(stub))
    doc = read_json(state / "deny-providers.json")
    check(
        "11 deny: expired file replaced, not merged",
        doc.get("providers") == ["freepi"] and "stale-provider" not in doc.get("reasons", {}),
        doc,
    )


def test_open_list(module, root):
    # 55 open children with distinct silences: open[] must be capped at 50,
    # sorted by silent desc, and open_total must keep the true count.
    children = [
        child(f"ses_open_{i:02d}", silence_ms=(i + 1) * 60_000, age_ms=(i + 30) * 60_000)
        for i in range(55)
    ]
    db, events = make_fixture(root, children, [{"id": "ses_parent", "outcome": "succeeded"}], [])
    run_watch(module, db, events, root / "state", [])
    doc = read_json(root / "state" / "watch.json")
    opened = doc.get("open")
    check("12 open: open[] present and capped at 50 of 55",
          isinstance(opened, list) and len(opened) == 50, len(opened) if isinstance(opened, list) else opened)
    check("12 open: open_total is the true row count even when capped",
          doc.get("open_total") == 55, doc.get("open_total"))
    check("12 open: children_open keeps its old meaning (all rows)",
          doc.get("children_open") == 55, doc.get("children_open"))
    silents = [e.get("silent_min") for e in opened or []]
    check("12 open: sorted by silent desc",
          silents == sorted(silents, reverse=True), silents[:5])
    first = (opened or [{}])[0]
    check(
        "12 open: entry carries the full id, lane, agent, age and stall flag",
        first.get("session") == "ses_open_54"
        and first.get("lane") == "build@freepi/deepseek-v4.1-flash"
        and first.get("agent") == "build"
        and first.get("age_min") is not None
        and first.get("stall") is True,
        first,
    )


def main():
    module = load_watch()
    with tempfile.TemporaryDirectory(prefix="lane-watch-test-") as td:
        root = Path(td)
        test_dry_run(module, root / "1")
        test_default_off(module, root / "2")
        test_qualifying(module, root / "3")
        test_active_parent(module, root / "4")
        test_no_stuck_event(module, root / "5")
        test_stub_failure(module, root / "6")
        test_cap(module, root / "7")
        test_dedupe_two_runs(module, root / "8")
        test_boundary(module, root / "9")
        test_deny_mark(module, root / "10")
        test_deny_expired_replaced(module, root / "11")
        test_open_list(module, root / "12")
    print()
    print(f"TOTAL {TOTAL} PASSED {TOTAL - len(FAILED)} FAILED {len(FAILED)}")
    if FAILED:
        print("FAILED: " + ", ".join(FAILED))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
