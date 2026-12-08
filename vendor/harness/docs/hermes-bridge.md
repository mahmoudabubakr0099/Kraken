# Hermes ⇄ Kraken bridge

Bidirectional link between Hermes Agent (native Windows, `%LOCALAPPDATA%\hermes`) and
OpenCode/Kraken, plus a correct data feed into the Telegram **channel agent**.

Both directions use MCP servers that already exist or were added here — no core patches on
either side.

## Topology

| Direction | Transport | Tools | Verified by |
|---|---|---|---|
| Hermes → OpenCode | `opencode-remote` MCP (Hermes side, `enabled: true`) | `opencode_list_sessions`, `opencode_send_prompt`, `opencode_session_export` | Hermes called `opencode_list_sessions` and returned `COUNT=5`, `NEWEST=ses_dbd8a0483ffeC1jBwHrjYtsMGU`, which matches `opencode session list` |
| OpenCode → Hermes | `Hermes` MCP (`opencode.jsonc` → `mcp.servers["Hermes"]`) | `hermes_ask`, `hermes_channel_feed`, `hermes_channel_transcript`, `hermes_send`, `hermes_status` | `opencode mcp list` → `✓ Hermes connected`; live-session calls returned real data |

## Naming convention

Capability ids follow their scope:

* **Global** (registered in `~/.config/opencode`, store `source: manual`) — a single capitalised
  word: `Hermes`, `Docker`, `Browse`, `SearXNG`, `Graphify`.
* **Project or temporary** — lowercase, extended name: `hermes-remote` style.

The `Hermes` MCP follows this: `tools["Hermes"].hermes_ask`, not `hermes-remote`. Its filesystem
path (`mcp/hermes-remote/`) is a path, not a capability id, and stays lowercase.

## Channel agent vs. main agent

The "channel agent" is the `telegram.channel_prompts` entry keyed by chat
`{{CHANNEL_ID}}` (Repos-to-Watch). The "main agent" is the DM lane for user `7830528991`.
They are the same agent core; the channel differs only by its ephemeral system prompt and by
which session transcript it runs in.

Data must land in the channel lane. Every tool here refuses the DM unless `allow_dm=true` is
passed deliberately.

## Why the feed uses a webhook route

`hermes send` posts to the chat **and** mirrors the text into the target session as an
`assistant` turn (`gateway/mirror.py::mirror_to_session`, default role). For text produced by
another agent that is wrong twice: the channel agent replays it as something it said itself,
and it can create assistant→assistant pairs.

Hermes' own external-text paths (cron briefs, webhook deliveries) mirror as `role="user"` with
a source label. The `kraken-feed` route reuses that path:

```
hermes webhook subscribe kraken-feed \
  --prompt "{text}" \
  --deliver telegram --deliver-chat-id={{CHANNEL_ID}} \
  --deliver-only --mirror-to-session \
  --signature generic --secret <secret>
```

* `--deliver-only` — no LLM run, zero token cost.
* `--mirror-to-session` — `gateway/platforms/webhook.py::_mirror_delivery` appends
  `[Webhook delivery: kraken-feed]\n<text>` as a **user** turn to that chat's session.
* Bound to one chat id; the endpoint is `http://127.0.0.1:8644/webhooks/kraken-feed`.

Call it with a generic V2 signature: `X-Webhook-Timestamp: <unix>`,
`X-Webhook-Signature-V2: hex(HMAC-SHA256(secret, "<unix>.<raw body>"))`.
`hermes_channel_feed` does this and returns the delivery id.

### Configuration (already applied)

`~/AppData/Local/hermes/config.yaml`:

```yaml
platforms:
  webhook:
    enabled: true
    extra:
      port: 8644
      host: 127.0.0.1   # loopback only; the default bind is all families
      secret: <global hmac secret>
```

The secret used by the bridge is also stored at
`~/.config/opencode/state/hermes-webhook.secret` (read by the MCP server). Route metadata lives
in `~/AppData/Local/hermes/webhook_subscriptions.json`.

A running gateway hot-applies `platforms.webhook.*` changes; a full restart is not required.

## Read-back

`hermes_channel_transcript` resolves the channel session id from `state.db`
(`sessions.chat_id = '{{CHANNEL_ID}}'`, newest `last_activity_at`) and formats it with
`sessions export --session-id … --format jsonl`. That is the supported serialiser; only the
id lookup touches SQLite, read-only.

## Verified evidence (2026-12-07)

| Check | Result |
|---|---|
| MCP stdio under forced `PYTHONIOENCODING=cp437` | exit 0, stderr empty, 5 tools listed |
| CJK/emoji round-trip through feed | `[bridge-v2] … 東京 天気予報 · ok ✓ 🐙` stored intact |
| Feed delivery | `{"status":"delivered","delivery_id":"ee8f7a292dcc46eea5a4d3684f627923"}` |
| Mirror role in channel session | `[user] '[Webhook delivery: kraken-feed] …'` |
| DM guard | `hermes_send`/`hermes_channel_feed` to `7830528991` → `isError=True`, refused |
| `hermes_ask` output | `reply='BRIDGE-V2-OK'`, ANSI-free, `tokens.total=12030` |
| Hermes → opencode tool call | `COUNT=5`, `NEWEST=ses_dbd8a0483ffeC1jBwHrjYtsMGU` (matches opencode) |
| Live session (not a subprocess) | `hermes_status` + `hermes_channel_transcript` returned real data |

## Operating notes

* The feed needs the gateway running (it owns the HTTP listener). `hermes_send` works without
  it for bot-token platforms, but mirrors as `assistant` — use it only for messages, not data.
* The living session loads MCP servers at process start; `opencode.jsonc` edits appear in a new
  process. The catalog in this session updated when the server was registered.
* One stale artifact remains in the channel transcript: an `assistant`-role `[integration-test]`
  line from the first (pre-webhook) `hermes send` probe. There is no supported single-message
  delete; it is labelled and harmless.
