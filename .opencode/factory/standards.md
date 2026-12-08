---
standards.generated: true
source: .opencode/factory/plan.md
---

# STANDARDS — Kraken installer

These are the engineering standards every build of this installer is measured
against, plus the known gaps that are accepted (or blocked) up front.

## Runtime and dependencies
- Node >= 20; ESM `.mjs` only. No TypeScript, no build step, no compiler.
- **Zero runtime npm dependencies** (Node stdlib only). `package.json`
  `dependencies` stays empty; tests use `node --test` and `node:assert`.
- TUI is raw ANSI + readline + manual keypress handling (no UI framework).

## Source of truth and file-safety
- The live harness at `~/.config/opencode` is **READ-ONLY**. Only
  `tools/vendor.mjs` reads it; it never writes, renames, deletes or chmods
  anything there. Source integrity is proven by a sha256 set before/after.
- Vendored output is restricted to `<repo>/vendor/harness/**` and
  `<repo>/vendor/templates/**`; the pipeline refuses sources inside the repo
  and destinations that escape it.
- `state/`, `curator/`, `memory/`, `models/`, `node_modules/`, `__pycache__/`,
  `*.bak*`, `.deleted` and runtime `service.json` data are never vendored.
- Writes are atomic (temp file + rename in the same directory). Every
  overwrite is backed up first as `<file>.bak-YYYYMMDDTHHMMSSZ` (UTC).
- Installs are idempotent: unchanged files are skipped, changed files are
  backed up, removed files are reported.

## Secrets
- Secret values never appear in the repo, in generated reports, in logs or in
  command lines. Reports use `[REDACTED]`.
- Canonical store: `<configDir>/state/secrets/providers.json`, written
  atomically and ACL-restricted (`icacls` on Windows, `chmod 600` on POSIX).
  Restriction failures are reported, never fatal.
- Templates carry `{{SECRET:<provider>}}` placeholders only. Rendering fails
  closed on any unresolved token.
- Every build ships a secret-literal scan (known provider prefixes, JWT,
  UUID, high-entropy assignments) and the evidence must show zero hits.

## Correctness and evidence
- `--dry-run` touches nothing (tree hash before/after must match) and marks
  steps `would-do`.
- `manifest.json` carries `sha256`, `size`, `mode`, `installPath` and a
  tilde-form `origin` for every vendored file; verify mode fails on drift or a
  missing file.
- Verification is honest: every check is pass / fail / skip **with a reason**.
  Offline or unauthenticated checks are labelled, never faked as success.
- Rollback restores pre-install backups and proves sha256 equality with the
  hashes recorded before installation; mismatches are listed, not hidden.
- All tests use temp-dir sandboxes (`os.tmpdir()`), never the real config dir.

## Accepted gaps (must be surfaced, not hidden)
1. **Zero-dependency decision.** The installer deliberately has no runtime npm
   dependencies. Consequence: no third-party TUI widgets, no YAML library
   (Hermes `config.yaml` merging must be line-oriented and conservative), and
   all HTTP probing uses Node's built-in `fetch`. Accepted for reliability on
   clean machines.
2. **Hermes installer gap.** There is no vendored Hermes installer. The install
   step detects `hermes --version`; if missing it runs the documented official
   install path or reports the exact blocked reason. It never fakes success.
3. **Graphify auth gap.** Graphify is a remote MCP (`https://api.graphify.com/mcp`)
   whose authentication is not vendored and cannot be provisioned by this
   installer. The server entry is installed, and its reachability check is
   reported as skip/fail with the auth reason until the user authenticates.
4. **POSIX gap.** Windows 10/11 is the proven target. macOS/Linux are supported
   in code paths but not executed on this machine; `install.sh` refuses
   MSYS/MinGW unless `KRAKEN_ALLOW_GITBASH=1`, and POSIX behavior is only
   syntax-checked (Git Bash) rather than fully verified.
