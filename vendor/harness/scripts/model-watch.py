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
    args = ap.parse_args()

    state = load_state()
    seen: dict = state.setdefault("seen", {})
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    failures, new_items = [], []
    for name, url in SOURCES:
        try:
            text = strip_tags(fetch(url))
        except Exception as err:  # network, 404, proxy down: data, not a crash
            failures.append(f"{name}:{type(err).__name__}")
            continue
        for line in item_lines(text):
            if name == "releases" and not RELEASE_HINT.search(line):
                continue
            sig = signature(line)
            if not sig or sig in seen:
                continue
            seen[sig] = now
            new_items.append({"at": now, "source": name, "text": line[:300], "url": url})

    new_items = new_items[: args.limit]
    result = {
        "checkedAt": now,
        "new": len(new_items),
        "items": new_items,
        "failures": failures,
    }

    if not args.dry_run and new_items:
        # 1) harness signal inbox
        INBOX.parent.mkdir(parents=True, exist_ok=True)
        with INBOX.open("a", encoding="utf-8") as fh:
            for it in new_items:
                fh.write(json.dumps({"type": "model-release", "at": it["at"], "source": it["source"],
                                     "text": it["text"], "url": it["url"]}) + "\n")
        # 2) a dated doc the agent can read
        DOC.parent.mkdir(parents=True, exist_ok=True)
        lines = ["# Model watch", "", f"Last run: {now}", ""]
        if DOC.is_file():
            old = DOC.read_text(encoding="utf-8").splitlines()[4:]
        else:
            old = []
        block = [f"## {now[:10]}", ""] + [f"- **{it['source']}** - {it['text']}  " for it in new_items] + [""]
        DOC.write_text("\n".join(lines + block + old) + "\n", encoding="utf-8")

    if not args.dry_run:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        state["items"] = (state.get("items") or [])[-200:] + new_items
        state["lastRun"] = now
        STATE.write_text(json.dumps(state, indent=1), encoding="utf-8")

    if args.json:
        print(json.dumps(result, indent=1))
    else:
        print(f"new={len(new_items)} failures={','.join(failures) or '-'}")
        for it in new_items:
            print(f"  [{it['source']}] {it['text'][:150]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
