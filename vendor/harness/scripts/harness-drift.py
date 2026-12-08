#!/usr/bin/env python3
"""Guard: does the installer source still match the deployed install?

README step 4: the installer copies ``vendor/harness/**`` from the repo into the
OpenCode config dir, rendering ``{{HOME}}`` / ``{{CONFIG_DIR}}`` / ``{{CHANNEL_ID}}``.
So ``<repo>/vendor/harness`` is the distribution source of truth and the config
dir is the deployment target. When a file is fixed in the live install and never
copied back, the next install silently republishes the old bytes.

This script compares every file that exists in the vendor tree against the same
relative path in the config dir and classifies each difference:

  rendering  - identical once {{HOME}}/{{CONFIG_DIR}} are substituted and any
               remaining {{CHANNEL_ID}} is masked on both sides (expected, normal)
  content    - a real difference (drift; exit 1)

Files the installer never writes (present in the config dir only) are listed as
``deployed_only`` and are never treated as drift. A vendor file missing from the
config dir counts as content drift (``missing-in-cfg``) because installs would
create it from a source of unknown freshness.

Usage:
  python scripts/harness-drift.py [--repo REPO] [--cfg CFG] [--json]

Defaults: repo {{HOME}}\\Repos\\researches\\Kraken@Opencode
          cfg  {{CONFIG_DIR}} (or $OPENCODE_CONFIG_DIR)

Exit codes: 0 no content drift, 1 content drift, 2 bad/missing paths.
Stdlib only, Python 3.9+, no network.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_REPO = r"{{HOME}}\Repos\researches\Kraken@Opencode"
DEFAULT_CFG = r"{{CONFIG_DIR}}"
HOME_VALUE = r"{{HOME}}"
CONFIG_VALUE = r"{{CONFIG_DIR}}"

HOME_TOKEN = b"{{HOME}}"
CONFIG_TOKEN = b"{{CONFIG_DIR}}"
CHANNEL_TOKEN = b"{{CHANNEL_ID}}"
CHANNEL_MASK = b"\x00MASKED_CHANNEL_ID\x00"


class PathError(Exception):
    pass


def isodate(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def path_variants(value: str):
    """Every byte form the installer or a JSON/JSONC edit can leave of a path.

    The same directory shows up as `{{HOME}}`, `{{HOME}}`,
    `C:\\\\Users\\\\Mventor` (JSON string) and `C:\\\\\\\\Users\\\\\\\\Mventor`
    (JSON inside a code block). All four are the same path, so all four
    normalise to one marker.
    """
    fwd = value.replace("\\", "/")
    single = value
    double = value.replace("\\", "\\\\")
    quad = value.replace("\\", "\\\\\\\\")
    forms = {fwd, single, double, quad}
    return sorted(forms, key=len, reverse=True)


def channel_literal(vendor_bytes: bytes, cfg_bytes: bytes) -> str:
    """The exact literal the installer substituted for {{CHANNEL_ID}} in one file.

    Read from the deployed copy by anchoring on the text around the token, so no
    other long number in the file can be mistaken for it. Returns "" when the
    anchor does not match, in which case the file is reported as content drift
    instead of being silently passed.
    """
    import re

    marker = b"{{CHANNEL_ID}}"
    idx = vendor_bytes.find(marker)
    if idx < 0:
        return ""
    for window in (40, 20, 12, 6):
        pre = vendor_bytes[max(0, idx - window):idx]
        post = vendor_bytes[idx + len(marker):idx + len(marker) + window]
        pattern = re.escape(pre) + rb"(-?\d{6,})" + re.escape(post)
        hit = re.search(pattern, cfg_bytes)
        if hit:
            return hit.group(1).decode("ascii", errors="replace")
    return ""


def normalise(data: bytes, channel_id: str = "") -> bytes:
    """Collapse every equivalent rendering to one marker.

    Order matters: CONFIG_DIR is a longer path that starts with HOME, so it is
    replaced first. Path normalisation runs on BOTH sides, so a token in the
    template and the literal path in the deployment compare equal.
    """
    text = data.decode("utf-8", errors="surrogateescape")
    text = text.replace("{{CONFIG_DIR}}", "@@CONFIG@@").replace("{{HOME}}", "@@HOME@@")
    for form in path_variants(CONFIG_VALUE):
        text = text.replace(form, "@@CONFIG@@")
    for form in path_variants(HOME_VALUE):
        text = text.replace(form, "@@HOME@@")
    if channel_id:
        text = text.replace(channel_id, "@@CHANNEL@@")
    text = text.replace("{{CHANNEL_ID}}", "@@CHANNEL@@")
    # docs/lane-health.md is generated and stamps its own Snapshot line on every
    # run; that line is not content. Only that one line is normalised.
    text = re.sub(r"(?m)^Snapshot: [0-9T:.\-]+Z", "Snapshot: @@GENERATED@@", text)
    return text.encode("utf-8", errors="surrogateescape")


def walk(root: Path) -> dict:
    files = {}
    for dirpath, dirnames, filenames in os.walk(root):
        # Build detritus, not source: running the vendored Python suites writes
        # __pycache__ next to the scripts, and a .pyc can never be compared to
        # source. Prune it here so a test run cannot look like content drift.
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        base = Path(dirpath)
        for name in filenames:
            if name.endswith(".pyc"):
                continue
            full = base / name
            try:
                rel = full.relative_to(root).as_posix()
            except ValueError:  # pragma: no cover - os.walk should not produce it
                continue
            files[rel] = full
    return files


def resolve_paths(repo_arg: str, cfg_arg: str):
    repo = Path(repo_arg).expanduser()
    cfg = Path(cfg_arg).expanduser()
    if not repo.is_dir():
        raise PathError(f"repo not found: {repo} (use --repo)")
    if not cfg.is_dir():
        raise PathError(f"config dir not found: {cfg} (use --cfg)")

    vendor_root = repo / "vendor" / "harness"
    if not vendor_root.is_dir() and (repo / "harness").is_dir():
        vendor_root = repo / "harness"  # --repo pointed straight at the vendor tree
    if not vendor_root.is_dir():
        raise PathError(
            f"vendor harness not found: {vendor_root} "
            f"(expected <repo>/vendor/harness; use --repo)"
        )
    return repo, cfg, vendor_root


def compare(vendor_root: Path, cfg: Path) -> dict:
    vendor_files = walk(vendor_root)
    cfg_files = walk(cfg)

    identical = []
    rendering = []
    content = []
    for rel in sorted(vendor_files):
        src = vendor_files[rel]
        dst = cfg_files.get(rel)
        try:
            vstat = src.stat()
        except OSError as exc:
            content.append({
                "path": rel, "status": "unreadable-vendor", "error": str(exc),
                "vendor_bytes": None, "cfg_bytes": None, "newer": "vendor",
            })
            continue
        if dst is None:
            content.append({
                "path": rel, "status": "missing-in-cfg",
                "vendor_bytes": vstat.st_size, "cfg_bytes": None,
                "vendor_mtime": isodate(vstat.st_mtime), "cfg_mtime": None,
                "newer": "vendor",
            })
            continue
        cstat = dst.stat()
        same_bytes = vstat.st_size == cstat.st_size
        try:
            if same_bytes and sha256(src) == sha256(dst):
                identical.append(rel)
                continue
            vdata = src.read_bytes()
            cdata = dst.read_bytes()
        except OSError as exc:
            content.append({
                "path": rel, "status": "unreadable", "error": str(exc),
                "vendor_bytes": vstat.st_size, "cfg_bytes": cstat.st_size, "newer": "?",
            })
            continue
        literal = channel_literal(vdata, cdata)
        if normalise(vdata, literal) == normalise(cdata, literal):
            rendering.append(rel)
            continue
        if vstat.st_mtime > cstat.st_mtime:
            newer = "vendor"
        elif cstat.st_mtime > vstat.st_mtime:
            newer = "cfg"
        else:
            newer = "same"
        content.append({
            "path": rel,
            "status": "content",
            "vendor_bytes": vstat.st_size,
            "cfg_bytes": cstat.st_size,
            "vendor_mtime": isodate(vstat.st_mtime),
            "cfg_mtime": isodate(cstat.st_mtime),
            "newer": newer,
            "vendor_sha256": sha256(src),
            "cfg_sha256": sha256(dst),
        })

    deployed_only = sorted(rel for rel in cfg_files if rel not in vendor_files)
    return {
        "vendor": len(vendor_files),
        "identical": len(identical),
        "rendering": len(rendering),
        "content": len(content),
        "deployed_only": len(deployed_only),
        "rendering_files": rendering,
        "content_files": content,
        "deployed_only_files": deployed_only,
    }


def summary_line(result: dict) -> str:
    return (
        f"vendor={result['vendor']} identical={result['identical']} "
        f"rendering={result['rendering']} content={result['content']} "
        f"deployed_only={result['deployed_only']}"
    )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Compare the installer source (repo vendor/harness) with the live config dir."
    )
    parser.add_argument("--repo", default=DEFAULT_REPO, help=f"repo root (default {DEFAULT_REPO})")
    parser.add_argument(
        "--cfg",
        default=os.environ.get("OPENCODE_CONFIG_DIR") or DEFAULT_CFG,
        help=f"OpenCode config dir (default {DEFAULT_CFG})",
    )
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    args = parser.parse_args(argv)

    try:
        repo, cfg, vendor_root = resolve_paths(args.repo, args.cfg)
    except PathError as exc:
        sys.stderr.write(f"harness-drift: {exc}\n")
        return 2

    result = compare(vendor_root, cfg)
    result["summary"] = summary_line(result)
    result["repo"] = str(repo)
    result["cfg"] = str(cfg)
    result["vendor_root"] = str(vendor_root)

    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(result["summary"])
        if result["content_files"]:
            print("CONTENT DRIFT (fix in one place, then sync the other):")
            for item in result["content_files"]:
                vb = "-" if item["vendor_bytes"] is None else item["vendor_bytes"]
                cb = "-" if item["cfg_bytes"] is None else item["cfg_bytes"]
                extra = f" [{item['status']}]" if item["status"] != "content" else ""
                print(f"  {item['path']}{extra}  vendor={vb}B cfg={cb}B newer={item['newer']}")
        if result["deployed_only_files"]:
            print(f"DEPLOYED-ONLY ({result['deployed_only']}) - installer never writes these, not drift:")
            for rel in result["deployed_only_files"]:
                print(f"  {rel}")

    return 1 if result["content"] else 0


if __name__ == "__main__":
    sys.exit(main())
