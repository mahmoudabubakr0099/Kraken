#!/usr/bin/env python3
"""MCP (stdio) server: opencode/Kraken <-> Hermes Agent.

The mirror of Hermes' `opencode-remote` MCP (which lets Hermes drive opencode).
This one gives opencode first-class access to Hermes and, specifically, a correct
data feed into the Telegram *channel agent* session.

Tools
-----
hermes_ask               run the Hermes agent on a prompt, return a clean reply
hermes_channel_feed      deliver data to the channel chat AND its agent session
hermes_channel_transcript read back the channel session's recent turns
hermes_send              raw outbound message to a Hermes-configured chat
hermes_status            version, gateway, channel, webhook health

Why the feed is not `hermes send`
---------------------------------
`hermes send` posts to the chat and mirrors the text into the target session as
an *assistant* turn (gateway/mirror.py). For data produced by another agent that
is wrong: the channel agent would replay it as something it said itself. The
`kraken-feed` webhook route is configured `--deliver-only --mirror-to-session`,
so gateway/platforms/webhook.py mirrors it as a labelled **user** turn
(`role="user"`, `[Webhook delivery: kraken-feed]`), which is how Hermes' own cron
and webhook paths feed external text into a session. That route is the default
transport for hermes_channel_feed.

Only the standard library is used. All stdio is written as UTF-8 bytes because a
Windows console code page cannot encode CJK/emoji - the exact silent failure that
broke the SearXNG bridge (see curator/inbox.jsonl).
"""

import hashlib
import hmac
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

SERVER_NAME = "Hermes"
SERVER_VERSION = "2.0.0"

# The Telegram channel whose channel_prompts entry is the "Hermes Assistant"
# channel agent. Data goes here; the owner's DM is opt-in only.
CHANNEL_CHAT_ID = os.environ.get("HERMES_CHANNEL_CHAT_ID", "{{CHANNEL_ID}}")
OWNER_DM_CHAT_ID = os.environ.get("HERMES_OWNER_CHAT_ID", "7830528991")

WEBHOOK_ROUTE = os.environ.get("HERMES_WEBHOOK_ROUTE", "kraken-feed")
WEBHOOK_PORT = int(os.environ.get("HERMES_WEBHOOK_PORT", "8644"))
HERMES_HOME = os.environ.get("HERMES_HOME") or os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "hermes"
)
SECRET_FILE = os.environ.get(
    "HERMES_WEBHOOK_SECRET_FILE",
    os.path.join(os.path.expanduser("~"), ".config", "opencode", "state", "hermes-webhook.secret"),
)

ASK_TIMEOUT = int(os.environ.get("HERMES_ASK_TIMEOUT", "300"))
SEND_TIMEOUT = int(os.environ.get("HERMES_SEND_TIMEOUT", "90"))
STATUS_TIMEOUT = int(os.environ.get("HERMES_STATUS_TIMEOUT", "30"))
FEED_TIMEOUT = int(os.environ.get("HERMES_FEED_TIMEOUT", "60"))
EXPORT_TIMEOUT = int(os.environ.get("HERMES_EXPORT_TIMEOUT", "120"))

_ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)")


def hermes_bin() -> str:
    for candidate in (
        os.environ.get("HERMES_BIN", ""),
        os.path.join(HERMES_HOME, "bin", "hermes.exe"),
        shutil.which("hermes") or "",
    ):
        if candidate and os.path.isfile(candidate):
            return candidate
    raise RuntimeError("hermes binary not found; set HERMES_BIN")


def run(args, timeout):
    """Run hermes and return (code, stdout, stderr). Never raises on nonzero."""
    p = subprocess.run(
        [hermes_bin()] + list(args),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    return p.returncode, p.stdout or "", p.stderr or ""


def tail(text, limit=12000):
    text = text.strip()
    return text if len(text) <= limit else "…" + text[-limit:]


def strip_ansi(text):
    return _ANSI.sub("", text or "")


def _json_objects(stream):
    """Yield every parseable JSON object on its own line of *stream*."""
    for line in (stream or "").splitlines():
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


# --------------------------------------------------------------------------- ask

def hermes_ask(args):
    prompt = str(args.get("prompt") or "").strip()
    if not prompt:
        raise ValueError("prompt is required")

    cmd = ["chat", "-q", prompt, "--oneshot", "--format", "stream-json"]
    resume = str(args.get("session") or "").strip()
    if resume:
        cmd += ["--resume", resume]
    skills = str(args.get("skills") or "").strip()
    if skills:
        cmd += ["-s", skills]
    workdir = str(args.get("dir") or "").strip()
    if workdir:
        cmd += ["--in", workdir]
    max_turns = args.get("max_turns")
    if isinstance(max_turns, int) and max_turns > 0:
        cmd += ["--max-turns", str(max_turns)]

    code, out, err = run(cmd, ASK_TIMEOUT)

    result = None
    text_parts = []
    for obj in _json_objects(out):
        kind = obj.get("type")
        if kind == "text" and isinstance(obj.get("text"), str):
            text_parts.append(obj["text"])
        elif kind == "result":
            result = obj

    if result is not None:
        reply = result.get("text")
        if not isinstance(reply, str) or not reply.strip():
            reply = "".join(text_parts)
        return json.dumps({
            "ok": result.get("exit_code", code) == 0,
            "reply": tail(strip_ansi(reply)),
            "session_id": result.get("session_id") or "",
            "tokens": result.get("tokens") or {},
            "duration_ms": result.get("duration_ms"),
            "exit_code": result.get("exit_code", code),
        }, ensure_ascii=False)

    # No result line: surface the raw tail, never pretend it succeeded.
    body = strip_ansi(out or err)
    if code != 0 and not body.strip():
        raise RuntimeError(f"hermes exited {code}: {tail(err, 2000)}")
    return json.dumps({
        "ok": code == 0,
        "reply": tail(body) or "(no output)",
        "session_id": "",
        "exit_code": code,
        "warning": "stream-json emitted no result record; raw output returned",
    }, ensure_ascii=False)


# ------------------------------------------------------------------ channel feed

def _read_secret():
    with open(SECRET_FILE, encoding="utf-8") as fh:
        secret = fh.read().strip()
    if not secret:
        raise RuntimeError(f"empty webhook secret in {SECRET_FILE}")
    return secret


def _target_chat(args):
    chat = str(args.get("chat_id") or CHANNEL_CHAT_ID).strip()
    if chat == OWNER_DM_CHAT_ID and not args.get("allow_dm"):
        raise ValueError(
            "refusing to feed the owner's DM: data goes to the channel "
            f"({CHANNEL_CHAT_ID}); pass allow_dm=true deliberately"
        )
    return chat


def hermes_channel_feed(args):
    """Deliver text to the channel chat and mirror it into that chat's session as a user turn."""
    text = str(args.get("text") or "")
    if not text.strip():
        raise ValueError("text is required")
    chat = _target_chat(args)
    if chat != CHANNEL_CHAT_ID:
        raise ValueError(
            f"route '{WEBHOOK_ROUTE}' is bound to chat {CHANNEL_CHAT_ID}; "
            f"add a route for {chat} with `hermes webhook subscribe ... --deliver-only --mirror-to-session`"
        )
    route = str(args.get("route") or WEBHOOK_ROUTE).strip()

    body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
    ts = str(int(time.time()))
    signature = hmac.new(_read_secret().encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
    req = urllib.request.Request(
        f"http://127.0.0.1:{WEBHOOK_PORT}/webhooks/{route}",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Webhook-Timestamp": ts,
            "X-Webhook-Signature-V2": signature,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=FEED_TIMEOUT) as resp:
            payload = resp.read().decode("utf-8", "replace")
            status = resp.status
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:600]
        raise RuntimeError(f"feed rejected ({exc.code}): {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"gateway webhook unreachable on 127.0.0.1:{WEBHOOK_PORT} ({exc.reason}); "
            "the gateway must be running for channel feeds"
        ) from exc

    record = next(_json_objects(payload), {"raw": payload[:400]})
    if record.get("status") != "delivered":
        raise RuntimeError(f"feed not delivered: {payload[:600]}")
    return json.dumps({
        "ok": True,
        "route": record.get("route", route),
        "chat_id": chat,
        "delivery_id": record.get("delivery_id"),
        "mirrored_role": "user",
        "status": status,
    }, ensure_ascii=False)


# ------------------------------------------------------------ channel transcript

def _state_db():
    return os.path.join(HERMES_HOME, "state.db")


def _session_id_for_chat(chat_id):
    db = _state_db()
    if not os.path.isfile(db):
        raise RuntimeError(f"state.db not found at {db}")
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        row = con.execute(
            "select id from sessions where chat_id = ? and source = 'telegram' "
            "order by coalesce(last_activity_at, started_at) desc limit 1",
            (chat_id,),
        ).fetchone()
    finally:
        con.close()
    if not row:
        raise RuntimeError(f"no telegram session for chat {chat_id}")
    return row[0]


def _message_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "".join(parts)
    return ""


def hermes_channel_transcript(args):
    limit = args.get("limit")
    limit = 12 if not isinstance(limit, int) or limit <= 0 else min(limit, 200)
    chat = _target_chat(args)
    include_tools = bool(args.get("include_tools"))

    session_id = str(args.get("session_id") or "").strip() or _session_id_for_chat(chat)
    fd, path = tempfile.mkstemp(prefix="hermes-export-", suffix=".jsonl")
    os.close(fd)
    try:
        code, out, err = run(
            ["sessions", "export", "--session-id", session_id, "--format", "jsonl", "--yes", path],
            EXPORT_TIMEOUT,
        )
        if code != 0 or not os.path.getsize(path):
            raise RuntimeError(f"export failed (exit {code}): {tail(strip_ansi(err or out), 800)}")
        record = {}
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("{"):
                    candidate = json.loads(line)
                    if candidate.get("id") == session_id:
                        record = candidate
                        break
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass

    if not record:
        raise RuntimeError(f"session {session_id} missing from export")

    wanted = {"user", "assistant"} | ({"tool"} if include_tools else set())
    turns = []
    for msg in record.get("messages") or []:
        if not isinstance(msg, dict) or msg.get("role") not in wanted:
            continue
        text = _message_text(msg.get("content"))
        if not text.strip():
            continue
        turns.append({
            "role": msg["role"],
            "text": text if len(text) <= 2000 else text[:2000] + "…",
            "ts": msg.get("timestamp"),
        })
    return json.dumps({
        "ok": True,
        "session_id": session_id,
        "chat_id": record.get("chat_id", chat),
        "title": record.get("title"),
        "total_messages": record.get("message_count"),
        "returned": len(turns[-limit:]),
        "turns": turns[-limit:],
    }, ensure_ascii=False)


# ------------------------------------------------------------------- raw outbound

def hermes_send(args):
    message = str(args.get("message") or "")
    if not message.strip():
        raise ValueError("message is required")
    target = str(args.get("target") or "").strip() or f"telegram:{CHANNEL_CHAT_ID}"
    if OWNER_DM_CHAT_ID and OWNER_DM_CHAT_ID in target and not args.get("allow_dm"):
        raise ValueError(
            "refusing to DM the owner: use hermes_channel_feed for the channel, "
            "or set allow_dm=true deliberately"
        )

    code, out, err = run(["send", "--to", target, "--json", message], SEND_TIMEOUT)
    payload = {}
    for obj in _json_objects(out):
        payload = obj
    if code != 0 or not payload.get("success"):
        raise RuntimeError(f"send failed (exit {code}) to {target}: {tail(strip_ansi(err or out), 800)}")
    return json.dumps({
        "ok": True,
        "target": target,
        "chat_id": payload.get("chat_id"),
        "message_id": payload.get("message_id"),
        "mirrored": payload.get("mirrored"),
        "mirror_role": "assistant (raw send)",
        "note": "prefer hermes_channel_feed for data: it mirrors as a user turn",
    }, ensure_ascii=False)


# ------------------------------------------------------------------------ status

def hermes_status(_args):
    lines = []
    try:
        code, out, _err = run(["--version"], STATUS_TIMEOUT)
        first = strip_ansi(out).splitlines()[0] if out.strip() else f"exit {code}"
        lines.append("version: " + first.strip())
    except Exception as exc:  # noqa: BLE001
        lines.append(f"version: unavailable ({exc})")
    try:
        code, out, err = run(["gateway", "status"], STATUS_TIMEOUT)
        body = strip_ansi(out or err)
        state = [ln.strip() for ln in body.splitlines() if ln.strip().startswith(("✓", "✗"))]
        lines.append("gateway: " + ("; ".join(state) or f"exit {code}"))
    except Exception as exc:  # noqa: BLE001
        lines.append(f"gateway: unavailable ({exc})")

    try:
        with socket.create_connection(("127.0.0.1", WEBHOOK_PORT), timeout=5):
            lines.append(f"feed route: http://127.0.0.1:{WEBHOOK_PORT}/webhooks/{WEBHOOK_ROUTE} reachable")
    except OSError as exc:
        lines.append(f"feed route: unreachable on 127.0.0.1:{WEBHOOK_PORT} ({exc})")
    lines.append(f"channel: telegram:{CHANNEL_CHAT_ID}")
    return "\n".join(lines)


# --------------------------------------------------------------------------- MCP

TOOLS = [
    {
        "name": "hermes_ask",
        "description": (
            "Run the Hermes Agent on a prompt and return its reply as JSON "
            "(reply, session_id, tokens, duration_ms). Use for agent-to-agent "
            "requests; Hermes can call back into opencode through its "
            "opencode-remote MCP. Pass session to continue a previous run."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "The request for Hermes"},
                "session": {"type": "string", "description": "Resume this Hermes session id"},
                "skills": {"type": "string", "description": "Comma-separated skills to preload"},
                "dir": {"type": "string", "description": "Working directory for the run"},
                "max_turns": {"type": "integer", "description": "Optional turn cap"},
            },
            "required": ["prompt"],
            "additionalProperties": False,
        },
    },
    {
        "name": "hermes_channel_feed",
        "description": (
            "Push data to the Telegram channel agent: posts to the channel chat and "
            "mirrors it into that chat's session transcript as a labelled USER turn, "
            "so the channel agent sees it as incoming data rather than its own words. "
            "Deliver-only: no LLM runs. The owner's DM is refused."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Data to feed the channel agent"},
                "chat_id": {"type": "string", "description": "Defaults to the Repos-to-Watch channel"},
                "route": {"type": "string", "description": "Webhook route name (default kraken-feed)"},
                "allow_dm": {"type": "boolean", "description": "Permit targeting the owner's DM"},
            },
            "required": ["text"],
            "additionalProperties": False,
        },
    },
    {
        "name": "hermes_channel_transcript",
        "description": (
            "Read back the channel session's most recent turns (role, text, timestamp) "
            "so Kraken can see what the channel agent and its owner said. Defaults to the "
            "last 12 user/assistant turns."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "description": "Turns to return (default 12, max 200)"},
                "chat_id": {"type": "string", "description": "Defaults to the Repos-to-Watch channel"},
                "session_id": {"type": "string", "description": "Read a specific session instead"},
                "include_tools": {"type": "boolean", "description": "Include tool-result turns"},
                "allow_dm": {"type": "boolean", "description": "Permit reading the owner's DM"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "hermes_send",
        "description": (
            "Raw outbound message to a chat Hermes is configured for (defaults to the "
            "channel). Mirrors as an ASSISTANT turn - use hermes_channel_feed for data. "
            "The owner's DM is refused unless allow_dm is set."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "message": {"type": "string"},
                "target": {"type": "string", "description": "e.g. telegram:{{CHANNEL_ID}}"},
                "allow_dm": {"type": "boolean", "description": "Permit targeting the owner's DM"},
            },
            "required": ["message"],
            "additionalProperties": False,
        },
    },
    {
        "name": "hermes_status",
        "description": "Report Hermes version, gateway state, feed-route reachability and the channel id.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
]

HANDLERS = {
    "hermes_ask": hermes_ask,
    "hermes_channel_feed": hermes_channel_feed,
    "hermes_channel_transcript": hermes_channel_transcript,
    "hermes_send": hermes_send,
    "hermes_status": hermes_status,
}


def send(message):
    data = json.dumps(message, ensure_ascii=False) + "\n"
    sys.stdout.buffer.write(data.encode("utf-8", "backslashreplace"))
    sys.stdout.buffer.flush()


def error(req_id, code, message):
    send({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def handle(message):
    method = message.get("method")
    req_id = message.get("id")
    params = message.get("params") or {}

    if method == "initialize":
        send({
            "jsonrpc": "2.0", "id": req_id,
            "result": {
                "protocolVersion": params.get("protocolVersion") or "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "title": "Hermes Bridge", "version": SERVER_VERSION},
            },
        })
        return
    if method in ("notifications/initialized", "notifications/cancelled"):
        return
    if method == "ping":
        send({"jsonrpc": "2.0", "id": req_id, "result": {}})
        return
    if method == "tools/list":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
        return
    if method == "tools/call":
        name = params.get("name") or ""
        args = params.get("arguments") or {}
        handler = HANDLERS.get(name)
        if handler is None:
            send({"jsonrpc": "2.0", "id": req_id, "result": {
                "content": [{"type": "text", "text": f"unknown tool: {name}"}], "isError": True}})
            return
        try:
            text = handler(args)
            send({"jsonrpc": "2.0", "id": req_id,
                  "result": {"content": [{"type": "text", "text": text}], "isError": False}})
        except Exception as exc:  # noqa: BLE001 - report every failure to the model
            send({"jsonrpc": "2.0", "id": req_id,
                  "result": {"content": [{"type": "text", "text": f"Hermes error: {exc}"}], "isError": True}})
        return

    if req_id is not None:
        error(req_id, -32601, f"method not found: {method}")


def main():
    for raw in sys.stdin.buffer:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(message, dict):
            try:
                handle(message)
            except Exception as exc:  # noqa: BLE001 - never crash the MCP loop
                req_id = message.get("id")
                if req_id is not None:
                    error(req_id, -32603, f"internal error: {exc}")


if __name__ == "__main__":
    main()
