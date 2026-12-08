# GOAL — Kraken@Opencode: one-command installer for the whole stack

Build a **TUI installer** that turns a clean machine into this machine: OpenCode + Hermes +
the Kraken harness (plugins, agents, skills, MCP servers, live guard) + the free-model
providers (FreeLLMAPI, DeepAI Code, TokenRouter, OpenRouter) + the Hermes bridge.

Audience: someone who has never installed an agent stack. Defaults must be safe, every step
must explain itself in one plain sentence, and nothing may be silently skipped.

## What must be installable

| Component | Source of truth on this machine | Notes |
|---|---|---|
| OpenCode CLI | npm package (`opencode-ai`), `opencode --version` | pin or follow latest, print the version installed |
| Hermes Agent | this box's install + config | `hermes --version`, profile dir |
| Plugins (9) | `~/.config/opencode/plugins/*.js` | factory, memory, router, models, live-guard, deepai, capability-ledger, freellmapi, project-guard |
| Agents (5 + config agents) | `~/.config/opencode/agents/*.md`, `opencode.jsonc` `agents` key | build/test/verify/research/criticize + free-* lanes |
| Skills (bundles) | `~/.config/opencode/skills/<Bundle>/<id>/SKILL.md` | Research, Quality, Design, Browser, Infra |
| MCP servers | `~/.config/opencode/mcp/**` + `factory/stores/mcp-store.json` | Browse, SearXNG, Graphify, Docker facade, Hermes bridge |
| Live harness | `plugins/capability-ledger.js`, `plugins/live-guard.js`, `state/`, `docs/`, `scripts/` | reconciler + signal inbox + guard + audits |
| FreeLLMAPI | desktop gateway on `127.0.0.1:31416`, unified key | chat + media + embeddings + search; video needs a key we do not have |
| DeepAI | media API key + DeepAI Code lane (`deepai-free`) | console key vs Code lane key differ — installer must say which it wants |
| TokenRouter | API key, `tokenrouter/*` provider | key-scoped catalog |
| OpenRouter | free-tier key, `openrouter/*` provider | free aliases only |
| Hermes integration | `docs/hermes-bridge.md`, Hermes↔Kraken MCP | webhook/Telegram delivery optional |

## Non-negotiable requirements

1. **Two entry points, same engine**: `install.ps1` (Windows) and `install.sh` (macOS/Linux) that
   bootstrap Node if missing and hand off to the TUI. One command each, documented in the README.
2. **TUI**: keyboard-driven, no native build step, no dependency that needs a compiler. Numbered
   steps with a one-line explanation, live status per step (`pending / running / ok / skipped / failed`),
   a final summary table, and a written `install-report.json`.
3. **Idempotent**: running twice changes nothing on the second run and says so. Every file the
   installer overwrites is backed up first (`<file>.bak-<timestamp>`).
4. **Dry-run is a real mode**: `--dry-run` performs every detection and prints every intended write
   without touching disk; the report marks each step `would-do`.
5. **Non-interactive mode**: `--yes` plus flags/env for every answer, so CI and scripted installs work.
6. **Secrets**: never printed, never written in plaintext into `opencode.jsonc`, never echoed back.
   Keys are collected with masked input, stored in a restricted-ACL secrets store, and referenced the
   way this stack already does it (`scripts/sync-providers.py` renders provider blocks; literal keys
   only where OpenCode V2 refuses templating). A `grep` proof that no key literal appears in the repo
   or in the report is part of the acceptance criteria.
7. **Real verification, not "done"**: after install, the report must contain actual command output for
   `opencode --version`, `hermes --version`, `opencode debug config` (parses), plugin load, MCP
   reachability for each enabled server, and one live model call per configured provider — each marked
   pass/fail with the failing reason. Offline/skip is allowed but must be labelled.
8. **Rollback**: `--uninstall` (or `rollback`) restores the pre-install config from the backups and
   states exactly which files it restored.
9. **"For dummies" README**: prerequisites, one command per OS, what each prompt means, what to do for
   each common failure, and how to verify the install yourself.
10. **Vendored assets with a manifest**: `manifest.json` listing every vendored file with its sha256 and
    origin path, so drift between this machine and the installer is detectable.

## Acceptance criteria (factory ACs)

- AC1 — `install.ps1` and `install.sh` exist, are executable, and both call the same TUI entry point.
- AC2 — TUI runs to completion on this machine in `--dry-run`, exits 0, and writes a report naming every
  step with a status.
- AC3 — TUI runs to completion in a throwaway HOME (`--home <path>`), producing a config tree that
  `opencode debug config` parses, with 9 plugins, 5 agents, 5 skill bundles and the enabled MCPs present.
- AC4 — `manifest.json` exists with sha256 per vendored file, and a `verify` mode re-checks them.
- AC5 — No secret literal in the repo or in any generated report (grep evidence attached).
- AC6 — `--yes` non-interactive install works with env-provided keys in the throwaway HOME.
- AC7 — `rollback` restores the pre-install tree; sha256 of restored files equals pre-install values.
- AC8 — README explains install, verify, rollback, and the top 5 failure modes.

## Constraints

- Windows-first, but no PowerShell-only logic that the POSIX path cannot express.
- No paid API calls in tests; use dry-run or the free lanes.
- Subagents: implementation on the SubQ lane (`opencode/subq-savant-1.4-free`), pinned per agent in
  this project's `opencode.jsonc`; verification stays read-only and independent.
- Every claim in the final report must name the command and its output. No "should work".
