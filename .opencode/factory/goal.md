# GOAL — Kraken one-command installer

## Objective
Build a keyboard-driven TUI installer (Windows-first, honest POSIX path) that turns a clean machine into the full Kraken agent stack — OpenCode CLI, Hermes Agent, the harness (plugins, agents, skills, MCP servers, live guard), FreeLLMAPI + DeepAI Code + TokenRouter + OpenRouter free providers, and the Hermes bridge — for a user who has never installed an agent stack. Dry-run, throwaway-HOME install, manifest verify, secret-scan, non-interactive install and rollback must all be proven by command + output. Source harness is vendored READ-ONLY from ~/.config/opencode.

## Assumptions
- Target config dir = OPENCODE_CONFIG_DIR || <home>/.config/opencode; --home sandboxes it.
- Zero runtime npm deps for the installer; Node >=20 required, bootstrapped by entry scripts.
- Harness source is this machine's ~/.config/opencode; state/ and curator/ are never vendored.
- OpenCode V2 has no env templating for provider keys, so rendered opencode.jsonc holds literal keys from the restricted secrets store and is itself ACL-restricted; the repo and reports never contain them.
- POSIX is exercised only to the extent the machine can (Git Bash if present); macOS/Linux execution is a stated gap.

## Acceptance criteria
- AC-001 (AC1) — `install.ps1` and `install.sh` exist, are executable, and both call the same TUI entry point.
- AC-002 (AC2) — TUI runs to completion on this machine in `--dry-run`, exits 0, and writes a report naming every step with a status.
- AC-003 (AC3) — TUI runs to completion in a throwaway HOME (`--home <path>`), producing a config tree that `opencode debug config` parses, with 9 plugins, 5 agents, 5 skill bundles and the enabled MCPs present.
- AC-004 (AC4) — `manifest.json` exists with sha256 per vendored file, and a `verify` mode re-checks them.
- AC-005 (AC5) — No secret literal in the repo or in any generated report (grep evidence attached).
- AC-006 (AC6) — `--yes` non-interactive install works with env-provided keys in the throwaway HOME.
- AC-007 (AC7) — `rollback` restores the pre-install tree; sha256 of restored files equals pre-install values.
- AC-008 (AC8) — README explains install, verify, rollback, and the top 5 failure modes.

## Verification rules
- PASS requires an evidence file with the command and its captured output.
- Dry-run purity is proven by a tree hash before/after.
- Rollback equality is proven by sha256 comparison with hashes recorded pre-install.
- Lanes: build/test = opencode/subq-savant-1.4-free; verify = read-only; one retry max on 429.
- No paid API calls; provider liveness uses /models or a zero-cost call.
