# DeepAI: what it actually is, and what this harness can use

Reviewed 2026-12-07 against the live endpoints and the official documentation.
Nothing below is from memory; each claim has a probe or a page behind it.

## Verdict in one line

DeepAI is a **media REST API** (images and video) plus a subscription web chat.
Its public media API is **not** a chat-completions surface, but a separate lane
does serve chat: the DeepAI Code lane at `/deepai_code/chat/completions`,
exposed as the `deepai-free` provider by `scripts/sync-providers.py` and already
in the free-model router. What the media key adds is real image/video generation
through a single POST.

## The chat question, settled by probes

| Request (no key) | Answer | Meaning |
|---|---|---|
| `POST /api/text2img` | `401 {"status": "Please pass a valid Api-Key …"}` | route exists, auth required |
| `POST /api/text-generator` | `401` | legacy GPT-2-class text model exists, also Pro-gated |
| `POST /api/chat` | `500 {"err": "model not found: chat"}` | no such model |
| `POST /api/chatgpt` | `500 model not found` | no such model |
| `POST /v1/chat/completions` | `404` (HTML) | no OpenAI-compatible route |
| `POST /openai/v1/chat/completions` | `404` | no OpenAI-compatible route |
| `POST /api/openai/chat/completions` | `404` | no OpenAI-compatible route |

The docs' own API section lists only image endpoints plus the video API, and the
pay-per-call agent catalog (`deepai.pay.zeroclick.io/llms.txt`) sells exactly:
background-remover, creative-upscale, image-colorizer, image-generator,
image-to-video, photo-editor, super-resolution, text-to-video. No text/chat
service.

DeepAI's web chat does list strong models — Claude Opus 5.5, GPT-6.2 Sol and
Astra, Gemini 4 Neon, Grok 4.3, GLM 5.3 Flash, Qwen 3.8 Flash, DeepSeek V4.1
Flash — but only behind the Pro/Mega/Giga Genius and Super Genius allowances in
the app. There is no endpoint to call them. This is the honest reason DeepAI
"feels different": it is reselling frontier models in a web product, not
exposing them.

## What is usable, and what it costs

Base URL `https://api.deepai.org`, header `api-key: <key>`, one `POST` per job,
`multipart/form-data`, image responses are `{ "id": …, "output_url": … }`.

| Capability | Endpoint | Price |
|---|---|---|
| text → image | `POST /api/text2img` | HD $0.01, Genius $0.08, Super Genius 2K $0.25 per image (pay-per-call); Pro allowance 500 / 60 / 10 per month |
| photo edit | `POST /api/image-editor` | Pro allowance |
| background removal | `POST /api/background-remover` | $0.01 per image or Pro allowance |
| colorize | `POST /api/colorizer` | Pro allowance |
| super resolution | `POST /api/torch-srgan` | Pro allowance |
| creative upscale | `POST /api/creative-upscale` | Pro allowance |
| image replace | `POST /api/image-replace` | Pro allowance |
| text → video | `POST /video-api/text2video` | HD $0.20/s, Hollywood $0.30/s (Pro: 25 s / 8 s per month) |
| image → video | `POST /video-api/img2video` | same |
| video status | `GET /video-api/status/<id>` | free poll; result expires 1 h after completion |

API access requires **DeepAI Pro** ($9.99/month, $7.50/month annual). There is no
free API tier. Errors are informative and are passed through unchanged:
`401` invalid key or exhausted allowance, `403` no Pro subscription, `402`
wallet cannot cover the call, `410` model removed, `500` unknown model or
processing error.

No-key path: the pay-per-call storefront sells single images/videos over
x402/MPP (`https://deepai.pay.zeroclick.io/llms.txt`). It is not wired here
because it needs a funded wallet and its own payment flow.

## How it is wired in this harness

`plugins/deepai.js` exposes:

| Tool | Does |
|---|---|
| `deepai_configure` | stores the key in `state/secrets/providers.json` with a restricted ACL, returns a sha256 fingerprint only |
| `deepai_image` | `text2img` (hd/genius/super_genius, width, height, negative prompt, 2k/4k) or an image operation with a URL or local path; returns `output_url` |
| `deepai_video` | submits a job, polls every 5 s up to the caller's cap, returns `output_url` or a still-running job id |
| `deepai_status` | configured / fingerprint / which surface exists / subscription unknown until a paid call |

`models/media-providers.json` is the reviewed catalog (endpoints, prices, the
web-only chat model list). The daily radar appends one media line and never
counts these as free models.

### Evidence from the build

| Claim | Method | Result |
|---|---|---|
| Key is never echoed | `deepai_configure` with a probe key | response carried `fingerprint 1001fa2a958b`, the key string absent |
| No key is handled honestly | `deepai_image` before configuring | `KEY_MISSING` with the exact signup URL |
| Plumbing reaches the real endpoint | `text2img` with a bogus key | `401 AUTH_OR_QUOTA` carrying DeepAI's own message and pay-per-call hint |
| Chat is genuinely absent | three route probes | `500 model not found` / `404` on every chat-shaped path |
| Probe key removed afterwards | secrets file check | `providers: []` |

Status today: **key stored, blocked by plan**. The supplied key was accepted by
the endpoint (a bad key is `401`) but `text2img` returned:

```
402 {"status": "APIs are only available for Pro members in good standing -
please check your Dashboard: https://deepai.org/dashboard"}
```

So the key is valid and the account is not an active Pro member. The plugin maps
this to `PLAN_REQUIRED` (not a generic wallet error), records it in
`state/deepai-status.json`, and `deepai_status` reports `blocked: PLAN_REQUIRED`
with the provider's own message. Nothing is guessed and nothing is billed.

Once Pro is active, one real `text2img` flips the status to verified.

## Feature test matrix (2026-12-07, key present, account not Pro)

Every route was exercised with the real key. "402" means the path and parameters
were accepted and the request died at the plan gate, which is exactly what an
endpoint-existence test wants.

| Surface | Result | Reads as |
|---|---|---|
| `/api/text2img` | `402` plan | exists |
| `/api/image-editor` | `402` plan | exists |
| `/api/background-remover` | `402` plan | exists |
| `/api/colorizer` | `402` plan | exists |
| `/api/torch-srgan` | `402` plan | exists |
| `/api/waifu2x` | `402` plan | exists |
| `/api/creative-upscale` | `402` plan | exists |
| `/api/image-replace` | `402` plan | exists |
| `/api/text-generator` | `402` plan | exists |
| `/video-api/text2video` | `403 "Video generation is only available for paid users"` | exists, plan-gated harder |
| `/video-api/img2video` + dead URL | `400 "image URL returned HTTP 404"` | validates the image before the plan check |
| `/video-api/status/<unknown id>` | `404 "Task not found"` | polling contract works |
| any image route, bogus key | `401` | auth precedes everything |
| `/api/chat`, `/v1/chat/completions` | `500 model not found`, `404` | no chat surface at these paths |

Tool-layer checks (all passed):

| Case | Result |
|---|---|
| unknown `model` | rejected by the input schema before the call (enum) |
| `text2img` without prompt | `PROMPT_REQUIRED` |
| image op without image | `IMAGE_REQUIRED` |
| image op with a missing local path | `FILE_NOT_FOUND` (no request sent) |
| `text-generator` without prompt | `PROMPT_REQUIRED` (was `IMAGE_REQUIRED` — fixed) |
| any image op on the free account | `PLAN_REQUIRED` + provider text |
| video on the free account | `NO_PRO_SUBSCRIPTION` + provider text |
| `deepai_status` | reports `blocked: PLAN_REQUIRED`, last call with timestamp |

**Not tested: a successful generation.** That needs an active Pro subscription;
no call was fabricated to paper over it. The success contract (`{id, output_url}`)
is documented, not observed on this account.

## Provider limits (read from DeepAI's pages, 2026-12-07)

### Plan allowances per month

| | Free | Pro $9.99 ($7.50 annual) | Mega $29.99 ($22.50) | Giga $99.99 ($75) |
|---|---|---|---|---|
| HD images | limited | 500 | 1,500 | 10,000 |
| Genius images | ✕ | 60 | 150 | 700 |
| Super Genius 2K | ✕ | 10 | 40 | 125 |
| Chat messages (standard) | limited | 2,000 | 10,000 | 45,000 |
| Genius chat | ✕ | 250 | 500 | 1,000 |
| Super Genius chat | ✕ | 30 | 90 | 300 |
| HD video | ✕ | 25 s | 80 s | 350 s |
| Hollywood 2K video | ✕ | 8 s | 30 s | 120 s |
| API access | **no** | **yes** | yes | yes |

Overage from the prepaid wallet: $1 per 100 HD images (1¢), 12 Genius (8¢),
4 Super Genius 2K (25¢); chat $1 per 350 / 50 / 16 messages; video 20¢/s HD,
30¢/s Hollywood; songs 10¢; website credits 25¢. Allowances refresh monthly from
the subscription date and do not roll over.

### Request constraints (image)

- One image per request; `multipart/form-data`; header `api-key` (not Bearer).
- `width`/`height`: strings, 128–1536, multiples of 32, default 512. Above ~700
  or below 256 the docs warn of strange outputs. Recommended standard sizes:
  1024x576, 1024x720, 512x512, 768x1024, 576x1024; HD: 1216x832, 1152x896,
  1024x1024, 896x1152, 832x1216.
- `image_generator_version`: standard | hd | genius | super_genius.
  `resolution` 2k|4k applies only to super_genius; `genius_preference` is
  anime|photography|graphic|cinematic.

### Request constraints (video)

- `prompt` ≤ 3000 characters (longer → `400`).
- `duration` 5–15 s; `shape`: square|landscape|standard|vertical|portrait|auto;
  Hollywood + img2video forces `shape=auto`.
- `image` up to 20 MB, must decode as an image; file, URL, or base64.
- Billing only for completed videos; credits reserved on submit, released on fail.
- Status record (and `output_url`) survives **1 hour** after completion, then 404.

### Rate limits and remaining quota

- **No published rate limit.** The docs constrain monthly allowance and wallet,
  not requests/second or concurrency. Plan for a queue; do not assume a number.
- **No endpoint reports remaining allowance.** `deepai_status` can only report
  the last call outcome; check https://deepai.org/dashboard for the balance.
- `401` is overloaded: bad key **or** exhausted allowance. The body text is the
  only way to tell them apart.

### Content and output

- Prompts and images are moderated: rejected at submit (`400`) or surfaced as
  `{"status":"failed","error":"NSFW detected"}`.
- Image `output_url` lifetime is **not stated** in DeepAI's docs. A third-party
  guide (Apiframe, 2026-10-17) says roughly 24–48 hours — unverified, so treat
  every image URL as temporary and download what matters.
- The legacy `/api/text-generator` is GPT-2 class: real, but not a chat model and
  not routed anywhere.

## Limits worth knowing

- One image per request; video results disappear one hour after completion.
- Prompts and images are moderated (400 at submit, or `failed: NSFW detected`).
- The legacy `/api/text-generator` is a GPT-2-class model — not a substitute for
  a chat provider, and not wired into the router.
- Billing is real money per call once the monthly allowance is gone. Nothing in
  this harness calls DeepAI automatically.
