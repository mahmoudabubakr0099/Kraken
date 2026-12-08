#!/usr/bin/env python3
"""Render the free-model providers into opencode.jsonc from the secret store.

Why this exists
---------------
OpenCode V2 does not expand environment templates inside provider settings or
headers. Verified 2026-12-07 by pointing a provider at a local echo server:

    apiKey: "PROBE_KEY"        -> Authorization: Bearer PROBE_KEY     (works)
    apiKey: "${env:PROBE_KEY}" -> Authorization: Bearer $              (mangled)
    apiKey: "{env:PROBE_KEY}"  -> Authorization: Bearer               (empty)
    apiKey: "$env:PROBE_KEY"   -> Authorization: Bearer $env:...      (literal)
    apiKey: "%PROBE_KEY%"      -> Authorization: Bearer %PROBE_KEY%   (literal)

So the key has to be a literal in the file OpenCode reads. This script is the
only thing that writes it: the canonical secret stays in
state/secrets/providers.json (ACL-restricted) and the provider blocks are
regenerated from it, with a backup and a JSON validation pass.

Usage:
    python scripts/sync-providers.py            # apply
    python scripts/sync-providers.py --check    # exit 1 if opencode.jsonc is stale
    python scripts/sync-providers.py --dry-run  # print the diff, change nothing
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

CONFIG_DIR = Path(os.environ.get("OPENCODE_CONFIG_DIR") or Path.home() / ".config" / "opencode")
CONFIG = CONFIG_DIR / "opencode.jsonc"
SECRETS = CONFIG_DIR / "state" / "secrets" / "providers.json"
DEEPAI_CATALOG = CONFIG_DIR / "state" / "deepai-catalog.json"
FREEPI_CATALOG = CONFIG_DIR / "state" / "freepi-models.json"
FREELMAPI_CATALOG = CONFIG_DIR / "state" / "freellmapi-models.json"

PKG = "@opencode/ai/providers/openai-compatible"
# DeepAI's free lane needs the desktop-app lane header; the lane number moves
# when DeepAI ships a new DeepAI Code build (7 -> 8 -> 9 so far).
DEEPAI_LANE = os.environ.get("DEEPAI_CODE_LANE", "9")


def read_json(path: Path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return fallback


def zero_cost(name: str, ctx: int, out: int = 32768) -> dict:
    return {
        "name": name,
        "limit": {"context": ctx, "output": out},
        "cost": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0},
    }


def deepai_provider(secret: dict) -> dict | None:
    key = secret.get("key")
    if not key:
        return None
    catalog = read_json(DEEPAI_CATALOG, {}).get("models") or []
    models = {}
    for m in catalog:
        if str(m.get("theosPerRequest")) != "0" or m.get("premier"):
            continue
        mid = m.get("id")
        if not mid:
            continue
        name = m.get("name") or mid
        models[mid] = zero_cost(f"{name} (DeepAI free)", int(m.get("contextWindow") or 320000))
    if not models:
        return None
    return {
        "name": "DeepAI (free lane)",
        "env": ["DEEPAI_API_KEY"],
        "package": PKG,
        "settings": {"baseURL": "https://api.deepai.org/deepai_code", "apiKey": key},
        "headers": {"Api-Key": key, "X-DeepAI-Code-Theos": DEEPAI_LANE},
        "models": models,
    }


def freepi_provider(secret: dict) -> dict | None:
    token = secret.get("token") or secret.get("key")
    if not token:
        return None
    data = read_json(FREEPI_CATALOG, {})
    windows = {
        "particle": 420000, "glm-5.3-flash": 420000, "hy4-flash": 420000,
        "ling-3.1-flash": 420000, "solar-mini-4": 420000,
        "ling-3.0-flash": 262144, "gpt-oss-20b": 131072, "qwen3.7-flash": 185000,
    }
    models = {}
    for m in data.get("models") or []:
        if m.get("access") not in ("free", "free_unlimited"):
            continue
        mid = m.get("id")
        if not mid:
            continue
        tag = "unlimited" if m.get("access") == "free_unlimited" else "free"
        models[mid] = zero_cost(f"{m.get('name') or mid} (free-pi {tag})",
                                windows.get(mid, 420000 if mid.startswith("deepseek") else 262144))
    if not models:
        return None
    return {
        "name": "free-pi (free models)",
        "env": ["FREEPI_TOKEN"],
        "package": PKG,
        "settings": {"baseURL": "https://api.freepi.ai/v1", "apiKey": token},
        "headers": {"x-client-version": "0.6.30", "x-session-id": "opencode-kraken"},
        "models": models,
    }


def freellmapi_provider(secret: dict) -> dict | None:
    """FreeLLMAPI is a local fan-out router: one OpenAI-compatible endpoint on
    127.0.0.1 that fronts 300+ upstream models and fails over between them.

    So we do NOT mirror its 326 model names into the config. We expose its
    router aliases plus a small, deliberately curated set of strong models.
    Anything else is reachable by editing this list or via router_chat."""
    token = secret.get("token") or secret.get("key")
    if not token:
        return None
    catalog = read_json(FREELMAPI_CATALOG, {})
    known = {m.get("id"): m for m in catalog.get("models") or []}
    curated = {
        # router aliases: let FreeLLMAPI pick, with failover across providers
        "auto": ("FreeLLMAPI auto (router picks)", 200000),
        "auto:fast": ("FreeLLMAPI auto:fast (cheapest)", 128000),
        "auto:smart": ("FreeLLMAPI auto:smart (best available)", 200000),
        # named models verified to answer on this install (2026-12-07).
        # Anything not listed here is still reachable through auto or by
        # editing this dict; ids come from GET /v1/models.
        "deepseek-v4-flash": ("DeepSeek V4 Flash via FreeLLMAPI", 800000),
        "nemotron-3.5-lightning": ("Nemotron 3.5 Lightning via FreeLLMAPI", 838860),
        "nemotron-3.5-super-vl": ("Nemotron 3.5 Super VL via FreeLLMAPI", 800000),
        "nemotron-3-ultra-550b": ("Nemotron 3 Ultra 550B via FreeLLMAPI", 800000),
        "qwen3.8-27b": ("Qwen3.8 27B via FreeLLMAPI", 209600),
        "qwen3.7-flash": ("Qwen3.7 Flash via FreeLLMAPI", 209715),
        "gemma-4-31b": ("Gemma 4 31B via FreeLLMAPI", 209715),
        "gpt-oss-120b": ("gpt-oss-120b via FreeLLMAPI", 104857),
        "llama-3.3-70b": ("Llama 3.3 70B via FreeLLMAPI", 104857),
    }
    models = {}
    for mid, (label, ctx) in curated.items():
        row = known.get(mid) or {}
        models[mid] = zero_cost(label, int(row.get("context_window") or row.get("context_length") or ctx))
    return {
        "name": "FreeLLMAPI (local router)",
        "env": ["FREELMAPI_KEY"],
        "package": PKG,
        "settings": {"baseURL": secret.get("baseURL") or "http://127.0.0.1:31416/v1", "apiKey": token},
        "headers": {"x-kraken-source": "opencode"},
        "models": models,
    }


def build(secrets: dict) -> dict:
    providers = secrets.get("providers") or {}
    out = {}
    for pid, fn, sname in (
        ("deepai-free", deepai_provider, "deepai"),
        ("freepi", freepi_provider, "freepi"),
        ("freellmapi", freellmapi_provider, "freellmapi"),
    ):
        block = fn(providers.get(sname) or {})
        if block:
            out[pid] = block
    return out


def main() -> int:
    args = set(sys.argv[1:])
    secrets = read_json(SECRETS, {"providers": {}})
    generated = build(secrets)
    if not generated:
        print("no keyed media/free providers in secrets; nothing to render", file=sys.stderr)
        return 1

    text = CONFIG.read_text(encoding="utf-8")
    cfg = json.loads(text)
    providers = cfg.setdefault("providers", {})
    before = json.dumps(providers, sort_keys=True)

    for pid in list(providers):
        if pid in generated or providers[pid].get("_generated"):
            del providers[pid]
    for pid, block in generated.items():
        providers[pid] = block

    after = json.dumps(providers, sort_keys=True)
    changed = before != after
    if args & {"--check"}:
        print("STALE: opencode.jsonc differs from the secret store" if changed else "OK: config matches secrets")
        return 1 if changed else 0
    if not changed:
        print("OK: already in sync (no write)")
        return 0
    if args & {"--dry-run"}:
        print("would change providers:", ", ".join(sorted(generated)))
        return 0

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    bak = CONFIG.with_suffix(CONFIG.suffix + f".bak-sync-{stamp}")
    shutil.copy2(CONFIG, bak)
    CONFIG.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    json.loads(CONFIG.read_text(encoding="utf-8"))
    print("wrote", CONFIG, "providers:", ", ".join(sorted(generated)), "backup:", bak.name)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
