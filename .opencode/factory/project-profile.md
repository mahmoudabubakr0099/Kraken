# PROJECT PROFILE — Kraken@Opencode installer

## Identity
- Path: C:/Users/Mventor/Repos/researches/Kraken@Opencode
- Type: greenfield Node.js CLI/TUI project (ESM), no framework.
- Current contents: GOAL.md (spec), opencode.jsonc (pins build/test to opencode/subq-savant-1.4-free), package.json (scaffold added to satisfy project_guard).
- Runtime target: Node >= 20 on Windows 10/11 (primary), macOS/Linux (POSIX path, honest limits).

## Source of truth being vendored (READ-ONLY)
~/.config/opencode = C:/Users/Mventor/.config/opencode
- plugins/: 10 .js, 252,778 bytes total. capability-ledger, deepai, eval, factory, freellmapi, live-guard, memory, models, project-guard, router. All pure Node stdlib. All honor OPENCODE_CONFIG_DIR.
- agents/: build.md, test.md, verify.md, research.md, criticize.md, kraken.md (+ .bak-20261207 files NOT vendored).
- skills/: 5 bundles, 8 skills — Research{searxng,graphify}, Design{ui-ux-design,offline-first-ui}, Quality{standards-gate,capability-failure-protocol}, Infra{Docker}, Browser{tab-hygiene}. Store also enables 2 builtin skills (opencode, report) -> 10 enabled.
- mcp/: searxng/server.py (stdlib only), hermes-remote/server.py (stdlib only), docker/facade.mjs (stdlib only, spawns docker-engine/server.mjs), docker-engine/ (server.mjs + lib/*.js + tests, zero deps).
- scripts/: 9 files (harness-audit, eval_mine, durable-run, check-doc-constants, model-availability, ledger-proof, sync-providers, transcribe).
- docs/: 7 md + 1 html (hermes-bridge.md is the bridge contract).
- lib/: 3 curator modules. tests/: 5 .test.mjs + eval corpus.
- factory/stores/: mcp-store.json (9 entries, 5 enabled: Browse, SearXNG, Graphify, Docker, Hermes), skill-store.json (23 entries, 10 enabled).
- state/: RUNTIME state — NOT vendored (secrets, live sessions, hashes). state/secrets/providers.json holds keys.
- curator/: runtime blobs/logs — NOT vendored.

## Live config shape (opencode.jsonc, 645 lines, ~29KB)
- agents: free-fast(freepi/ling-3.0-flash), free-coder(freepi/deepseek-v4.1-flash), free-reason(deepai-free/claude-haiku-5-5), free-long(freepi/particle), free-router(freellmapi/auto:smart), plus general/explore overrides and hidden plan.
- providers: tokenrouter, openrouter, deepai-free, freepi, freellmapi. Keys are LITERAL in settings.apiKey (no env templating in OpenCode V2) -> installer MUST render from secrets store and sanitize the vendored template.
- mcp.servers: Browse (browse.exe abs path), SearXNG (py.exe + abs path), Hermes (py.exe + abs path + channel id), Graphify (remote url), Docker (node + abs path). Absolute Windows paths hard-coded -> templating required.

## External components
- OpenCode CLI: npm package opencode-ai; verify with opencode --version and opencode debug config.
- Hermes Agent: native install at %LOCALAPPDATA%/hermes (bin/hermes.exe, own uv venv, installs/<id>/facts.json), config hermes/config.yaml using key_env: TOKENROUTER_API_KEY, OPENROUTER_FREE_API_KEY. Bridge: Hermes-side mcp_servers.opencode-remote + Kraken-side Hermes MCP.
- FreeLLMAPI: desktop gateway 127.0.0.1:31416, unified key, media/search/embed.
- DeepAI Code lane: deepai-free; console key vs Code key differ.
- Search: self-hosted SearXNG at 127.0.0.1:8888 (external service, not vendored).

## Constraints (from GOAL.md, non-negotiable)
1. install.ps1 + install.sh -> same TUI engine.
2. TUI keyboard-driven, numbered steps, one-line explanations, live per-step status (pending/running/ok/skipped/failed), summary table, install-report.json. No compiler dep.
3. Idempotent; every overwrite backed up <file>.bak-<timestamp>.
4. --dry-run prints every intended write, marks steps would-do, touches nothing.
5. --yes + flags/env for every answer (CI).
6. Secrets: masked input, restricted-ACL store, never in repos/reports, grep proof.
7. Real verification: opencode --version, hermes --version, opencode debug config parses, plugin load, per-MCP reachability, one live call per provider, each pass/fail with reason; offline/skip labelled.
8. rollback restores pre-install from backups, names restored files.
9. For-dummies README: prereqs, one command per OS, prompt meanings, failure playbook, self-verify.
10. manifest.json: every vendored file + sha256 + origin path; verify mode.

## Decisions taken at READ
- Zero runtime npm dependencies for the installer itself (Node stdlib only). Rationale: harness plugins are already stdlib-only; avoids npm install failure class on clean machines; package.json dependencies:{} is verifiable. TUI = raw ANSI + readline + manual keypress handling.
- Vendored tree under vendor/harness/ mirroring ~/.config/opencode layout, with .template placeholders for absolute paths, channel ids and apiKey fields. state/ and curator/ excluded by allowlist manifest.
- Throwaway-HOME testing via OPENCODE_CONFIG_DIR + USERPROFILE/HOME overrides (plugins already honor OPENCODE_CONFIG_DIR).

## Capability inventory
- MCP enabled: Browse, SearXNG, Graphify, Docker, Hermes (all reachable this session).
- Skills: standards-gate, ui-ux-design, offline-first-ui, tab-hygiene, capability-failure-protocol, Docker, opencode, searxng, graphify, report.
- Lanes: build/test -> opencode/subq-savant-1.4-free (project pin, confirmed present); verify/research -> freepi/particle; criticize -> deepai-free/claude-haiku-5-5.
- Observed lane failures this run: explore and research children returned capacity 429 ('spare capacity busy'). Recorded; retried once on alternate lanes.
