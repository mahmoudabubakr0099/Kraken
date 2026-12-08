# Free model providers on this machine

Three free surfaces are wired into OpenCode and verified end to end. Two more
were investigated; the outcome for each is stated rather than implied.

Everything below was verified with a real request, not a docs read. Date: 2026-12-07.

## At a glance

| Provider id | Kind | Endpoint | Auth | Free capacity | Verified |
|---|---|---|---|---|---|
| `freepi` | direct API | `https://api.freepi.ai/v1` | `Authorization: Bearer <JWT>` + `x-client-version: 0.6.30` | 9 free models; **$0.30/day** cap at tier `new`, **one request at a time** | yes |
| `deepai-free` | direct API (desktop lane) | `https://api.deepai.org/deepai_code` | `Api-Key: <key>` + `X-DeepAI-Code-Theos: 9` | 11 zero-theos models; no published rate limit | yes |
| `freellmapi` | **local router** | `http://127.0.0.1:31416/v1` | `Authorization: Bearer freellmapi-…` | 326 upstream models, `auto` / `auto:fast` / `auto:smart`, automatic failover | yes |

Named subagents (delegate with `subagent(agent: …)`):

| Agent | Model | Use for |
|---|---|---|
| `free-fast` | `freepi/ling-3.0-flash` | mechanical work: renames, formatting, extraction, boilerplate |
| `free-coder` | `freepi/deepseek-v4.1-flash` | implementation, refactors, tests |
| `free-reason` | `deepai-free/claude-haiku-5-5` | review, planning, critique (95k context) |
| `free-long` | `freepi/particle` | whole-repo reading, long documents (420k context) |
| `free-router` | `freellmapi/auto:smart` | volume work, or when free-pi and DeepAI are both saturated |

## Why keys are literals in `opencode.jsonc`

OpenCode V2 does **not** expand `${env:VAR}` inside provider `settings` or
`headers`. Measured with a local echo server:

```
apiKey: "PROBE_KEY"          -> Authorization: Bearer PROBE_KEY      (works)
apiKey: "${env:PROBE_KEY}"   -> Authorization: Bearer $              (mangled)
apiKey: "{env:PROBE_KEY}"    -> Authorization: Bearer                (empty)
apiKey: "$env:PROBE_KEY"     -> Authorization: Bearer $env:PROBE_KEY (literal)
apiKey: "%PROBE_KEY%"        -> Authorization: Bearer %PROBE_KEY%    (literal)
```

So the provider blocks are generated from the ACL-restricted secret store by
`scripts/sync-providers.py`. That script is the only writer. It keeps
`state/secrets/providers.json` canonical, writes a timestamped backup, and
validates the result as JSON before finishing.

```powershell
py -3 scripts\sync-providers.py            # apply
py -3 scripts\sync-providers.py --check    # exit 1 if stale
py -3 scripts\sync-providers.py --dry-run  # say what would change
```

Rotate a key by updating the secret store and re-running the script. Never edit
the generated provider blocks by hand; the next sync will overwrite them.

## free-pi

- Sign in once with the TUI (`free-pi-cli`); the JWT lands in
  `~/.free-pi/agent/credentials.json` and `sync-providers.py` copies it into the
  secret store with a sha256 fingerprint.
- Catalog: `GET https://api.freepi.ai/client-version` (needs the JWT). There is
  no `/v1/models`.
- Limits read live from `GET /me/stats`: `tier`, `cap_usd_today`,
  `spent_usd_today`, `remaining_usd_today`.
- Concurrency is **1**. Pressing it returns a 429 whose body says "one request
  at a time"; the router treats that as `RATE_LIMITED` and moves on.
- ToS: sessions may be used for training; ads pay for inference.

## DeepAI free lane

- Two distinct DeepAI surfaces:
  - **Media API** (`/api/text2img`, `/api/text2video`): needs DeepAI Pro. This
    account is `plan: free`, so media calls return `402 PLAN_REQUIRED`. Tools
    `deepai_image` / `deepai_video` exist but cannot succeed until Pro is active.
  - **DeepAI Code lane** (`/deepai_code/chat/completions`): OpenAI-compatible and
    free for the 11 models whose `theosPerRequest` is `0`. This is what
    `deepai-free` uses.
- The lane header `X-DeepAI-Code-Theos` identifies the desktop-app build and
  moves when DeepAI ships a new one (7 -> 8 -> 9 so far). When it goes stale the
  lane answers `403 machine_required` or `426`; the router reports `LANE_STALE`
  rather than retrying blindly. Override with `DEEPAI_CODE_LANE` or edit the
  header in the generated block.
- ToS trade-off: DeepAI's terms describe those self-identification headers as
  belonging to its own desktop client. Using them from another client is a
  deliberate choice, not a supported integration. It is recorded here so the
  decision is visible; the media path is the supported one.
- Reasoning models need completion-token headroom: at `max_tokens: 20` a
  reasoning model can spend the whole budget thinking and return empty content.

## FreeLLMAPI

- Desktop app at `%LOCALAPPDATA%\Programs\freellmapi-desktop`, installed from
  `FreeLLMAPI-Setup-0.16.67.exe` with sha256
  `2c0b32452e5a8c75bebb9f100317dd3de9f2d4898478ade929fc80c7e07bcdaf`
  (matches the published release digest).
- **Port 31416**, not 31415.
- Unified key lives in `settings.unified_api_key` of
  `%APPDATA%\FreeLLMAPI\freeapi.db`; `sync-providers.py` copies it into the secret
  store. The DB is read from a temp copy, never while the app holds it open.
- **Current install: 32 provider platforms with keys, 326 chat models, ~74 able
  to answer at any moment.** The catalogue is pre-synced at install; the live
  count is whatever `GET /v1/models?execution_status=ready` returns.
- Response headers: `x-routed-via` names the upstream; `x-fallback-trail` names
  every failed hop and why (`ovh/Qwen3.5-397B key1=rate_limited`).
- Only a dozen model names are mirrored into `opencode.jsonc` on purpose — the
  three router aliases plus named models verified to answer on this install.
  Mirroring all 326 would bloat every picker. Edit the `curated` dict in
  `sync-providers.py` to expose more.
- Named models are **not** guaranteed: a model can be paused when all of its
  upstream keys hit a free limit ("2 keys are paused … the first comes back in
  about 23 hours"). The `auto` aliases always fail over, so they are the durable
  choice for delegation.
- The app must be running; when it is not, `router_health` reports
  `freellmapi: offline` (expected) and the router skips it.

### Credential store caveat for V2

FreeLLMAPI's own guide and `setup-opencode` write the key to
`~/.local/share/opencode/auth.json` and leave `options.apiKey` out. **OpenCode V2
does not read that file.** Tested 2026-12-07: with `apiKey` removed from the
provider and only `auth.json` populated, `opencode run -m freellmapi/auto:fast`
returned `Invalid API key`, and `freepi` returned `missing bearer token`.
`auth.json` is the V1 credential path. In V2 the key must be in the provider
config, which is why `sync-providers.py` generates it from the secret store.

### Media, search and embeddings

The same key and the same failover also drive the non-chat surface. Verified
live on this install:

| Modality | Endpoint | Verified result |
|---|---|---|
| image | `POST /v1/images/generations` | `model: sana` → 200, 768×768 JPEG, 49 707 bytes, provider `pollinations` |
| speech | `POST /v1/audio/speech` | 200, `audio/wav`, 110 960 bytes |
| transcription | `POST /v1/audio/transcriptions` | that same WAV → `"Kraken Media Route is live."` |
| embeddings | `POST /v1/embeddings` | `gemini-embedding-001`, 3072 dims |
| search | `POST /v1/search` | 200 via `exa-search`, real results |
| video | `POST /v1/videos/generations` | **502 "All video providers failed (no usable keys)"** |

`model: "auto"` means "walk every enabled provider in this modality, in
priority order" — the media equivalent of the chat router.

**The constraint is keys, not endpoints.** In this build only `pollinations`
and `aihorde` are keyless for images. Everything else needs a provider key
before it can serve:

| Want | Add this key in the app | What it unlocks |
|---|---|---|
| better images | **Cloudflare** (account id + token) | FLUX.1 schnell, FLUX.2 dev / klein |
| images + video | **NovAI** | CogView 3 Flash, CogVideoX Flash (5 free videos/day) |
| images | **ElectronHub** | FLUX.2 Flex, RealVisXL 5.0 |
| better TTS | Google / OVH already keyed | Gemini TTS, Riva voices |
| transcription | Groq / OVH already keyed | Whisper large v3, turbo |

Pollinations is free but rate-limited to **one image every 45 seconds per IP**
and watermarked.

Kraken tools for this surface: `freellmapi_status`, `freellmapi_image`,
`freellmapi_video`, `freellmapi_speech`, `freellmapi_search`,
`freellmapi_embed` (`plugins/freellmapi.js`). `state/freellmapi-media.json`
records what was last proven and what is still blocked.

**Plugin naming.** A global plugin is named after the system it wraps, never
after one of that system's modalities. `plugins/freellmapi.js` is
`kraken-freellmapi` — the gateway serves chat models (used as a provider in
`opencode.jsonc`) plus image, video, speech, transcription, embeddings and
search (used as tools). `plugins/deepai.js` is `kraken-deepai`, covering both
the DeepAI media API and the DeepAI Code lane. `plugins/router.js` is
`kraken-router`. The id `kraken-freellmapi-media` was accurate about the tools
but wrong about the provider, because FreeLLMAPI also serves the chat models
OpenCode routes through as a provider.

## What the router does with these

`plugins/router.js` (id `kraken-router`) injects a live status block into every
session, Chat and Factory alike, and exposes four tools:

- `router_health` — probes each provider, caches 10 minutes, `refresh: true` to force.
- `router_choose` — walks the policy in `state/router-policy.json`, skips
  unhealthy or exhausted candidates, returns a pick plus up to six fallbacks and
  the reason each rejection happened.
- `router_chat` — one prompt, tries up to four candidates in order, records each
  attempt in `state/router-events.jsonl`, stops early on auth/plan/lane failures.
- `router_limits` — what each provider publishes about its own limits, with
  `null` where nothing is published. Today's call/failure counts.

A limit that is not published stays `null`. The router never invents a number.

## Verified negatives

- **Junie CLI** (`~/.local/bin/junie.bat`, v26.11.3): installed, but not signed
  in, no token in `~/.junie`, and it is an interactive agent CLI rather than an
  OpenAI-compatible endpoint. Not wired as a provider.
- **DeepAI media**: valid key, account not Pro, `402 PLAN_REQUIRED`.
- **OpenRouter / TokenRouter**: pre-existing keys, not free-tier verified here;
  their model counts are reported by the radar script, not the router.
