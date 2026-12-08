#!/usr/bin/env python3
"""Daily provider probe: mark the rate-limited (and auth-broken) for the local day.

Reads (local only, no DB, no `opencode api`):
  opencode.jsonc                providers -> settings.baseURL, apiKey, first model id
                                (JSONC: // comments and trailing commas are stripped
                                by a string-aware scanner, never a whole-file regex)
  state/lane/lane-events.jsonl   recent 429 provider.retry/provider.error/session.retry

Writes:
  state/lane/deny-providers.json atomic (tmp + os.replace):
                                {"providers":[...], "until":"<next local midnight, UTC>",
                                 "reasons":{provider: "status <first 120 chars of body>"}}

Probes run sequentially (free-pi allows one request at a time) against
<baseURL>/chat/completions with max_tokens=1. A 5xx, timeout or connection error
is `unknown` and never denies a lane. 429 evidence from the event log marks a
provider too, but it only overrides a healthy (200) probe when the newest 429 is
within 60 min; a 24 h old 429 must not blacklist a lane that answers again.

Exit codes: 0 = policy written (even an all-clear), 1 = config unreadable,
2 = refused to write (every probe unknown and no 429 evidence, or write failed).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

# ---------------------------------------------------------------- constants

CONFIG_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = CONFIG_ROOT / "opencode.jsonc"
DEFAULT_STATE = CONFIG_ROOT / "state" / "lane"
DENY_NAME = "deny-providers.json"
EVENTS_NAME = "lane-events.jsonl"

LOCAL_UTC_OFFSET_HOURS = 2  # Cairo (UTC+2): the local day boundary used by the deny file
DEFAULT_TIMEOUT_S = 12.0
EVIDENCE_WINDOW_MS = 24 * 60 * 60 * 1000
# A passing probe outranks older history. 15 minutes is the window where a
# 429 still describes the current capacity; beyond it a 200 means the lane
# works now. Was 60m, which denied the main lane for a whole day on a
# 51-minute-old 429 while the probe answered 200.
FRESH_429_MS = 15 * 60 * 1000

RETRY_TYPES = frozenset({"provider.retry", "session.retry", "provider.error"})
RATE_HINT = re.compile(r"quota|credits|spare capacity|rate limit|too many requests", re.IGNORECASE)
DENY_VERDICTS = frozenset({"rate_limited", "auth_broken"})
USABLE_VERDICTS = frozenset({"healthy", "rate_limited", "auth_broken", "broken_config"})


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


def next_local_midnight_utc(now_ms, offset_hours=LOCAL_UTC_OFFSET_HOURS):
    """End of the current local day (Cairo, UTC+2) as an ISO-8601 UTC instant."""
    offset = timedelta(hours=offset_hours)
    local = datetime.fromtimestamp(now_ms / 1000, tz=timezone.utc) + offset
    midnight_local = datetime(local.year, local.month, local.day, tzinfo=timezone.utc) + timedelta(days=1)
    return (midnight_local - offset).strftime("%Y-%m-%dT%H:%M:%SZ")


def trunc(text, width):
    text = " ".join(str(text or "").split())
    return text if len(text) <= width else text[: width - 2] + ".."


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


def strip_jsonc(text):
    """String-aware removal of // line comments, then of trailing commas."""
    out = []
    i, n = 0, len(text)
    in_str, esc = False, False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] not in "\r\n":
                i += 1
            continue
        out.append(ch)
        i += 1

    result = []
    in_str, esc = False, False
    j = 0
    while j < len(out):
        ch = out[j]
        if in_str:
            result.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            j += 1
            continue
        if ch == '"':
            in_str = True
            result.append(ch)
            j += 1
            continue
        if ch == ",":
            k = j + 1
            while k < len(out) and out[k] in " \t\r\n":
                k += 1
            if k < len(out) and out[k] in "}]":
                j += 1
                continue
        result.append(ch)
        j += 1
    return "".join(result)


def load_config(path):
    """JSONC -> dict. Raises OSError when unreadable, ValueError when malformed."""
    return json.loads(strip_jsonc(Path(path).read_text(encoding="utf-8")))


# ---------------------------------------------------------------- provider list


def first_model(models):
    if isinstance(models, dict):
        for key, value in models.items():
            if isinstance(key, str) and key.strip():
                return key.strip(), (value if isinstance(value, dict) else {})
    return None, {}


def resolve_key(settings, body, environ):
    key = settings.get("apiKey")
    if isinstance(key, str) and key.strip():
        return key.strip()
    envs = body.get("env")
    if isinstance(envs, list):
        for name in envs:
            if isinstance(name, str) and environ.get(name):
                return environ[name]
    return None


def provider_specs(cfg, environ):
    """Every dispatchable provider in config order, plus the built-in `opencode`."""
    specs = []
    providers = cfg.get("providers")
    if not isinstance(providers, dict):
        providers = {}
    for pid, body in providers.items():
        if not isinstance(pid, str) or not isinstance(body, dict):
            continue
        settings = body.get("settings")
        if not isinstance(settings, dict):
            continue
        base = settings.get("baseURL")
        if not isinstance(base, str) or not base.strip():
            continue
        model, _model_body = first_model(body.get("models"))
        key = resolve_key(settings, body, environ)
        headers = body.get("headers") if isinstance(body.get("headers"), dict) else {}
        if not model:
            skip = "unprobeable: no model advertised"
        elif not key:
            skip = "unprobeable: no apiKey in settings or env"
        else:
            skip = None
        specs.append(
            {
                "id": pid.strip().lower(),
                "base_url": base.strip(),
                "api_key": key,
                "model": model,
                "headers": headers,
                "probe": skip is None,
                "skip_reason": skip,
            }
        )

    if not any(spec["id"] == "opencode" for spec in specs):
        entry = providers.get("opencode") if isinstance(providers.get("opencode"), dict) else {}
        settings = entry.get("settings") if isinstance(entry.get("settings"), dict) else {}
        key = resolve_key(settings, entry, environ) or environ.get("OPENCODE_API_KEY")
        base = settings.get("baseURL")
        model, _ = first_model(entry.get("models"))
        if not key:
            skip = "unprobeable: no apiKey in config or environment"
        elif not isinstance(base, str) or not base.strip():
            skip = "unprobeable: credential found but no settings.baseURL"
        elif not model:
            skip = "unprobeable: no model advertised"
        else:
            skip = None
        specs.append(
            {
                "id": "opencode",
                "base_url": base.strip() if isinstance(base, str) and base.strip() else None,
                "api_key": key,
                "model": model,
                "headers": {},
                "probe": skip is None,
                "skip_reason": skip,
            }
        )
    return specs


# ---------------------------------------------------------------- probing


def probe(spec, timeout):
    """One POST to <baseURL>/chat/completions. Returns (status|None, body text)."""
    url = spec["base_url"].rstrip("/") + "/chat/completions"
    payload = json.dumps(
        {
            "model": spec["model"],
            "messages": [{"role": "user", "content": "ok"}],
            "max_tokens": 1,
            "stream": False,
        }
    ).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    for name, value in (spec.get("headers") or {}).items():
        if isinstance(name, str) and isinstance(value, str):
            headers[name] = value
    if spec.get("api_key"):
        headers["Authorization"] = f"Bearer {spec['api_key']}"
    request = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8", "replace")
        except OSError:
            body = ""
        return exc.code, body
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return None, f"{type(exc).__name__}: {exc}"


def classify(status, body):
    """Probe verdict. 5xx/timeout/connection error stay unknown: never deny on unknown."""
    if status is None:
        return "unknown"
    if status == 200:
        return "healthy"
    if status >= 500:
        return "unknown"
    if status == 429 or RATE_HINT.search(body or ""):
        return "rate_limited"
    if status in (401, 403):
        return "auth_broken"
    if 400 <= status < 500:
        return "broken_config"
    return "unknown"


def probe_reason(status, body):
    if status is None:
        return trunc(body, 120)
    return f"{status} {trunc(body, 120)}".strip()


# ---------------------------------------------------------------- 429 evidence


def read_events(path):
    events = []
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return events
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if isinstance(rec, dict):
            events.append(rec)
    return events


def is_429(rec):
    if rec.get("type") not in RETRY_TYPES:
        return False
    for key in ("status", "httpStatus", "statusCode"):
        value = rec.get(key)
        if isinstance(value, bool) or value is None:
            continue
        try:
            if int(float(value)) == 429:
                return True
        except (TypeError, ValueError):
            continue
    return False


def event_provider(rec):
    """Provider for a 429 record: explicit field, else the lane 'agent@provider/model'."""
    prov = rec.get("provider")
    if isinstance(prov, str) and prov.strip() and prov.strip().lower() != "unknown":
        return prov.strip().lower()
    lane = rec.get("lane")
    if isinstance(lane, str) and "@" in lane:
        pid = lane.split("@", 1)[1].split("/", 1)[0].strip().lower()
        if pid and pid != "unknown":
            return pid
    return None


def evidence_429(path, now_ms):
    """provider -> newest 429 retry/error record from the last 24 h."""
    newest = {}
    for rec in read_events(path):
        if not is_429(rec):
            continue
        at = iso_ms(rec.get("at"))
        if at is None or now_ms - at > EVIDENCE_WINDOW_MS:
            continue
        provider = event_provider(rec)
        if not provider:
            continue
        if provider not in newest or at > newest[provider]["ms"]:
            newest[provider] = {
                "ms": at,
                "at": ms_iso(at),
                "type": rec.get("type") or "retry",
            }
    return newest


def decide(verdict, evidence, now_ms):
    """Merge evidence into a probe verdict. Returns (final verdict, override reason).

    A live probe outranks history. A provider that just answered 200 is usable
    now; an earlier 429 explains a past stop, it does not overrule a passing
    probe (observed: tokenrouter answered 200 while a 51-minute-old 429 marked it
    rate_limited, which would have denied the main lane for a whole day).
    Evidence only fills in for a probe that could not answer, and only inside
    FRESH_429_MS - older records are context, not a verdict.
    """
    if verdict == "healthy":
        if evidence is not None and now_ms - evidence["ms"] <= FRESH_429_MS:
            age = int((now_ms - evidence["ms"]) / 60000)
            return "rate_limited", f"429 evidence {age}m ago ({evidence['type']}), probe passed"
        return "healthy", None
    if verdict == "unknown":
        if evidence is not None and now_ms - evidence["ms"] <= FRESH_429_MS:
            age = int((now_ms - evidence["ms"]) / 60000)
            return "rate_limited", f"429 evidence {age}m ago ({evidence['type']}), probe inconclusive"
        return "unknown", None
    return verdict, None


# ---------------------------------------------------------------- output


def table_lines(rows):
    head = f"{'PROVIDER':<16} {'STATUS':>6}  {'VERDICT':<13} REASON"
    out = [head]
    for row in rows:
        status = "-" if row["status"] is None else str(row["status"])
        out.append(
            f"{trunc(row['provider'], 16):<16} {status:>6}  {row['verdict']:<13} {row['reason']}"
        )
    return out


def summary_line(rows, policy, dry_run):
    counts = {}
    for row in rows:
        counts[row["verdict"]] = counts.get(row["verdict"], 0) + 1
    parts = " ".join(f"{key}:{counts[key]}" for key in sorted(counts))
    deny = ",".join(policy["providers"]) or "-"
    return (
        f"probed={len(rows)} {parts} deny={deny} until={policy['until']}"
        + (" dry-run" if dry_run else "")
    )


# ---------------------------------------------------------------- main


def main(argv=None, now_ms=None):
    parser = argparse.ArgumentParser(
        description="Probe every dispatchable provider once a day and mark the limited ones."
    )
    parser.add_argument("--json", action="store_true", dest="json_out",
                        help="print the probe rows and the would-be deny policy as JSON")
    parser.add_argument("--dry-run", action="store_true",
                        help="probe and print, but write nothing")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S,
                        help=f"per-probe timeout in seconds (default {DEFAULT_TIMEOUT_S:g})")
    parser.add_argument("--config", default=None, help=f"JSONC config (default {DEFAULT_CONFIG})")
    parser.add_argument("--state", default=None, help=f"state directory (default {DEFAULT_STATE})")
    args = parser.parse_args(argv)

    if now_ms is None:
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    config_path = Path(args.config) if args.config else DEFAULT_CONFIG
    state_dir = Path(args.state) if args.state else DEFAULT_STATE
    events_path = state_dir / EVENTS_NAME
    deny_path = state_dir / DENY_NAME

    try:
        cfg = load_config(config_path)
    except (OSError, ValueError) as exc:
        print(f"lane-daily-check: cannot read config {config_path}: {exc}", file=sys.stderr)
        return 1
    if not isinstance(cfg, dict):
        print(f"lane-daily-check: config {config_path} is not a JSON object", file=sys.stderr)
        return 1

    specs = provider_specs(cfg, os.environ)
    evidence = evidence_429(events_path, now_ms)

    rows = []
    for spec in specs:  # sequential on purpose: free-pi allows one request at a time
        if not spec["probe"]:
            rows.append(
                {
                    "provider": spec["id"],
                    "model": spec["model"],
                    "status": None,
                    "probe_verdict": "unprobeable",
                    "verdict": "unprobeable",
                    "reason": spec["skip_reason"],
                }
            )
            continue
        status, body = probe(spec, args.timeout)
        probe_verdict = classify(status, body)
        verdict, override = decide(probe_verdict, evidence.get(spec["id"]), now_ms)
        rows.append(
            {
                "provider": spec["id"],
                "model": spec["model"],
                "status": status,
                "probe_verdict": probe_verdict,
                "verdict": verdict,
                "reason": override or probe_reason(status, body),
            }
        )

    reasons = {row["provider"]: row["reason"] for row in rows if row["verdict"] in DENY_VERDICTS}
    policy = {
        "providers": sorted(reasons),
        "until": next_local_midnight_utc(now_ms),
        "reasons": reasons,
    }

    usable = any(row["probe_verdict"] in USABLE_VERDICTS for row in rows) or bool(evidence)
    if args.json_out:
        print(json.dumps(
            {"at": ms_iso(now_ms), "dry_run": args.dry_run, "probes": rows, "deny": policy},
            indent=2,
        ))
    else:
        for line in table_lines(rows):
            print(line)
        print(summary_line(rows, policy, args.dry_run))

    if not usable:
        print(
            "lane-daily-check: refusing to write - every probe was unknown and no 429 evidence",
            file=sys.stderr,
        )
        return 2
    if args.dry_run:
        return 0
    try:
        write_atomic(deny_path, json.dumps(policy, indent=2) + "\n")
    except OSError as exc:
        print(f"lane-daily-check: cannot write {deny_path}: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
