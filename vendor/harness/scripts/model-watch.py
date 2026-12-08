#!/usr/bin/env python3
"""model-watch - daily scout for new OpenCode model releases.

Kraken cannot know a model exists unless something writes it down. This script
reads the three sources that announce models, keeps every item it has seen
before in state/model-watch.json, and appends only the new ones to
curator/inbox.jsonl (the harness's own signal channel) plus a dated
docs/model-watch.md.

Sources (verified 2026-12-08):
  https://r.jina.ai/https://x.com/opencode          announces stealth/free models first
  https://github.com/anomalyco/opencode/releases    which models ship or become default
  https://r.jina.ai/https://openrouter.ai/models?q=stealth   stealth listings

opencode.ai/blog and /docs/changelog are 404 - do not re-add them.

Exit 0 always unless the state file cannot be written: a failed source is data
("source failed"), not a crash, and never a reason to invent an item.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import shutil
import subprocess
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

CONFIG = Path.home() / ".config" / "opencode"
STATE = CONFIG / "state" / "model-watch.json"
DOC = CONFIG / "docs" / "model-watch.md"
INBOX = CONFIG / "curator" / "inbox.jsonl"

# OpenRouter's model list is a JS shell behind r.jina.ai: it returns marketing
# chrome, never a model row. Dropped 2026-12-08 rather than padding the inbox.
SOURCES = [
    ("x", "https://r.jina.ai/https://x.com/opencode"),
    ("releases", "https://github.com/anomalyco/opencode/releases"),
]

MAX_PROBES = 3  # per run: a probe costs a real request
UA = "Mozilla/5.0 (compatible; kraken-model-watch/1.0)"
# Words that make an item about model availability rather than marketing.
MODEL_WORDS = re.compile(
    r"\b(stealth|free for a limited time|now free|is now available|now in opencode|"
    r"context|1m context|4m context|model|quota|pricing|launch|released?)\b",
    re.IGNORECASE,
)
NOISE = re.compile(r"\b(breach|security|hiring|we are hiring|join us|meme)\b", re.IGNORECASE)
# Page chrome that survives tag-stripping and looks like a sentence.
CHROME = re.compile(
    r"(sign in|sign up|appearance|no results|immutable release|release title|view all tags|"
    r"github-actions|you signed in|can be modified|pricing search|search / |"
    r"skip to content|compare ai models|title:|\]\(http)",
    re.IGNORECASE,
)
# Release notes are engineering changelogs; only these lines concern model availability.
RELEASE_HINT = re.compile(
    r"(now free|free for|default model|new model|model availability|stealth|"
    r"adds? (?:a )?model|provider .{0,20}added|context window)",
    re.IGNORECASE,
)
# A release-note line only counts if it names a versioned model (GLM 5.3, MiniMax M4).
VERSIONED_MODEL = re.compile(r"\b([A-Z][A-Za-z0-9]{1,15}(?:\.[A-Za-z0-9]{1,10})?[- ]?\d{1,2}(?:\.\d{1,2})?)\b")
# An announcement must actually announce something: a name and an availability phrase.
AVAIL_PHRASE = re.compile(r"(now available|is now free|free for the next|free for a limited|now in opencode|now on)", re.I)
NAME_TOKEN = re.compile(r"\b(?![A-Z]{1}$)[A-Z][A-Za-z0-9]{2,}")
MODEL_NAME = re.compile(r"\b([A-Z][A-Za-z0-9]+(?:\s?[0-9]+(?:\.[0-9]+)?)?(?:\s?(?:Flash|Pro|Alpha|Beta|Super|Mini|Max|VL|Savant))?)\b")


def fetch(url: str, timeout: int = 25) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,text/plain"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (fixed URLs)
        raw = r.read()
    return raw.decode("utf-8", "replace")


def strip_tags(text: str) -> str:
    text = re.sub(r"<script.*?</script>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)", " ", text)  # markdown images
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def item_lines(text: str) -> list[str]:
    """Split a page into candidate sentences that talk about models."""
    parts = re.split(r"(?<=[.!?])\s+|\n{2,}|•|\*", text)
    out = []
    for p in parts:
        s = p.strip(" -|*")
        if (
            20 <= len(s) <= 400
            and MODEL_WORDS.search(s)
            and not NOISE.search(s)
            and not CHROME.search(s)
        ):
            out.append(s)
    # de-duplicate near-identical lines
    seen, uniq = set(), []
    for s in out:
        key = re.sub(r"\W+", " ", s.lower())[:120]
        if key not in seen:
            seen.add(key)
            uniq.append(s)
    return uniq


def signature(item: str) -> str:
    return re.sub(r"\W+", " ", item.lower())[:160].strip()


def catalog_models() -> set[str]:
    """Model ids this install can actually use, from `opencode models` (local, no network)."""
    exe = shutil.which("opencode") or shutil.which("opencode.cmd") or "opencode"
    try:
        # npm shims on Windows need the .cmd resolution shutil.which provides;
        # a bare "opencode" raised FileNotFoundError and silently emptied the set.
        out = subprocess.run([exe, "models"], capture_output=True, text=True, timeout=60,
                             shell=False)
        text = (out.stdout or "") + (out.stderr or "")
    except Exception:
        return set()
    ids = set()
    for line in text.splitlines():
        line = line.strip()
        if not line or " " in line and "/" not in line:
            continue
        for token in re.split(r"\s+", line):
            if "/" in token and len(token) > 3:
                ids.add(token.lower())
    return ids


def _variants(model: str) -> list[str]:
    """Id tail, minus qualifiers: subq-savant-1.4-free -> subqsavant14."""
    base = model.lower()
    out = {base}
    for sep in ("-free", "-beta", "-alpha", "-preview", "-experimental"):
        if sep in base:
            out.add(base.split(sep, 1)[0])
    out.add(re.sub(r"-(?:free|beta|alpha|preview|experimental)$", "", base))
    return [re.sub(r"\W+", "", v) for v in out if v]


def match_catalog(item_text: str, ids: set[str]) -> str | None:
    """Longest catalog id whose model name appears in the item text.

    Qualifier suffixes must not defeat the match: the announcement says
    "SubQ Savant 1.4", the catalog id is opencode/subq-savant-1.4-free.
    """
    hay = re.sub(r"\W+", "", item_text.lower())
    best, best_len = None, 0
    for mid in ids:
        for needle in _variants(mid.split("/", 1)[-1]):
            if len(needle) >= 4 and needle in hay and len(needle) > best_len:
                best, best_len = mid, len(needle)
    return best


def probe_model(mid: str, timeout: int = 70) -> str:
    """One 1-token call. Returns 'live' | 'failing' | 'unknown'.

    Proves a single call goes through, not that quota exists - so it is capped
    at MAX_PROBES per run and a same-day result is never re-probed.
    """
    exe = shutil.which("opencode") or shutil.which("opencode.cmd") or "opencode"
    try:
        out = subprocess.run(
            [exe, "run", "--archived", "-m", mid, "--auto", "Reply with exactly: OK"],
            capture_output=True, text=True, timeout=timeout,
        )
    except Exception:
        return "unknown"
    text = ((out.stdout or "") + (out.stderr or "")).lower()
    if out.returncode == 0 and "ok" in text and "error" not in text:
        return "live"
    if out.returncode != 0 or "rate limit" in text or "401" in text or "402" in text:
        return "failing"
    return "unknown"


def load_state() -> dict:
    if STATE.is_file():
        try:
            return json.loads(STATE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"version": 1, "seen": {}, "items": []}


def main() -> int:
    ap = argparse.ArgumentParser(description="Daily OpenCode model-release scout.")
    ap.add_argument("--dry-run", action="store_true", help="fetch and print, write nothing")
    ap.add_argument("--json", action="store_true", help="print the result object")
    ap.add_argument("--limit", type=int, default=8, help="max new items to report")
    ap.add_argument("--no-probe", action="store_true", help="skip the 1-token availability probe")
    args = ap.parse_args()

    state = load_state()
    seen: dict = state.setdefault("seen", {})
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    failures, new_items, changelog_skipped = [], [], 0
    for name, url in SOURCES:
        try:
            text = strip_tags(fetch(url))
        except Exception as err:  # network, 404, proxy down: data, not a crash
            failures.append(f"{name}:{type(err).__name__}")
            continue
        for line in item_lines(text):
            if name == "releases":
                if not RELEASE_HINT.search(line):
                    continue
                if not VERSIONED_MODEL.search(line):
                    changelog_skipped += 1
                    continue
            if name == "x":
                # "A lightweight model built for agentic coding tasks." announces
                # nothing - no name, no availability. Drop fragments like it.
                if not (AVAIL_PHRASE.search(line) and NAME_TOKEN.search(line)):
                    continue
            sig = signature(line)
            if not sig or sig in seen:
                continue
            seen[sig] = now
            new_items.append({"at": now, "source": name, "text": line[:300], "url": url})

    new_items = new_items[: args.limit]
    ids = catalog_models()
    for it in new_items:
        mid = match_catalog(it["text"], ids)
        it["modelId"] = mid
        it["catalog"] = "listed" if mid else ("announced" if it["source"] == "x" else "unmatched")

    # Bounded availability probe: only matched models, only ones not measured
    # today, at most MAX_PROBES. A 1-token call says "reachable now", not "has quota".
    probes = state.setdefault("probes", {})
    today = now[:10]
    probed_now = 0
    for it in new_items:
        mid = it.get("modelId")
        if not mid or probed_now >= MAX_PROBES or args.no_probe:
            continue
        prev = probes.get(mid)
        if prev and str(prev.get("at", ""))[:10] == today:
            it["probe"] = prev.get("status", "unknown")
            continue
        status = probe_model(mid)
        probes[mid] = {"at": now, "status": status}
        it["probe"] = status
        probed_now += 1
    result = {
        "checkedAt": now,
        "new": len(new_items),
        "items": new_items,
        "failures": failures,
        "changelogSkipped": changelog_skipped,
    }

    if not args.dry_run:
        # 1) harness signal inbox (only genuinely new items)
        if new_items:
            INBOX.parent.mkdir(parents=True, exist_ok=True)
            with INBOX.open("a", encoding="utf-8") as fh:
                for it in new_items:
                    fh.write(json.dumps({"type": "model-release", "at": it["at"], "source": it["source"],
                                         "text": it["text"], "url": it["url"],
                                     "modelId": it.get("modelId"), "catalog": it.get("catalog"),
                                     "probe": it.get("probe")}) + "\n")
        # 2) the doc's header always records the last CHECK, even with 0 new items:
        # "Last run" that only moves when something is found reads as a stale watcher.
        DOC.parent.mkdir(parents=True, exist_ok=True)
        old = []
        if DOC.is_file():
            old = DOC.read_text(encoding="utf-8").splitlines()
            try:
                old = old[old.index(next(l for l in old if l.startswith("## "))):]
            except StopIteration:
                old = []
        head = ["# Model watch", "", f"Last run: {now}", f"Last result: {len(new_items)} new item(s)"
                + (f"; failed: {', '.join(failures)}" if failures else ""), ""]
        block = []
        if new_items:
            bullets = [f"- **{it['source']}** [{it.get('modelId') or it.get('catalog')}] - {it['text']}  " for it in new_items]
            today = now[:10]
            if old and old[0].strip() == f"## {today}":
                # same day again: keep one heading, put the newest bullets first
                old = old[2:] if len(old) > 1 and old[1].strip() == "" else old[1:]
                block = [f"## {today}", ""] + bullets + [""]
            else:
                block = [f"## {today}", ""] + bullets + [""]
        DOC.write_text("\n".join(head + block + old) + "\n", encoding="utf-8")

    if not args.dry_run:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        state["items"] = (state.get("items") or [])[-200:] + new_items
        state["lastRun"] = now
        STATE.write_text(json.dumps(state, indent=1), encoding="utf-8")

    if args.json:
        print(json.dumps(result, indent=1))
    else:
        print(f"new={len(new_items)} changelog_skipped={changelog_skipped} failures={','.join(failures) or '-'}")
        for it in new_items:
            tag = it.get("modelId") or it.get("catalog")
            if it.get("probe"):
                tag = f"{tag}/{it['probe']}"
            print(f"  [{it['source']}:{tag}] {it['text'][:150]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
