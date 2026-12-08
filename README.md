# Kraken installer

One command installs the Kraken agent stack into your OpenCode config
directory: the harness (plugins, agents, skills, MCP servers, docs, scripts),
the rendered `opencode.jsonc`, provider keys, and the Hermes bridge.

It is a plain Node.js TUI: no npm dependencies, no compiler, no build step.
Every run writes `install-report.json` with a status per step.

## Prerequisites

- **Node.js >= 20** - `node --version` must print `v20` or newer. The entry
  scripts check this and print an install command when it is missing.
- **npm** - only needed to install the OpenCode CLI.
- **OpenCode CLI** - `opencode --version` (step 2 can install it with npm).
- **Hermes Agent** - `hermes --version`. The installer never installs Hermes;
  if it is missing, step 3 reports BLOCKED with the official command.
- **Python 3** (optional) - needed by the SearXNG and Hermes MCP servers.
- Provider keys (optional) - FreeLLMAPI, DeepAI Code, TokenRouter, OpenRouter,
  free-pi. Without a key the provider block is dropped and recorded as skipped.

## One command per OS

Windows (PowerShell):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

macOS / Linux:

```sh
sh ./install.sh
```

Both scripts hand off to the same engine, `tui/index.mjs`. From Git Bash use
`KRAKEN_ALLOW_GITBASH=1 sh ./install.sh` (or `--force-posix`) and read the
printed warning: POSIX behavior is not guaranteed there.

Useful modes:

```sh
node tui/index.mjs --dry-run      # detect + show intended writes, write nothing
node tui/index.mjs --yes          # never prompt (CI / scripted installs)
node tui/index.mjs --home /tmp/kraken-home --yes   # throwaway sandbox (POSIX)
node tui/index.mjs --doctor       # environment diagnostics
node tui/index.mjs --verify-manifest
node tui/index.mjs --open-keys       # open the provider signup pages at the end
node tui/index.mjs --rollback
```

On Windows the same commands run through PowerShell, with a Windows sandbox path:

```powershell
node tui/index.mjs --home C:\tmp\kraken-home --yes   # throwaway sandbox (Windows)
```

`--dry-run` performs every detection and prints every intended write without
touching disk. Its report marks **every** step `would-do` (never `ok` or
`skipped`), records `readOnly: true|false` per step, and keeps the real
detection outcome in the step's checks and reason (for example
`read-only: node v24.20.0, opencode v2.4.4`).

### Exit codes and warnings

An install can succeed with warnings. The exit code is non-zero **only** when
a fatal step failed (preflight hard failure, harness copy failure, config
render/parse failure, OpenCode missing after a required install) or a step is
`blocked`. A bad provider key, an unreachable provider, a skipped Hermes bridge
or a failed verify check are warnings: the install still exits 0. The final
`VERDICT:` line reads `DONE with N warning(s)`, the summary table shows the
warnings count, and every warning is a `fail` check (with command, HTTP status
and reason) in `<config dir>/state/install/install-report.json`.

## What each prompt means

- **`Install into <config dir>? [Y/n]`** - the only confirmation before writes.
  Press Enter or `y` to continue, `n` to abort, `q` (or Ctrl+C) to cancel.
- **`<Provider>: no key found` menu** - choose `Skip` or
  `Enter key (input hidden)`. Up/Down or `j`/`k` move, Enter chooses, digits
  jump, `q` quits.
- **`<Provider> key:`** - masked input: every character prints `*`,
  Backspace edits, Enter submits, Ctrl+C cancels. The value is never echoed
  and never written to the report.
- `--yes` disables every prompt; keys then come from `KRAKEN_<PROVIDER>_KEY`
  (or the documented `*_API_KEY` / `*_TOKEN` variables) and the secrets store.
  FreeLLMAPI accepts `KRAKEN_FREELMAPI_KEY`, `KRAKEN_FREELLMAPI_KEY`,
  `FREELMAPI_KEY` or `FREELLMAPI_KEY`. Every key found in the environment is
  also persisted to `<config>/state/secrets/providers.json` (restricted), so a
  later run finds it again.

## What each numbered step does

1. **Preflight** - detects OS/arch, Node, npm, Python, OpenCode, Hermes and free
   disk. Writes nothing. A Node < 20 or unsupported OS is a hard failure.
2. **OpenCode CLI** - runs `opencode --version`. When missing it offers
   `npm i -g opencode-ai` (interactive), skips with the reason in `--yes`
   unless `KRAKEN_ALLOW_NETWORK_INSTALL=1`.
3. **Hermes Agent** - runs `hermes --version`. Missing Hermes is reported as
   BLOCKED with the documented install command, never as success.
4. **Harness files** - copies `vendor/harness/**` into the config dir while
   rendering `{{HOME}}` / `{{CONFIG_DIR}}` / `{{CHANNEL_ID}}` tokens. Files that
   are byte-identical are skipped; changed files are backed up first as
   `<file>.bak-YYYYMMDDTHHMMSSZ`.
5. **OpenCode config** - renders `opencode.jsonc` from the template. Provider
   blocks with no key are dropped and recorded. The result is parsed as JSONC
   before writing, the previous file is backed up, and the new file is
   ACL-restricted (600 + icacls) because OpenCode V2 cannot template keys.
6. **Free providers** - collects keys (masked or env), saves them to
   `<config>/state/secrets/providers.json` (restricted), then probes exactly
   what `opencode.jsonc` configured: `GET <baseURL>/models` and a one-token
   `POST <baseURL>/chat/completions` per provider (8 second timeout). Zero-cost
   requests only; each check records the exact HTTP status and a scrubbed body
   head. A failing provider is a warning, never an abort.
7. **Hermes bridge** - merges `mcp_servers.opencode-remote` into Hermes
   `config.yaml` with a line-preserving edit and a timestamped backup. An
   existing entry is left untouched; a missing Hermes config is skipped.
8. **Verify** - runs `opencode --version`, `hermes --version`,
   `opencode debug config` (must exit 0 and parse as JSON), `opencode debug
   agents` (agent count), a `node` import of every installed plugin, and
   `opencode mcp list` (per-server connected/disconnected with a reason).
   Every check is pass/fail/skip with command, exit code and output head.

## Lane policy (rate limits)

Subagent pins live in `agents/*.md` frontmatter (`model:`) and
`opencode.jsonc` `agents.<name>.model` (the config value wins). A reinstall
rewrites both from `vendor/harness`: hand-edited pins go back to the vendored ones.

After a confirmed interrupt the watchdog writes
`state/lane/deny-providers.json`:

    {"providers":["freepi"],"until":"2026-12-09T22:00:00Z","reasons":{"freepi":"interrupted after 6.0m stall (...)"}}

`providers` stays denied until `until` (next local midnight, stored as UTC).
An expired or unparseable `until` voids the whole mark: the file is ignored.

A child with no token movement for 6 minutes is treated as dead, whatever its
job row says; a 429 retry/error at or after its last movement counts the same.
The watcher interrupts it (at most 5 per run) and denies that provider for the
rest of the day.

Two scheduled tasks keep this running (logs in `state/lane/`):
- `OpenCode-LaneWatch` - every 5 minutes, `lane-watch.py --interrupt --quiet` -> `watch.log`
- `OpenCode-LaneDaily` - daily at 07:00, `lane-daily-check.py` -> `daily.log`

Install them (or pass `-Remove` to delete them):

    powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.config\opencode\scripts\install-lane-tasks.ps1"

Disable without deleting:

    schtasks /change /tn OpenCode-LaneWatch /disable
    schtasks /change /tn OpenCode-LaneDaily /disable

A deny mark needs an OpenCode restart to arm the plugin hook; pins apply to new
children immediately.

## Verify it yourself

Exactly three commands, after an install:

```sh
node tui/index.mjs --verify-manifest
opencode debug config
opencode mcp list
```

- `--verify-manifest` re-hashes every vendored file against `manifest.json`.
- `opencode debug config` prints the merged config sources as JSON; it must
  exit 0.
- `opencode mcp list` prints one line per MCP server with its status.

The installer's own report is `<config dir>/state/install/install-report.json`
(or `./install-report.json` for `--dry-run`).

## Rollback

```sh
node tui/index.mjs --rollback
```

It reads the last install report, restores every backed-up file, deletes files
the installer created, and checks each restored file against the sha256 that
was recorded before installation. It refuses to run when the report targets a
different config directory than the active one; pass `--force` to override that
refusal deliberately. Use `--report <path>` to roll back from a specific report.

## Troubleshooting

| Failure | What you see | Fix |
|---|---|---|
| Node missing or old | `[!!] Node.js is not installed` or `Node >= 20 required` | Windows: `winget install --id OpenJS.NodeJS.LTS -e` (or `.\install.ps1 -InstallNode`). macOS/Linux: install Node 20+ from https://nodejs.org or your package manager, then re-run. |
| winget or npm offline | step 2 `[--]` with `npm install` skipped/failed, or winget errors | Reconnect, or install OpenCode yourself: `npm i -g opencode-ai`. The rest of the install continues. |
| OpenCode config parse error | step 5 `[!!]` or `opencode debug config` exits non-zero | Restore the backup next to the file (`opencode.jsonc.bak-...`), fix the JSONC, re-run `node tui/index.mjs --yes`. |
| MCP shows disconnected | `opencode mcp list` prints `disconnected` / `needs auth` for a server | Check the server path exists, Python is on PATH, and for Graphify sign in with `/mcps`. Re-run `opencode mcp list` to confirm. |
| Provider key rejected or provider unreachable | step 6 `[!!]` with `invalid or expired key (HTTP 401/403)`, `model or endpoint not found (HTTP 404)`, `rate limited (HTTP 429)` or `provider unavailable` | Provider probes are warnings, never an abort. 401/403: wrong or expired key - re-enter it or set `KRAKEN_<PROVIDER>_KEY`. 404: the configured model or baseURL changed. 429: wait and re-run. 5xx/timeout: the provider is down; the rest of the install is still valid. |
| Rollback refuses wrong target | `[!!] rollback target mismatch` | You are in a different config dir than the report. Re-run from the original location, pass `--report <path>`, or use `--force` only if you really mean it. |
| Vendored files stopped matching `manifest.json` | `--verify-manifest` prints `[!!] drift: harness/...` for one or more files and exits 1 | Something changed `vendor/` outside the pipeline (typically a manual sync from the live config dir - a plain copy keeps the source mtimes and never updates the manifest). Re-run `node tools/vendor.mjs`: it rebuilds `vendor/` and rewrites `manifest.json` in the same pass. Then re-run `node tui/index.mjs --verify-manifest`. Never edit or copy into `vendor/` by hand. |
| Hermes bridge skipped | step 7 `[--] Hermes config.yaml not found` | Install/start Hermes once (`hermes --version`), then re-run. The rest of the stack is already installed. |

## License

MIT - see [LICENSE](LICENSE). Fully open source: use, modify, redistribute, sell.

## Skill library

The eight enabled Claude skills are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Another 272 skills from the same ten repositories are catalogued (not loaded) in
[docs/skill-library.md](docs/skill-library.md) - searchable by id, repo and license.

## Skill library commands

Only eight Claude skills ship enabled. The other 272 are catalogued in
`docs/skill-library.md` and `data/skill-index.json`; enable any one by name:

```sh
node tui/index.mjs --skill-list seo        # search the catalogue
node tui/index.mjs --skill-install grill-me
```

`--skill-install` copies from `~/.config/opencode/skill-library` when present,
otherwise it shallow-clones that one upstream repo, copies the skill into
`skills/Claude/<id>/`, backs up any previous copy, and tells you to restart.
Refuses to guess: a name that exists in two repos lists candidates instead.
