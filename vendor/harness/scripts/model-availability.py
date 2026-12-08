#!/usr/bin/env python3
"""Free-model availability sync for the Kraken router.

Facts only: it reads each provider's own model endpoint, keeps the models the
provider says are free, diffs them against the last snapshot, and writes:

  models/availability.json     machine-readable catalog + quota notes
  models/history.jsonl         append-only diff log
  docs/model-availability.md   human digest (what is free, what is new)

It never invents a model and never claims a free tier the provider's own
response does not show. Candidate providers are listed separately and marked
unverified until their endpoint is actually read with a key.

Usage:
  py -3 scripts/model-availability.py             # sync + write
  py -3 scripts/model-availability.py --deliver   # sync + post digest to the
                                                  # Hermes kraken-feed webhook
  py -3 scripts/model-availability.py --stdout    # JSON only, no files
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

HOME = Path.home()
CONFIG = Path(os.environ.get("OPENCODE_CONFIG_DIR", HOME / ".config" / "opencode"))
AVAILABILITY = CONFIG / "models" / "availability.json"
ROUTING = CONFIG / "models" / "routing.json"
HISTORY = CONFIG / "models" / "history.jsonl"
DOC = CONFIG / "docs" / "model-availability.md"
SECRET = CONFIG / "state" / "hermes-webhook.secret"
SECRETS = CONFIG / "state" / "secrets" / "providers.json"
UA = {"User-Agent": "kraken-model-availability/1.0"}

OPENCODE_URL = "https://opencode.ai/inference/v1/models"
OPENROUTER_URL = "https://openrouter.ai/api/v1/models"
OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key"
TOKENROUTER_URL = "https://api.tokenrouter.com/v1/models"

# Providers with a published free tier that are worth a manual signup check.
# "listed" means the vendor advertises a free tier; it is not a quota promise.
CANDIDATES = [
    {
        "id": "GoogleAIStudio", "name": "Google AI Studio", "signup": "https://aistudio.google.com/apikey",
        "keyEnv": "GEMINI_API_KEY", "baseURL": "https://generativelanguage.googleapis.com/v1beta/openai",
        "freeTier": "listed", "notes": "Gemini free tier; limits shown in AI Studio, per model.",
    },
    {
        "id": "Groq", "name": "Groq", "signup": "https://console.groq.com/keys",
        "keyEnv": "GROQ_API_KEY", "baseURL": "https://api.groq.com/openai/v1",
        "freeTier": "listed", "notes": "Free developer tier with per-model requests/minute limits.",
    },
    {
        "id": "Cerebras", "name": "Cerebras", "signup": "https://cloud.cerebras.ai/",
        "keyEnv": "CEREBRAS_API_KEY", "baseURL": "https://api.cerebras.ai/v1",
        "freeTier": "listed", "notes": "Free tier; check the console for daily token limits.",
    },
    {
        "id": "Mistral", "name": "Mistral", "signup": "https://console.mistral.ai/api-keys/",
        "keyEnv": "MISTRAL_API_KEY", "baseURL": "https://api.mistral.ai/v1",
        "freeTier": "listed", "notes": "Free experiment tier; phone verification may be required.",
    },
    {
        "id": "GitHubModels", "name": "GitHub Models", "signup": "https://github.com/marketplace/models",
        "keyEnv": "GITHUB_TOKEN", "baseURL": "https://models.github.ai/inference",
        "freeTier": "listed", "notes": "Included with a GitHub account; rate limits are per token tier.",
    },
    {
        "id": "CloudflareWorkersAI", "name": "Cloudflare Workers AI", "signup": "https://dash.cloudflare.com/profile/api-tokens",
        "keyEnv": "CLOUDFLARE_API_TOKEN", "baseURL": "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
        "freeTier": "listed", "notes": "Daily free neuron allocation; account id needed in the path.",
    },
    {
        "id": "NvidiaNIM", "name": "NVIDIA NIM", "signup": "https://build.nvidia.com/",
        "keyEnv": "NVIDIA_API_KEY", "baseURL": "https://integrate.api.nvidia.com/v1",
        "freeTier": "listed", "notes": "Free API credits for hosted NIM models; trial terms apply.",
    },
]


def now() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def get_json(url: str, headers: dict | None = None, timeout: int = 25):
    req = urllib.request.Request(url, headers={**UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def read_opencode_config() -> dict:
    path = CONFIG / "opencode.jsonc"
    try:
        raw = path.read_text(encoding="utf-8")
        raw = re.sub(r"/\*[\s\S]*?\*/", "", raw)
        raw = re.sub(r"(^|[^:])//.*$", r"\1", raw, flags=re.M)
        return json.loads(raw)
    except Exception:
        return {}


def tokenrouter_key() -> str | None:
    cfg = read_opencode_config()
    for key in ("providers", "provider"):
        providers = cfg.get(key) or {}
        entry = providers.get("tokenrouter") or {}
        settings = entry.get("settings") or entry.get("options") or {}
        value = settings.get("apiKey") or settings.get("api_key")
        if value:
            return value
    return os.environ.get("TOKENROUTER_API_KEY")


def openrouter_key() -> str | None:
    cfg = read_opencode_config()
    for key in ("providers", "provider"):
        providers = cfg.get(key) or {}
        entry = providers.get("openrouter") or {}
        settings = entry.get("settings") or entry.get("options") or {}
        value = settings.get("apiKey") or settings.get("api_key")
        if value:
            return value
    return os.environ.get("OPENROUTER_API_KEY")


def free_opencode(models: list[dict]) -> list[dict]:
    out = []
    for m in models:
        cost = (m.get("cost") or {}).get("text") or {}
        inp = ((cost.get("input") or {}).get("price"))
        out_price = ((cost.get("output") or {}).get("price"))
        if inp == 0 and out_price == 0:
            caps = m.get("capabilities") or {}
            limit = m.get("limit") or {}
            out.append({
                "id": f"opencode/{m.get('id')}",
                "name": m.get("name") or m.get("id"),
                "free": True,
                "context": limit.get("context"),
                "output": limit.get("output"),
                "tools": bool((caps.get("tools") or {}).get("supported")),
                "reasoning": bool((caps.get("reasoning") or {}).get("supported")),
                "vision": bool((caps.get("vision") or {}).get("supported")),
            })
    return sorted(out, key=lambda x: (x["context"] or 0, x["id"]), reverse=True)


def free_openrouter(models: list[dict]) -> list[dict]:
    out = []
    for m in models:
        p = m.get("pricing") or {}
        prompt = str(p.get("prompt", ""))
        completion = str(p.get("completion", ""))
        try:
            free = float(prompt) == 0.0 and float(completion) == 0.0
        except ValueError:
            free = prompt.lower() == "free" and completion.lower() == "free"
        if not free:
            continue
        arch = m.get("architecture") or {}
        outputs = arch.get("output_modalities") or ["text"]
        if set(outputs) != {"text"}:
            continue
        out.append({
            "id": f"openrouter/{m.get('id')}",
            "name": m.get("name") or m.get("id"),
            "free": True,
            "context": m.get("context_length"),
            "tools": "tools" in (m.get("supported_parameters") or []),
            "vision": "image" in (arch.get("input_modalities") or []),
            "reasoning": "reasoning" in (m.get("supported_parameters") or []),
            "expiration": m.get("expiration_date"),
        })
    return sorted(out, key=lambda x: (x["context"] or 0), reverse=True)


def tokenrouter_models(key: str | None) -> tuple[list[dict], str | None]:
    if not key:
        return [], "no key configured"
    try:
        payload = get_json(TOKENROUTER_URL, {"Authorization": f"Bearer {key}"})
    except Exception as exc:
        return [], f"endpoint error: {exc}"
    data = payload.get("data", payload if isinstance(payload, list) else [])
    out = []
    for m in data:
        mid = str(m.get("id") or "")
        tags = [str(t).lower() for t in (m.get("tags") or [])]
        free = "free" in mid.lower() or "free" in tags
        out.append({
            "id": f"tokenrouter/{mid}",
            "name": m.get("name") or mid,
            "free": free,
            "context": m.get("context_length") or m.get("context"),
            "tools": "tools" in tags,
        })
    return out, None


def openrouter_quota(key: str | None) -> dict | None:
    if not key:
        return None
    try:
        payload = get_json(OPENROUTER_KEY_URL, {"Authorization": f"Bearer {key}"})
        data = payload.get("data") or {}
        return {
            "usage": data.get("usage"),
            "limit": data.get("limit"),
            "isFreeTier": data.get("is_free_tier"),
            "rateLimit": data.get("rate_limit"),
            "checkedAt": now(),
            "source": OPENROUTER_KEY_URL,
        }
    except Exception:
        return None


def load_previous() -> dict:
    try:
        return json.loads(AVAILABILITY.read_text(encoding="utf-8"))
    except Exception:
        return {}


def diff_models(old: list[dict], new: list[dict]) -> dict:
    old_ids = {m["id"] for m in old}
    new_ids = {m["id"] for m in new}
    old_by = {m["id"]: m for m in old}
    changed = []
    for m in new:
        prev = old_by.get(m["id"])
        if prev and (prev.get("context") != m.get("context") or prev.get("free") != m.get("free")):
            changed.append({"id": m["id"], "from": prev, "to": m})
    return {
        "added": sorted(new_ids - old_ids),
        "removed": sorted(old_ids - new_ids),
        "changed": changed,
    }


def build(snapshot_only: bool = False) -> dict:
    sources = []
    providers = []
    previous = load_previous()
    previous_by_id = {p["id"]: p for p in (previous.get("providers") or [])}

    # OpenCode Console
    try:
        payload = get_json(OPENCODE_URL)
        models = payload.get("data", [])
        free = free_opencode(models)
        sources.append({"id": "OpenCode", "url": OPENCODE_URL, "ok": True, "models": len(models), "free": len(free), "error": None})
        providers.append({
            "id": "OpenCode", "name": "OpenCode Console", "kind": "first-party gateway",
            "keyEnv": "OPENCODE_API_KEY", "signup": "https://opencode.ai/auth",
            "freeTier": "listed", "status": "live",
            "quota": {
                "policy": "No published shared daily quota. Free models are limited-time; SubQ Savant has its own daily request limit. Free-tier chat models require the OpenCode client.",
                "source": "https://opencode.ai/docs/console/models/",
                "checkedAt": now(),
            },
            "models": free,
        })
    except Exception as exc:
        sources.append({"id": "OpenCode", "url": OPENCODE_URL, "ok": False, "error": str(exc)})

    # OpenRouter
    try:
        payload = get_json(OPENROUTER_URL)
        models = payload.get("data", [])
        free = free_openrouter(models)
        quota = openrouter_quota(openrouter_key())
        sources.append({"id": "OpenRouter", "url": OPENROUTER_URL, "ok": True, "models": len(models), "free": len(free), "error": None})
        providers.append({
            "id": "OpenRouter", "name": "OpenRouter", "kind": "aggregator",
            "keyEnv": "OPENROUTER_API_KEY", "signup": "https://openrouter.ai/keys",
            "freeTier": "listed", "status": "live",
            "quota": quota or {"policy": "Free models are rate-limited per account; the key endpoint reports usage when a key is present.", "source": OPENROUTER_KEY_URL, "checkedAt": now()},
            "models": free,
        })
    except Exception as exc:
        sources.append({"id": "OpenRouter", "url": OPENROUTER_URL, "ok": False, "error": str(exc)})

    # TokenRouter
    key = tokenrouter_key()
    tr_models, tr_error = tokenrouter_models(key)
    free_tr = [m for m in tr_models if m.get("free")]
    sources.append({
        "id": "TokenRouter", "url": TOKENROUTER_URL, "ok": tr_error is None,
        "models": len(tr_models), "free": len(free_tr), "error": tr_error,
        "note": "The models endpoint is scoped to the configured key; it does not list the whole public catalog.",
    })
    if tr_models:
        providers.append({
            "id": "TokenRouter", "name": "TokenRouter", "kind": "aggregator",
            "keyEnv": "TOKENROUTER_API_KEY", "signup": "https://www.tokenrouter.com/",
            "freeTier": "listed", "status": "live",
            "quota": {"policy": "Per-key free model access; the visible model list is the account's own scope.", "checkedAt": now()},
            "models": free_tr,
        })

    # Candidates: listed, not verified against an endpoint.
    candidates = []
    for c in CANDIDATES:
        candidates.append({**c, "status": "candidate", "verified": False,
                           "checkedAt": now(),
                           "note": c["notes"] + " Verify the current limits in the console before relying on it."})

    snapshot = {
        "version": 1,
        "updatedAt": now(),
        "sources": sources,
        "providers": providers,
        "candidates": candidates,
        "freeTotal": sum(len(p["models"]) for p in providers),
    }

    if snapshot_only:
        return snapshot

    # Diff against the previous snapshot.
    diffs = {}
    for p in providers:
        prev = previous_by_id.get(p["id"], {})
        diffs[p["id"]] = diff_models(prev.get("models") or [], p["models"])
    diffs["providers"] = {
        "added": sorted({p["id"] for p in providers} - set(previous_by_id)),
        "removed": sorted(set(previous_by_id) - {p["id"] for p in providers}),
    }
    snapshot["diff"] = {
        "at": snapshot["updatedAt"],
        "providers": diffs.get("providers"),
        "models": {k: v for k, v in diffs.items() if k != "providers"},
    }

    if not ROUTING.exists():
        ROUTING.parent.mkdir(parents=True, exist_ok=True)
        ROUTING.write_text(json.dumps(default_routing(providers), indent=2) + "\n", encoding="utf-8")

    AVAILABILITY.parent.mkdir(parents=True, exist_ok=True)
    AVAILABILITY.write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")
    with HISTORY.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({k: snapshot[k] for k in ("updatedAt", "sources", "diff")}, ensure_ascii=False) + "\n")
    DOC.parent.mkdir(parents=True, exist_ok=True)
    DOC.write_text(render_markdown(snapshot), encoding="utf-8")
    return snapshot


def default_routing(providers: list[dict]) -> dict:
    """A starting policy, not a truth claim. Free models are ranked by a
    deliberate prior: tool support first, then a stability prior (named models
    beat stealth/alpha/preview aliases), then context, then provider order
    (first-party OpenCode, then the keyed aggregators). The user can edit the
    file; the router only uses ids that still exist in availability.json."""
    provider_rank = {"OpenCode": 0, "TokenRouter": 1, "OpenRouter": 2}
    stable_hint = ("deepseek", "nemotron", "mimo", "qwen", "glm", "kimi", "gemma", "mistral", "llama")
    unstable_hint = ("alpha", "stealth", "preview", "pickle", "toolcall", "experimental", "latest")
    preferred_hint = ("deepseek-v4.1-flash", "deepseek-v4", "qwen3.8", "kimi-k3", "glm-5.3")
    seen = set()
    ranked = []
    for p in providers:
        for m in p.get("models") or []:
            if m["id"] in seen:
                continue
            seen.add(m["id"])
            label = f"{m['id']} {m.get('name','')}".lower()
            stability = 0
            if any(h in label for h in unstable_hint):
                stability -= 3
            if any(h in label for h in stable_hint):
                stability += 2
            if any(h in label for h in preferred_hint):
                stability += 4
            score = (
                (50 if m.get("tools") else 0)
                + stability * 15
                + min((m.get("context") or 0), 262_144) / 262_144 * 5
                - provider_rank.get(p["id"], 9) * 2
            )
            ranked.append({"model": m["id"], "provider": p["id"], "tools": m.get("tools", False),
                           "context": m.get("context") or 0, "vision": m.get("vision", False),
                           "score": round(score, 2)})
    ranked.sort(key=lambda x: x["score"], reverse=True)

    def pick(rows, n, max_per_provider=2):
        out, counts = [], {}
        for r in rows:
            if counts.get(r["provider"], 0) >= max_per_provider:
                continue
            out.append(r["model"])
            counts[r["provider"]] = counts.get(r["provider"], 0) + 1
            if len(out) >= n:
                break
        return out

    with_tools = [r for r in ranked if r["tools"]]
    vision = [r for r in ranked if r.get("vision")] or with_tools
    return {
        "version": 1,
        "updatedAt": now(),
        "note": "Generated default. Edit freely; the router only uses ids that exist in availability.json. Score prior is documented in scripts/model-availability.py.",
        "classes": {
            "default": pick(with_tools or ranked, 6),
            "fast": pick([r for r in ranked if (r["context"] or 0) <= 262_144], 4),
            "heavy": pick(sorted(with_tools, key=lambda r: r["context"], reverse=True), 4),
            "vision": pick(vision, 4),
        },
    }


def render_markdown(snap: dict) -> str:
    lines = [
        "# Free model availability",
        "",
        f"Updated {snap['updatedAt']} by `scripts/model-availability.py`. Facts come from each provider's own model endpoint; candidates are listed but not verified.",
        "",
        f"**{snap['freeTotal']} free models visible across {len(snap['providers'])} providers.**",
        "",
    ]
    diff = snap.get("diff") or {}
    added = [mid for d in (diff.get("models") or {}).values() for mid in (d.get("added") or [])]
    removed = [mid for d in (diff.get("models") or {}).values() for mid in (d.get("removed") or [])]
    lines += ["## Changes since last run", "", f"Added: {', '.join(added) if added else 'none'}", f"Removed: {', '.join(removed) if removed else 'none'}", ""]
    for p in snap["providers"]:
        q = p.get("quota") or {}
        lines += [
            f"## {p['name']}",
            "",
            f"- key env: `{p.get('keyEnv')}` · signup: {p.get('signup')}",
            f"- quota: {q.get('policy', 'not reported')}",
            f"- free models: {len(p['models'])}",
            "",
            "| model | context | tools | reasoning |",
            "|---|---|---|---|",
        ]
        for m in p["models"]:
            lines.append(f"| `{m['id']}` | {m.get('context') or '-'} | {m.get('tools')} | {m.get('reasoning')} |")
        lines.append("")
    if snap.get("candidates"):
        lines += ["## Candidate providers (unverified free tier)", "", "| provider | signup | note |", "|---|---|---|"]
        for c in snap["candidates"]:
            lines.append(f"| {c['name']} | {c['signup']} | {c['note']} |")
        lines.append("")
    media = media_line()
    if media:
        lines += ["## Media providers (not chat, not free)", "", media, "", "Full contract: `docs/deepai.md` and `models/media-providers.json`.", ""]
    local = local_free_line()
    if local:
        lines += ["## Local verified providers", "", local, "", "Full contract: `docs/free-providers.md`.",
                  "Provider blocks in `opencode.jsonc` are generated by `scripts/sync-providers.py` from `state/secrets/providers.json`; do not edit them by hand.", ""]
    lines += ["## Quota reality", "", "OpenCode publishes no shared daily free quota; each free model is limited-time and SubQ Savant has its own daily request limit. OpenRouter reports usage through its key endpoint when a key is configured. TokenRouter's model list is scoped to the key.", ""]
    return "\n".join(lines)


def digest(snap: dict) -> str:
    diff = snap.get("diff") or {}
    added = [mid for d in (diff.get("models") or {}).values() for mid in (d.get("added") or [])]
    removed = [mid for d in (diff.get("models") or {}).values() for mid in (d.get("removed") or [])]
    lines = [f"Free model radar · {snap['updatedAt'][:10]}", f"{snap['freeTotal']} free models live."]
    if added:
        lines.append("NEW: " + ", ".join(added[:12]) + (" …" if len(added) > 12 else ""))
    if removed:
        lines.append("GONE: " + ", ".join(removed[:12]) + (" …" if len(removed) > 12 else ""))
    if not added and not removed:
        lines.append("No change since the last run.")
    for p in snap["providers"]:
        lines.append(f"{p['name']}: {len(p['models'])} free · key {p.get('keyEnv')}")
    lines.append("Candidates to sign up for: " + ", ".join(c["name"] for c in snap.get("candidates") or []))
    media = media_line()
    if media:
        lines.append(media)
    local = local_free_line()
    if local:
        lines.append(local)
    lines.append("Send me a key here or via Hermes and I will add and track it.")
    return "\n".join(lines)


def local_free_line() -> str:
    """Providers that are already wired into this machine and verified live.
    These are not in the three scraped catalogs above, but they answer."""
    parts = []
    try:
        da = json.loads((CONFIG / "state" / "deepai-catalog.json").read_text(encoding="utf-8"))
        free = [m for m in da.get("models") or [] if str(m.get("theosPerRequest")) == "0" and not m.get("premier")]
        if free:
            parts.append(f"DeepAI free lane {len(free)} zero-cost models")
    except Exception:
        pass
    try:
        fp = json.loads((CONFIG / "state" / "freepi-models.json").read_text(encoding="utf-8"))
        free = [m for m in fp.get("models") or [] if m.get("access") in ("free", "free_unlimited")]
        if free:
            parts.append(f"free-pi {len(free)} free models")
    except Exception:
        pass
    parts.extend(freellmapi_lines())
    if not parts:
        return ""
    return ("On this machine (verified, deployable as subagents): "
            + "; ".join(parts) + " - see docs/free-providers.md.")


def freellmapi_lines() -> list[str]:
    """FreeLLMAPI is a local router, so ask it live; fall back to the saved
    catalog when the desktop app is not running. Never report a count we did
    not read."""
    base = os.environ.get("FREELMAPI_BASE", "http://127.0.0.1:31416").rstrip("/")
    token = None
    try:
        secrets = json.loads(SECRETS.read_text(encoding="utf-8"))
        token = ((secrets.get("providers") or {}).get("freellmapi") or {}).get("token")
    except Exception:
        pass
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    live = {}
    try:
        req = urllib.request.Request(base + "/v1/models", headers=headers)
        with urllib.request.urlopen(req, timeout=5) as resp:
            live["total"] = len(json.loads(resp.read()).get("data") or [])
        req = urllib.request.Request(base + "/v1/models?execution_status=ready", headers=headers)
        with urllib.request.urlopen(req, timeout=5) as resp:
            live["ready"] = len(json.loads(resp.read()).get("data") or [])
    except Exception:
        live = {}
    if not live:
        try:
            cat = json.loads((CONFIG / "state" / "freellmapi-models.json").read_text(encoding="utf-8"))
            total = int(cat.get("total") or len(cat.get("models") or []))
            total = total or None
        except Exception:
            total = None
        if not total:
            return []
        return [f"FreeLLMAPI local router {total} chat models (app not running right now)"]
    out = [f"FreeLLMAPI local router {live['total']} chat models, {live.get('ready', 0)} able to answer now"]
    # media keys are the honest constraint: image works keyless, video needs one.
    try:
        media = json.loads((CONFIG / "state" / "freellmapi-media.json").read_text(encoding="utf-8"))
        missing = [m for m in media.get("needsKey") or []]
        have = [m for m in media.get("verified") or []]
        if have:
            out.append("FreeLLMAPI media: " + ", ".join(have) + " working" + (f"; {', '.join(missing)} needs a provider key" if missing else ""))
    except Exception:
        pass
    return out


def media_line() -> str:
    """Media providers are not chat models and are not counted above, but the
    daily radar should not silently pretend they do not exist."""
    try:
        catalog = json.loads((CONFIG / "models" / "media-providers.json").read_text(encoding="utf-8"))
    except Exception:
        return ""
    rows = []
    for p in catalog.get("providers") or []:
        configured = False
        try:
            secrets = json.loads(SECRETS.read_text(encoding="utf-8"))
            configured = p["id"] in ((secrets.get("providers") or {}))
        except Exception:
            pass
        kind = "image+video" if p.get("endpoints", {}).get("text2video") else "image"
        rows.append(f"{p['name']} ({kind}, {'key set' if configured else 'no key'})")
    if not rows:
        return ""
    return "Media (not routable as chat): " + "; ".join(rows) + " — needs a paid plan, not a free tier."


def deliver(text: str) -> dict:
    if not SECRET.exists():
        return {"delivered": False, "error": f"missing secret {SECRET}"}
    secret = SECRET.read_text(encoding="utf-8").strip()
    body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
    ts = str(int(dt.datetime.now(dt.timezone.utc).timestamp()))
    sig = hmac.new(secret.encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    req = urllib.request.Request(
        "http://127.0.0.1:8644/webhooks/kraken-feed",
        data=body,
        headers={"Content-Type": "application/json", "X-Webhook-Timestamp": ts, "X-Webhook-Signature-V2": sig},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return {"delivered": resp.status == 200, "status": resp.status, "body": resp.read().decode("utf-8", "replace")[:400]}
    except Exception as exc:
        return {"delivered": False, "error": str(exc)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--deliver", action="store_true")
    ap.add_argument("--stdout", action="store_true")
    args = ap.parse_args()
    snap = build(snapshot_only=args.stdout)
    result = {"ok": True, "updatedAt": snap["updatedAt"], "freeTotal": snap["freeTotal"],
              "providers": [{"id": p["id"], "free": len(p["models"])} for p in snap["providers"]],
              "sources": snap["sources"]}
    if args.deliver:
        result["delivery"] = deliver(digest(snap))
    result["diff"] = snap.get("diff")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
