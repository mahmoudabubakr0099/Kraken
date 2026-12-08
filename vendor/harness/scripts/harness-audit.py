#!/usr/bin/env python3
"""Audit the Living Harness and write state/harness-audit.json.

Read-only except for the report it writes. Exit code 0 when every check passes,
1 when any check fails. No secrets are printed: provider entries are reported by
presence and fingerprint only.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

CONFIG = Path(os.environ.get("OPENCODE_CONFIG_DIR") or (Path.home() / ".config" / "opencode"))
STATE = CONFIG / "state"
REPORT = STATE / "harness-audit.json"
BASE = os.environ.get("FREELMAPI_BASE", "http://127.0.0.1:31416").rstrip("/")

checks: list[dict] = []


def check(name: str, ok: bool, detail, fix: str | None = None) -> None:
    checks.append({"name": name, "ok": bool(ok), "detail": detail, "fix": fix if not ok else None})


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def secrets() -> dict:
    return (read_json(CONFIG / "state" / "secrets" / "providers.json", {}) or {}).get("providers", {}) or {}


def main() -> int:
    # 1. main config
    cfg = read_json(CONFIG / "opencode.jsonc")
    providers = (cfg or {}).get("providers", {})
    agents = (cfg or {}).get("agents", {})
    models = sum(len((p or {}).get("models", {}) or {}) for p in providers.values())
    check("config.parse", cfg is not None, {"providers": sorted(providers), "models": models, "agents": sorted(agents)})
    check("config.has-agents", all(a in agents for a in ("free-fast", "free-coder", "free-reason", "free-long", "free-router")),
          sorted(agents))

    # 2. secret/config binding
    sec = secrets()
    missing = [pid for pid, s in sec.items() if s.get("token") and not (((providers.get(pid) or {}).get("settings") or {}).get("apiKey"))]
    check("providers.keys-rendered", not missing, {"secretProviders": sorted(sec), "missingLiteralKey": missing},
          "run scripts/sync-providers.py")

    # 3. plugins parse + syntax
    plugin_dir = CONFIG / "plugins"
    plugins = sorted(p.name for p in plugin_dir.glob("*.js"))
    bad = []
    for name in plugins:
        try:
            r = subprocess.run(["node", "--check", str(plugin_dir / name)], capture_output=True, text=True, timeout=30)
            if r.returncode != 0:
                bad.append({"file": name, "error": r.stderr.strip()[:200]})
        except Exception as exc:
            bad.append({"file": name, "error": str(exc)[:200]})
    check("plugins.syntax", not bad, {"count": len(plugins), "plugins": plugins, "bad": bad},
          "fix the listed plugin syntax errors")

    # 4. MCP config
    mcp_root = (cfg or {}).get("mcp", {}) or {}
    mcp = mcp_root.get("servers", mcp_root) or {}
    check("mcp.configured", len(mcp) >= 4, {"servers": sorted(mcp)})

    # 5. skills store
    store = read_json(CONFIG / "factory" / "stores" / "skill-store.json", {})
    entries = (store or {}).get("skills") or (store or {}).get("entries") or []
    enabled = [e for e in entries if e.get("enabled") or e.get("status") == "enabled"]
    check("skills.store", isinstance(entries, list) and len(entries) > 0,
          {"entries": len(entries), "enabled": len(enabled)},
          "run skill_store_reconcile --dry-run then apply")

    # 6. memory stores and budgets
    lim = {"memory": 2200, "user": 1375}
    mem_state = read_json(CONFIG / "memory" / "state.json", {}) or {}
    used = {"memory": 0, "user": 0}
    counts = {"memory": 0, "user": 0}
    for item in mem_state.get("items", []):
        if item.get("status") != "active":
            continue
        target = "user" if item.get("store") == "user" else "memory"
        counts[target] += 1
        used[target] += len(item.get("text", ""))
    check("memory.budget", used["memory"] <= lim["memory"] and used["user"] <= lim["user"],
          {"used": used, "limit": lim, "active": counts},
          "consolidate with one `memory` batch (remove stale + add)")

    # 7. curator log
    curator = CONFIG / "curator" / "inbox.jsonl"
    total = parsed = 0
    kinds: dict[str, int] = {}
    if curator.exists():
        for line in curator.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            total += 1
            try:
                rec = json.loads(line)
                parsed += 1
                kinds[rec.get("kind", "?")] = kinds.get(rec.get("kind", "?"), 0) + 1
            except Exception:
                pass
    check("curator.valid", total > 0 and parsed == total, {"records": total, "parsed": parsed, "kinds": kinds})

    # 8. router policy
    policy = read_json(CONFIG / "state" / "router-policy.json", {}) or {}
    classes = policy.get("classes", policy)
    want = {"reasoning", "coding", "cheap", "vision", "long"}
    check("router.policy", isinstance(classes, dict) and want.issubset(classes),
          {"version": policy.get("version"), "classes": sorted(classes) if isinstance(classes, dict) else None})

    # 9. local providers reachable (best effort, never fatal on offline app)
    token = (sec.get("freellmapi") or {}).get("token")
    live = {}
    try:
        req = urllib.request.Request(BASE + "/v1/models?execution_status=ready",
                                     headers={"Authorization": f"Bearer {token}"} if token else {})
        with urllib.request.urlopen(req, timeout=8) as resp:
            live["freellmapiReady"] = len((json.loads(resp.read()) or {}).get("data") or [])
    except Exception as exc:
        live["freellmapi"] = f"offline: {type(exc).__name__}"
    check("router.live", live.get("freellmapiReady", 0) > 0, live, "start the FreeLLMAPI desktop app")

    # 10. transcription capability
    transcribe = CONFIG / "scripts" / "transcribe.py"
    try:
        import importlib.util
        has_whisper = importlib.util.find_spec("whisper") is not None
    except Exception:
        has_whisper = False
    ffmpeg = None
    try:
        import glob
        for pat in [
            os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*\**\bin\ffmpeg.exe"),
            os.path.expandvars(r"%LOCALAPPDATA%\hermes\tools\ffmpeg*\bin\ffmpeg.exe"),
        ]:
            hits = sorted(glob.glob(pat, recursive=True))
            if hits:
                ffmpeg = hits[0]
                break
    except Exception:
        pass
    check("transcribe.ready", transcribe.exists() and has_whisper and bool(ffmpeg),
          {"script": transcribe.exists(), "whisper": has_whisper, "ffmpeg": ffmpeg})

    # 11. factory stores
    fstore = read_json(CONFIG / "factory" / "stores" / "mcp-store.json", {})
    check("factory.mcp-store", isinstance(fstore, dict), {"keys": sorted(fstore)[:8] if isinstance(fstore, dict) else None})

    ok = all(c["ok"] for c in checks)
    report = {
        "at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "ok": ok,
        "passed": sum(1 for c in checks if c["ok"]),
        "total": len(checks),
        "checks": checks,
    }
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": ok, "passed": report["passed"], "total": report["total"], "report": str(REPORT)}))
    for c in checks:
        if not c["ok"]:
            print(f"FAIL {c['name']}: {json.dumps(c['detail'])[:220]}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
