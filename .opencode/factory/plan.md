# PLAN — Kraken one-command installer

## Mission
`install.ps1` / `install.sh` -> `tui/index.mjs`: detect, install/vendor OpenCode + Hermes + full Kraken harness + provider config + Hermes bridge, verify for real, report JSON, roll back. Zero runtime npm dependencies.

## Architecture (files to build)
- `tui/index.mjs` — entry point; arg/env parsing; mode dispatch (install | dry-run | verify-manifest | rollback | doctor).
- `tui/ui.mjs` — ANSI TUI: numbered steps, one-line explanations, per-step status glyphs (pending/running/ok/skipped/failed/would-do), keyboard nav for review, masked password prompt (raw keypress, no echo), spinner, summary table. Pure stdlib.
- `tui/core/paths.mjs` — resolve HOME/config dir cross-platform; `--home` sandbox; OPENCODE_CONFIG_DIR precedence.
- `tui/core/fsx.mjs` — atomic write (tmp+rename), backup `<file>.bak-<ISO>`, copyTree, sha256, walk, mode/ACL helpers (icacls / chmod 600).
- `tui/core/render.mjs` — token substitution {{CONFIG_DIR}} {{HOME}} {{NODE}} {{PYTHON}} {{PYTHON_WIN}} {{CHANNEL_ID}} {{SECRET:*}}; refuses to emit a rendered file containing an unresolved token.
- `tui/core/secrets.mjs` — secrets store at <config>/state/secrets/providers.json; load/save; masked prompt; env/flags for --yes; ACL restrict; never log values; `[REDACTED:name]` in reports.
- `tui/core/manifest.mjs` — manifest.json build (path, origin path, sha256, size, mode), verify mode with drift list.
- `tui/core/report.mjs` — install-report.json schema v1 (mode, timestamps, steps[], actions[], checks[], secretScan, backups, summary).
- `tui/core/rollback.mjs` — read report -> restore each backup, delete installer-created files, verify sha256 == preinstall hash, print restored list.
- `tui/core/exec.mjs` — timeout-bounded child_process, capture stdout/stderr head+tail, never echo env values.
- `tui/steps/0-preflight.mjs` — OS/arch/node/npm/python/opencode/hermes detection; disk; write report skeleton.
- `tui/steps/1-opencode.mjs` — detect or `npm i -g opencode-ai@<pin>`; record `opencode --version`.
- `tui/steps/2-hermes.mjs` — detect `hermes --version`; if missing, run documented official install or print exact blocked reason (no fake success).
- `tui/steps/3-harness.mjs` — copy vendor/harness -> config dir (plugins/agents/skills/mcp/scripts/docs/lib/tests/factory/stores), rendering templates; backup on change; skip unchanged (idempotent).
- `tui/steps/4-config.mjs` — render opencode.jsonc.template with detected paths + keys; validate JSONC parses (strip comments); 600/ACL.
- `tui/steps/5-providers.mjs` — collect FreeLLMAPI/DeepAI-Code/TokenRouter/OpenRouter keys (masked or env); offline probe each baseURL /models; one zero-cost live call per configured provider; label SKIP when no key.
- `tui/steps/6-bridge.mjs` — install hermes-remote MCP (vendored) + merge Hermes config.yaml `mcp_servers.opencode-remote` (yaml preserved/backed up); webhook route optional.
- `tui/steps/7-verify.mjs` — opencode --version, hermes --version, `opencode debug config` parses, each plugin imports under node, `opencode mcp list` per-server reachability; every check pass/fail/skip with reason.
- `install.ps1` — ExecutionPolicy Bypass self-invoke, node detection + winget fallback, PATH refresh, `node tui/index.mjs @args`.
- `install.sh` — POSIX sh bootstrap (node check, clear error + install hint), exec node tui/index.mjs "$@"; refuses on MSYS/MinGW unless KRAKEN_ALLOW_GITBASH=1.
- `vendor/harness/**` — sanitized read-only copy (see profile), `vendor/templates/opencode.jsonc.template`.
- `tools/vendor.mjs` — READ-ONLY source scan: copy allowlisted files, replace machine absolutes with tokens, strip apiKey literals to {{SECRET:*}}, write manifest.json. Idempotent; refuses to write under the source tree.
- `tests/*.test.mjs` — node --test: dry-run purity (hash tree before/after), throwaway-home install, secrets scan, rollback sha256 equality, manifest drift detection, non-interactive.
- `README.md`, `REPORT.md`, `evidence/**`.

## Vendor allowlist (READ-ONLY source: ~/.config/opencode)
INCLUDE: plugins/*.js (10), agents/{build,test,verify,research,criticize,kraken}.md, skills/**/SKILL.md + references/**, mcp/{searxng,hermes-remote,docker,docker-engine}/**, scripts/*.{py,mjs} (exclude __pycache__), docs/*.md+html, lib/*.js, tests/*.mjs + tests/eval/*, factory/stores/*.json (sanitized: strip absolute paths), service.json (template).
EXCLUDE (never): state/**, curator/**, memory/**, models/history.jsonl, any *.bak*, opencode.jsonc itself (becomes template), node_modules, __pycache__, .deleted.
Rule: build children only ever READ the source; the installer writes only under the target config dir.

## Milestones
M1 — Skeleton + core + vendor pipeline + manifest (build A). Tests for fsx/secrets/manifest/render (test child).
M2 — TUI + all steps + verification + install.ps1/sh + README (build B).
M3 — Throwaway-home install + dry-run + rollback + secrets scan + non-interactive (test child); fix cycle.
M4 — Independent verify child runs every AC command, writes evidence; REPORT.md; critic review; final PASS matrix.

## AC -> evidence plan
- AC-001: `ls -l install.ps1 install.sh` mode bits; `bash -n install.sh`; PowerShell parse check; grep 'tui/index.mjs' both; both support --dry-run.
- AC-002: `node tui/index.mjs --dry-run --home <tmp>`; echo $LASTEXITCODE=0; install-report.json steps all would-do; tree hash unchanged.
- AC-003: throwaway install -> `OPENCODE_CONFIG_DIR=<tmp>/.config/opencode opencode debug config` exit 0; counts 10 plugins/≥9 named, 5 role agents, 5 bundles, enabled MCPs.
- AC-004: manifest.json entry count + `--verify-manifest` exit 0; tamper -> nonzero drift.
- AC-005: `rg --pcre2` known-prefix + high-entropy scan over repo and evidence; 0 hits; report shows [REDACTED].
- AC-006: `--yes` + env keys, stdin closed, throwaway home; exit 0; provider blocks present; secrets file mode 600/ACL.
- AC-007: seed config -> install -> rollback -> Get-FileHash/sha256 equality with report preinstall hashes.
- AC-008: README sections install/verify/rollback/5 failure modes; cross-check REPORT top-5.

## Lanes
- build/test: opencode/subq-savant-1.4-free (project pin). verify/research: freepi/particle. criticize: deepai-free/claude-haiku-5-5.
- Policy: one retry max per lane on 429; if a lane stalls 6 min, mark stopped and report. Never route product writes through unpinned lanes.

## Stop rule
All 8 ACs PASS with evidence files, or two consecutive LOOP rounds with no AC movement -> stop and report gaps honestly (never fabricate a PASS).
