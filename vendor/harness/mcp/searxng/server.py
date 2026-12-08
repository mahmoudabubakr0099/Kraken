#!/usr/bin/env python3
"""Minimal MCP (stdio) server for a self-hosted SearXNG instance.

Protocol: MCP JSON-RPC 2.0 over stdin/stdout, one message per line.
Only the stdlib is required. Configure the instance with SEARXNG_URL
(default http://127.0.0.1:8888). The SearXNG instance must allow
`format=json` in its `search.formats` setting.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

SERVER_NAME = "searxng"
SERVER_VERSION = "1.0.0"
DEFAULT_URL = "http://127.0.0.1:8888"
TIMEOUT = 20

TIME_RANGES = ["day", "week", "month", "year"]


def base_url() -> str:
    return (os.environ.get("SEARXNG_URL") or DEFAULT_URL).rstrip("/")


def _text(value, limit=500) -> str:
    s = " ".join(str(value or "").split())
    return s if len(s) <= limit else s[: limit - 1] + "…"


def searxng_search(args: dict) -> str:
    query = _text(args.get("query"), 500)
    if not query:
        raise ValueError("query is required")

    params = {"q": query, "format": "json"}
    categories = _text(args.get("categories"), 200)
    if categories:
        params["categories"] = categories
    language = _text(args.get("language"), 40)
    if language:
        params["language"] = language
    time_range = _text(args.get("time_range"), 20)
    if time_range:
        if time_range not in TIME_RANGES:
            raise ValueError("time_range must be one of: " + ", ".join(TIME_RANGES))
        params["time_range"] = time_range
    try:
        pageno = int(args.get("pageno") or 1)
    except (TypeError, ValueError):
        pageno = 1
    params["pageno"] = max(1, pageno)
    try:
        safesearch = int(args.get("safesearch") or 0)
    except (TypeError, ValueError):
        safesearch = 0
    params["safesearch"] = min(2, max(0, safesearch))
    try:
        max_results = int(args.get("max_results") or 10)
    except (TypeError, ValueError):
        max_results = 10
    max_results = min(25, max(1, max_results))

    url = base_url() + "/search?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": f"opencode-{SERVER_NAME}-mcp/{SERVER_VERSION}",
        },
    )
    # A cold SearXNG instance can spend >30s starting engines, and its own
    # server resets the connection at the 30s mark. Retry once so the first
    # query after a restart self-heals instead of surfacing a timeout.
    last_exc = None
    for attempt in range(2):
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                raw = resp.read().decode("utf-8", "replace")
                ctype = resp.headers.get("content-type", "")
            last_exc = None
            break
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")[:300]
            if exc.code == 403:
                raise RuntimeError(
                    "SearXNG returned 403. The limiter is probably blocking the MCP "
                    "client; disable the limiter or allow 127.0.0.1 in settings.yml."
                ) from None
            raise RuntimeError(f"SearXNG HTTP {exc.code}: {body}") from None
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as exc:
            last_exc = exc
            if attempt == 0:
                time.sleep(1.5)
                continue
            break
    if last_exc is not None:
        raise RuntimeError(
            f"SearXNG did not answer at {base_url()} after two attempts: {last_exc}. "
            "If the container just started, retry; otherwise check SEARXNG_URL and `docker ps`."
        ) from None

    if "json" not in ctype.lower():
        raise RuntimeError(
            "SearXNG did not return JSON. Add `json` to `search.formats` in "
            "settings.yml (e.g. formats: [html, json]) and restart SearXNG."
        )

    data = json.loads(raw)
    results = data.get("results") or []
    lines = [f"Query: {data.get('query') or query}", f"Results: {len(results)}", ""]
    for i, item in enumerate(results[:max_results], 1):
        title = _text(item.get("title"), 200) or "(untitled)"
        href = _text(item.get("url"), 500)
        lines.append(f"{i}. {title}")
        if href:
            lines.append(f"   {href}")
        snippet = _text(item.get("content"), 500)
        if snippet:
            lines.append(f"   {snippet}")
        meta = []
        if item.get("engine"):
            meta.append(f"engine={item['engine']}")
        if item.get("publishedDate"):
            meta.append(f"published={_text(item['publishedDate'], 40)}")
        if item.get("score") is not None:
            meta.append(f"score={item['score']}")
        if meta:
            lines.append("   " + " | ".join(meta))

    answers = data.get("answers") or []
    if answers:
        lines.append("")
        lines.append("Answers:")
        for answer in answers[:5]:
            value = answer.get("answer") if isinstance(answer, dict) else answer
            lines.append(f"- {_text(value, 500)}")

    suggestions = data.get("suggestions") or []
    if suggestions:
        lines.append("")
        lines.append("Suggestions: " + ", ".join(_text(s, 120) for s in suggestions[:8]))

    if not results and not answers:
        lines.append("No results. Try broader terms, another category, or a different language.")

    return "\n".join(lines)


def searxng_health(args: dict) -> str:
    url = base_url()
    try:
        req = urllib.request.Request(
            url + "/",
            headers={"User-Agent": f"opencode-{SERVER_NAME}-mcp/{SERVER_VERSION}"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return f"SearXNG reachable at {url} (HTTP {resp.status})."
    except urllib.error.HTTPError as exc:
        return f"SearXNG reachable at {url} but returned HTTP {exc.code}."
    except urllib.error.URLError as exc:
        return f"SearXNG NOT reachable at {url}: {exc.reason}"


TOOLS = [
    {
        "name": "searxng_search",
        "description": (
            "Search the web through the self-hosted, private SearXNG meta-search "
            "instance. Returns ranked results with title, URL, snippet, engine and "
            "publication date. Use for current facts, docs, news, and source finding."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": (
                        "Search query. SearXNG syntax works: quotes, -exclude, "
                        "site:example.com, !engine, !category, :language."
                    ),
                },
                "categories": {
                    "type": "string",
                    "description": "Comma-separated categories, e.g. general, news, it, science.",
                },
                "language": {
                    "type": "string",
                    "description": "Language code such as en, de, or all (default all).",
                },
                "time_range": {
                    "type": "string",
                    "enum": TIME_RANGES,
                    "description": "Restrict results to a recent time range.",
                },
                "pageno": {"type": "integer", "minimum": 1, "description": "Page number (default 1)."},
                "max_results": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Maximum results to return (default 10).",
                },
                "safesearch": {
                    "type": "integer",
                    "enum": [0, 1, 2],
                    "description": "0 off, 1 moderate, 2 strict (default 0).",
                },
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "searxng_health",
        "description": "Check whether the self-hosted SearXNG instance is reachable.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
]


def call_tool(name: str, args: dict):
    if name == "searxng_search":
        return searxng_search(args)
    if name == "searxng_health":
        return searxng_health(args)
    raise ValueError(f"unknown tool: {name}")


def send(message: dict) -> None:
    data = json.dumps(message, ensure_ascii=False) + "\n"
    # On Windows sys.stdout defaults to a legacy code page (cp1252), which
    # cannot encode non-ASCII search results (CJK titles, accents, symbols)
    # and raised "'charmap' codec can't encode characters". Write UTF-8 bytes
    # straight to the buffer so no locale-dependent encoder is involved, and
    # never raise on an unencodable code point.
    sys.stdout.buffer.write(data.encode("utf-8", "backslashreplace"))
    sys.stdout.buffer.flush()


def error(req_id, code: int, message: str) -> None:
    send({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}})


def handle(message: dict) -> None:
    method = message.get("method")
    req_id = message.get("id")
    params = message.get("params") or {}

    if method == "initialize":
        version = params.get("protocolVersion") or "2024-11-05"
        send(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "title": "SearXNG",
                        "version": SERVER_VERSION,
                    },
                },
            }
        )
        return

    if method == "notifications/initialized":
        return
    if method == "notifications/cancelled":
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
        try:
            text = call_tool(name, args)
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"content": [{"type": "text", "text": text}], "isError": False},
                }
            )
        except Exception as exc:  # noqa: BLE001 - report every failure to the model
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": f"SearXNG error: {exc}"}],
                        "isError": True,
                    },
                }
            )
        return

    if req_id is not None:
        error(req_id, -32601, f"method not found: {method}")


def main() -> None:
    # Read UTF-8 bytes from the buffer rather than the text layer, so a
    # non-ASCII query cannot fail to decode under a legacy Windows code page.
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
