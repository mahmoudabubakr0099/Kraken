#!/usr/bin/env python3
"""Synthetic tests for scripts/lane-daily-check.py.

stdlib only, no network: a local http.server on 127.0.0.1 stands in for every
provider (200, 429, 401, 500 and one that sleeps past the timeout). Every config
is a temp JSONC file with // comments, trailing commas and an http:// baseURL,
so the string-aware comment stripping is exercised on every run.
Prints PASS/FAIL per check, a total, and exits 1 on any failure.
"""

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "lane-daily-check.py"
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


def now_utc():
    return datetime.now(timezone.utc)


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def load_module():
    spec = importlib.util.spec_from_file_location("lane_daily_check_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------- stub server


class StubHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        mode = self.path.strip("/").split("/")[0]
        if mode == "ok":
            status, body = 200, '{"id":"ok"}'
        elif mode == "limited":
            status, body = 429, '{"error":"spare capacity is busy"}'
        elif mode == "quota":
            status, body = 400, '{"error":"quota exhausted"}'
        elif mode == "auth":
            status, body = 401, '{"error":"invalid api key"}'
        elif mode == "boom":
            status, body = 500, '{"error":"internal"}'
        elif mode == "slow":
            time.sleep(3)
            status, body = 200, '{"id":"slow"}'
        else:
            status, body = 404, '{"error":"no such stub"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass


def start_server():
    server = ThreadingHTTPServer(("127.0.0.1", 0), StubHandler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


# ---------------------------------------------------------------- fixtures


def write_config(path, base, providers):
    lines = [
        "{",
        "  // stub providers for the daily check",
        '  "providers": {',
    ]
    for pid, (mode, api_key) in providers.items():
        lines += [
            f'    "{pid}": {{',
            f'      "settings": {{"baseURL": "{base}/{mode}", "apiKey": "{api_key}"}},',
            '      "models": {"m-one": {"name": "first"}, "m-two": {}}',
            "    },",
        ]
    lines += ["  },", "}"]
    Path(path).write_text("\n".join(lines), encoding="utf-8")


def scenario(root, base, providers, events=(), deny_before=None):
    root = Path(root)
    state = root / "state"
    state.mkdir(parents=True, exist_ok=True)
    config = root / "opencode.jsonc"
    write_config(config, base, providers)
    if events:
        (state / "lane-events.jsonl").write_text(
            "".join(json.dumps(rec) + "\n" for rec in events), encoding="utf-8"
        )
    if deny_before is not None:
        (state / "deny-providers.json").write_text(json.dumps(deny_before), encoding="utf-8")
    return config, state


def run_main(module, argv):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        rc = module.main(argv)
    return rc, buf.getvalue()


def run_check(module, config, state, extra=()):
    return run_main(module, ["--config", str(config), "--state", str(state)] + list(extra))


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def deny_doc(state):
    return read_json(Path(state) / "deny-providers.json")


def future_until(doc):
    until = doc.get("until")
    if not isinstance(until, str):
        return False
    try:
        return datetime.fromisoformat(until.replace("Z", "+00:00")) > now_utc()
    except ValueError:
        return False


def retry_event(ago_min, provider, status=429, kind="provider.error"):
    return {
        "at": iso(now_utc() - timedelta(minutes=ago_min)),
        "type": kind,
        "provider": provider,
        "lane": f"build@{provider}/m-one",
        "httpStatus": status,
    }


# ---------------------------------------------------------------- tests


def test_429_marked(module, root, base):
    config, state = scenario(root, base, {"limited": ("limited", "k1")})
    rc, out = run_check(module, config, state)
    doc = deny_doc(state)
    check("1 429: exit 0", rc == 0, f"rc={rc} out={out}")
    check("1 429: provider marked", doc.get("providers") == ["limited"], doc)
    check("1 429: until in the future", future_until(doc), doc.get("until"))
    check("1 429: reason carries status + body", doc.get("reasons", {}).get("limited", "").startswith("429"), doc.get("reasons"))
    check("1 JSONC with // comments and http:// baseURL parsed", rc == 0, out)


def test_401_marked(module, root, base):
    config, state = scenario(root, base, {"authy": ("auth", "k2")})
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("2 401: exit 0", rc == 0, f"rc={rc}")
    check("2 401: auth-broken provider marked", doc.get("providers") == ["authy"], doc)
    check("2 401: reason carries 401", doc.get("reasons", {}).get("authy", "").startswith("401"), doc.get("reasons"))


def test_500_unknown(module, root, base):
    config, state = scenario(root, base, {"flaky": ("boom", "k3"), "okp": ("ok", "k4")})
    rc, out = run_check(module, config, state)
    doc = deny_doc(state)
    check("3 500: exit 0 (a probe was usable)", rc == 0, f"rc={rc}")
    check("3 500: not marked", "flaky" not in doc.get("providers", []), doc)
    check("3 500: classified unknown", "unknown" in out, out)


def test_timeout_unknown(module, root, base):
    config, state = scenario(root, base, {"slow": ("slow", "k5"), "okp": ("ok", "k6")})
    started = time.monotonic()
    rc, out = run_check(module, config, state, ["--timeout", "1"])
    elapsed = time.monotonic() - started
    doc = deny_doc(state)
    check("4 timeout: exit 0", rc == 0, f"rc={rc}")
    check("4 timeout: not marked", "slow" not in doc.get("providers", []), doc)
    check("4 timeout: probe really timed out (<3s)", elapsed < 3, f"{elapsed:.1f}s")
    check("4 timeout: classified unknown", "unknown" in out, out)


def test_old_429_does_not_blacklist(module, root, base):
    config, state = scenario(
        root, base, {"okp": ("ok", "k7")}, events=[retry_event(90, "okp")]
    )
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("5 200 + 90m-old 429: exit 0", rc == 0, f"rc={rc}")
    check("5 200 + 90m-old 429: marked healthy", doc.get("providers") == [], doc)


def test_fresh_429_overrides_200(module, root, base):
    config, state = scenario(
        root, base, {"okp": ("ok", "k8")}, events=[retry_event(10, "okp")]
    )
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("6 200 + 10m-old 429: exit 0", rc == 0, f"rc={rc}")
    check("6 200 + 10m-old 429: marked limited", doc.get("providers") == ["okp"], doc)
    check("6 200 + 10m-old 429: reason names evidence", "evidence" in doc.get("reasons", {}).get("okp", ""), doc.get("reasons"))


def test_expired_deny_dropped(module, root, base):
    expired = {"providers": ["stale"], "until": iso(now_utc() - timedelta(hours=1)), "reasons": {"stale": "yesterday"}}
    config, state = scenario(root, base, {"okp": ("ok", "k9")}, deny_before=expired)
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("7 expired deny: exit 0", rc == 0, f"rc={rc}")
    check("7 expired deny: stale provider dropped", doc.get("providers") == [], doc)
    check("7 expired deny: stale reason dropped", "stale" not in doc.get("reasons", {}), doc)


def test_all_clear(module, root, base):
    config, state = scenario(root, base, {"ok1": ("ok", "k10"), "ok2": ("ok", "k11")})
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("8 all healthy: exit 0", rc == 0, f"rc={rc}")
    check("8 all healthy: explicit all-clear", doc.get("providers") == [] and doc.get("reasons") == {}, doc)
    check("8 all healthy: until still set", future_until(doc), doc.get("until"))


def test_dry_run_changes_nothing(module, root, base):
    before = {"providers": ["previous"], "until": iso(now_utc() + timedelta(hours=2)), "reasons": {"previous": "keep"}}
    config, state = scenario(root, base, {"limited": ("limited", "k12")}, deny_before=before)
    path = Path(state) / "deny-providers.json"
    original = path.read_bytes()
    rc, _out = run_check(module, config, state, ["--dry-run"])
    check("9 dry-run: exit 0", rc == 0, f"rc={rc}")
    check("9 dry-run: file byte-identical", path.read_bytes() == original, path.read_text(encoding="utf-8"))


def test_malformed_jsonc(module, root):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    config = root / "broken.jsonc"
    config.write_text('{ "providers": { "x": ', encoding="utf-8")
    state = root / "state"
    rc, out = run_check(module, config, state)
    check("10 malformed JSONC: exit 1", rc == 1, f"rc={rc} out={out}")
    check("10 malformed JSONC: nothing written", not (state / "deny-providers.json").exists(), state)


def test_body_hint_marks(module, root, base):
    config, state = scenario(root, base, {"quotap": ("quota", "k13")})
    rc, _out = run_check(module, config, state)
    doc = deny_doc(state)
    check("11 400 quota body: exit 0", rc == 0, f"rc={rc}")
    check("11 400 quota body: marked limited", doc.get("providers") == ["quotap"], doc)


def main():
    module = load_module()
    server, port = start_server()
    base = f"http://127.0.0.1:{port}"
    try:
        with tempfile.TemporaryDirectory(prefix="lane-daily-check-test-") as td:
            root = Path(td)
            test_429_marked(module, root / "1", base)
            test_401_marked(module, root / "2", base)
            test_500_unknown(module, root / "3", base)
            test_timeout_unknown(module, root / "4", base)
            test_old_429_does_not_blacklist(module, root / "5", base)
            test_fresh_429_overrides_200(module, root / "6", base)
            test_expired_deny_dropped(module, root / "7", base)
            test_all_clear(module, root / "8", base)
            test_dry_run_changes_nothing(module, root / "9", base)
            test_malformed_jsonc(module, root / "10")
            test_body_hint_marks(module, root / "11", base)
    finally:
        server.shutdown()
        server.server_close()
    print()
    print(f"TOTAL {TOTAL} PASSED {TOTAL - len(FAILED)} FAILED {len(FAILED)}")
    if FAILED:
        print("FAILED: " + ", ".join(FAILED))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
