#!/usr/bin/env python3
"""durable-run.py - keep an `opencode run` turn alive while background subagents finish.

WHAT IT IS FOR
--------------
A turn that spawns background subagents ends with a `step_finish` event whose
reason is `background_wait`.  The CLI normally stays attached and delivers the
children's results on its own, so a single `opencode run` is enough when a human
(or a supervising shell) is watching.

This wrapper exists for the cases where nobody is watching:

  * the process was killed, the terminal closed, or the parent shell exited
    while children were still running;
  * an unattended/CI run needs a guaranteed final verdict instead of an idle
    process that never returns;
  * a prior run has to be checked for a stall (a round that adds no new events).

It is a safety net, not a fix for a CLI bug.  An earlier version of this
docstring claimed the CLI dies on `background_wait`; that was wrong - the claim
came from a process scan that only looked for `node.exe` and therefore could not
see the `opencode.exe` process that was alive and idle.

HOW IT WORKS
------------
Re-invoking a session (`opencode run --session <id> ...`) hands control back to
the agent, which can read the children's output and continue.  This script
automates the loop:

  1. run the turn;
  2. watch for the LAST `step_finish` reason in that round;
  3. if it is `background_wait`, wait (default 20s) and run one more round with
     `--session <id>` plus a nudge prompt telling the agent to collect results
     and continue;
  4. repeat until the agent stops, the round budget is exhausted, or a round
     makes no progress (stall detection).

It also handles the fact that a piped CLI may emit UTF-16 (PowerShell) instead
of UTF-8, so output is decoded by BOM sniffing before being parsed or logged.

USAGE
-----
    py -3 durable-run.py --prompt-file prompt.txt
    py -3 durable-run.py --prompt-file prompt.txt --title "nightly refactor" \\
        --model freepi/deepseek-v4.1-flash --max-rounds 12 --sleep 30
    py -3 durable-run.py --prompt-file prompt.txt --session ses_abc123 \\
        --log C:\\tmp\\run.log --cwd C:\\work\\repo

The script prints exactly one JSON object on stdout:

    {"sessionID": ..., "rounds": N, "lastReason": ..., "stalled": false,
     "log": "<abs path>", "exitCodes": [0, 0]}

Exit status: 0 when the run finished (`stop`) or never hit `background_wait`;
1 when it stalled or the round budget was exhausted.

Python 3.14, standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from collections import Counter

NUDGE_PROMPT = (
    "Your background subagents finished while the CLI exited. "
    "Read their results and continue the task from where you left off. "
    "If everything is complete, say so and stop."
)

BACKGROUND_WAIT = "background_wait"


# --------------------------------------------------------------------------- #
# Decoding
# --------------------------------------------------------------------------- #
def decode_output(raw: bytes) -> tuple[str, str]:
    """Return (text, encoding_used) for a captured child-output byte string."""
    if raw.startswith(b"\xff\xfe"):
        encoding = "utf-16"
    elif raw.startswith(b"\xfe\xff"):
        encoding = "utf-16-be"
    elif raw.startswith(b"\xef\xbb\xbf"):
        encoding = "utf-8-sig"
    else:
        encoding = "utf-8"

    try:
        return raw.decode(encoding, errors="replace"), encoding
    except (LookupError, UnicodeError):
        # Last-resort fallback; decoding must never abort the run.
        return raw.decode("utf-8", errors="replace"), "utf-8"


# --------------------------------------------------------------------------- #
# Command construction
# --------------------------------------------------------------------------- #
def resolve_opencode() -> list[str]:
    """Return the argv prefix used to launch the CLI (handles .cmd on Windows)."""
    found = shutil.which("opencode")
    if not found:
        return ["opencode"]
    if os.name == "nt" and found.lower().endswith((".cmd", ".bat")):
        return ["cmd", "/c", found]
    return [found]


def build_command(
    prefix: list[str],
    prompt: str,
    title: str,
    model: str | None,
    session: str | None,
) -> list[str]:
    cmd = [*prefix, "run"]
    if session:
        cmd += ["--session", session]
    cmd += ["--format", "json", "--auto", "--title", title]
    if model:
        cmd += ["--model", model]
    cmd.append(prompt)
    return cmd


# --------------------------------------------------------------------------- #
# Event parsing
# --------------------------------------------------------------------------- #
def parse_events(text: str) -> list[dict]:
    """Parse every line starting with '{' as JSON. Unparseable lines are skipped."""
    events: list[dict] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("{"):
            continue
        try:
            value = json.loads(stripped)
        except (json.JSONDecodeError, ValueError):
            continue
        if isinstance(value, dict):
            events.append(value)
    return events


def event_line_key(line: str) -> str:
    return " ".join(line.split())


# --------------------------------------------------------------------------- #
# Logging
# --------------------------------------------------------------------------- #
class RunLog:
    """Append-only log that also mirrors everything in memory."""

    def __init__(self, path: str):
        self.path = os.path.abspath(path)
        self.chunks: list[str] = []
        parent = os.path.dirname(self.path)
        if parent:
            try:
                os.makedirs(parent, exist_ok=True)
            except OSError:
                pass

    def write(self, text: str) -> None:
        self.chunks.append(text)
        try:
            with open(self.path, "a", encoding="utf-8", newline="\n") as handle:
                handle.write(text)
                if not text.endswith("\n"):
                    handle.write("\n")
        except OSError as exc:
            print(f"durable-run: could not write log: {exc}", file=sys.stderr)

    def notes(self) -> str:
        return "".join(self.chunks)


# --------------------------------------------------------------------------- #
# Main loop
# --------------------------------------------------------------------------- #
def default_log_path(prompt_file: str) -> str:
    return os.path.abspath(prompt_file) + ".durable.log"


def run(args: argparse.Namespace) -> dict:
    with open(args.prompt_file, "r", encoding="utf-8") as handle:
        prompt = handle.read().strip()

    title = args.title or f"durable-run: {os.path.splitext(os.path.basename(args.prompt_file))[0]}"
    log = RunLog(args.log or default_log_path(args.prompt_file))
    prefix = resolve_opencode()

    session_id: str | None = args.session
    last_reason: str | None = None
    prev_reason: str | None = None
    exit_codes: list[int] = []
    rounds = 0
    stalled = False
    hit_background_wait = False
    seen_events: Counter[str] = Counter()

    max_rounds = max(1, int(args.max_rounds))
    sleep_seconds = max(0, int(args.sleep))

    for round_no in range(1, max_rounds + 1):
        rounds = round_no
        session_for_round = session_id if round_no > 1 or args.session else None
        round_prompt = prompt if round_no == 1 else NUDGE_PROMPT

        cmd = build_command(prefix, round_prompt, title, args.model, session_for_round)
        log.write(f"\n===== round {round_no}/{max_rounds} =====")
        log.write("command: " + json.dumps(cmd, ensure_ascii=False))

        raw = b""
        exit_code = -1
        decode_error = ""
        try:
            completed = subprocess.run(
                cmd,
                capture_output=True,
                cwd=args.cwd or None,
            )
            raw = (completed.stdout or b"") + (completed.stderr or b"")
            exit_code = completed.returncode
        except FileNotFoundError as exc:
            decode_error = f"opencode executable not found: {exc}"
        except OSError as exc:
            decode_error = f"failed to launch opencode: {exc}"
        except KeyboardInterrupt:
            log.write("interrupted by user")
            raise

        text, encoding = decode_output(raw)
        exit_codes.append(exit_code)

        log.write(f"exit code: {exit_code} (decoded as {encoding})")
        if decode_error:
            log.write("error: " + decode_error)
        log.write("----- output -----")
        log.write(text if text.endswith("\n") else text + "\n")

        events = parse_events(text)

        # First non-null sessionID wins for the whole run.
        if session_id is None:
            for event in events:
                candidate = event.get("sessionID")
                if candidate:
                    session_id = candidate
                    break

        round_reason: str | None = None
        new_event_count = 0
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped.startswith("{"):
                continue
            key = event_line_key(stripped)
            if seen_events[key] == 0:
                new_event_count += 1
            seen_events[key] += 1

        for event in events:
            if event.get("type") == "step_finish":
                part = event.get("part") or {}
                if isinstance(part, dict) and "reason" in part:
                    round_reason = part.get("reason")

        log.write(
            f"parsed: events={len(events)} new={new_event_count} "
            f"reason={round_reason!r} session={session_id!r}"
        )

        last_reason = round_reason

        if round_reason == BACKGROUND_WAIT:
            hit_background_wait = True
            if prev_reason == BACKGROUND_WAIT and new_event_count == 0:
                stalled = True
                log.write("stall detected: background_wait repeated with no new events")
                break
            if round_no >= max_rounds:
                log.write("round budget exhausted while background_wait")
                break
            if not session_id:
                log.write("background_wait without a sessionID; cannot resume")
                break
            log.write(f"background_wait: sleeping {sleep_seconds}s before resume")
            sys.stderr.write(
                f"durable-run: background_wait on round {round_no}, "
                f"resuming session {session_id} in {sleep_seconds}s\n"
            )
            time.sleep(sleep_seconds)
            prev_reason = round_reason
            continue

        # Any other terminal reason ends the loop.
        break

    exhausted = (
        last_reason == BACKGROUND_WAIT and not stalled and rounds >= max_rounds
    )

    if stalled or exhausted:
        status = 1
    elif hit_background_wait and last_reason != "stop":
        status = 1
    else:
        status = 0

    return {
        "sessionID": session_id,
        "rounds": rounds,
        "lastReason": last_reason,
        "stalled": stalled,
        "log": log.path,
        "exitCodes": exit_codes,
        "_status": status,
    }


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="durable-run",
        description=(
            "Run an opencode turn and automatically resume it with --session "
            "while background subagents are still working (step_finish reason "
            "'background_wait'). Prints one JSON summary object on stdout."
        ),
        epilog=(
            "Exit status: 0 when the run stopped or never hit background_wait; "
            "1 when it stalled or ran out of rounds."
        ),
    )
    parser.add_argument("--prompt-file", required=True, help="file containing the task prompt")
    parser.add_argument("--title", help="session title passed to `opencode run --title`")
    parser.add_argument("--model", help="model passed to `opencode run --model`")
    parser.add_argument("--session", help="resume this session id from the first round")
    parser.add_argument(
        "--max-rounds", type=int, default=8, help="maximum rounds to run (default: 8)"
    )
    parser.add_argument(
        "--log", help="log file path (default: <prompt-file>.durable.log)"
    )
    parser.add_argument(
        "--sleep", type=int, default=20, help="seconds to wait between rounds (default: 20)"
    )
    parser.add_argument("--cwd", help="working directory for the child process")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        result = run(args)
    except KeyboardInterrupt:
        sys.stderr.write("durable-run: interrupted\n")
        return 130

    status = result.pop("_status")
    print(json.dumps(result, ensure_ascii=False))
    return status


if __name__ == "__main__":
    sys.exit(main())
