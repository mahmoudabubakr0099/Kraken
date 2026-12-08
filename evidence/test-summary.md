# Independent acceptance test summary (final run)

- Suite: `tests/e2e/acceptance.test.mjs` (black-box: spawns `node tui/index.mjs`, `install.ps1`, `install.sh` as child processes)
- Exact command: `node --test "tests/e2e/*.test.mjs"`
  - Note: the literal `node --test tests/e2e/` is rejected by Node v24.20.0 on this machine (directory treated as a module: `Cannot find module ...\tests\e2e`); the quoted glob is the equivalent working form.
- Full output: `evidence/test-acceptance.txt`
- Pre-fix baseline (kept as-is): `evidence/test-prefix-baseline.txt`
- Environment: Windows 11, Node v24.20.0, OpenCode v2.4.4, Hermes Agent v0.23.6, Python 3.14.7
- **Totals: 11 tests - 11 PASS, 0 FAIL - duration 162.63 s - exit 0**

## AC table

| AC | Result | Exact command | Output excerpt (2 lines) |
|---|---|---|---|
| AC-001 | **PASS** | `node --test --test-name-pattern "AC-001" tests/e2e/acceptance.test.mjs` | `✔ AC-001 entry points exist, share the same engine and guard MSYS (16244.5ms)` / `ℹ pass 11  ℹ fail 0` |
| AC-002 control | **PASS** | `node --test --test-name-pattern "AC-002 control" tests/e2e/acceptance.test.mjs` | `✔ AC-002 control: config dir churns without the installer (16397.2ms)` / `[CONTROL PROVEN] no installer ran, yet the config dir churned: 4 path(s) in 2 x 8 s` |
| AC-002 | **PASS** | `node --test --test-name-pattern "AC-002 dry-run" tests/e2e/acceptance.test.mjs` | `✔ AC-002 dry-run is pure and writes a fully populated would-do report (10001.6ms)` / `[i] full-tree diff after dry-run: 0 path(s)` |
| AC-003 | **PASS** | `node --test --test-name-pattern "AC-003" tests/e2e/acceptance.test.mjs` | `✔ AC-003 throwaway-home install produces plugins, agents, skills, MCPs and a parseable config (16076.7ms)` / `ℹ pass 11  ℹ fail 0` |
| AC-004 | **PASS** | `node --test --test-name-pattern "AC-004" tests/e2e/acceptance.test.mjs` | `✔ AC-004 manifest covers every vendored file and verify detects a flipped byte (721.6ms)` / `ℹ pass 11  ℹ fail 0` |
| AC-005 | **PASS** | `node --test --test-name-pattern "AC-005" tests/e2e/acceptance.test.mjs` | `✔ AC-005 no secret literals in repo/reports while the rendered config keeps the key literal (17163.0ms)` / `ℹ pass 11  ℹ fail 0` |
| AC-006 | **PASS** | `node --test --test-name-pattern "AC-006" tests/e2e/acceptance.test.mjs` | `✔ AC-006 non-interactive install with five env keys renders all providers and stores secrets restricted (36671.1ms)` / `[ok] FreeLLMAPI one-token live call PASSED with the machine key` |
| AC-007 | **PASS** | `node --test --test-name-pattern "AC-007" tests/e2e/acceptance.test.mjs` | `✔ AC-007 rollback restores the seeded tree by sha256 and deletes created files (16103.0ms)` / `ℹ pass 11  ℹ fail 0` |
| AC-008 | **PASS** | `node --test --test-name-pattern "AC-008" tests/e2e/acceptance.test.mjs` | `✔ AC-008 README covers install/verify/rollback/failure modes and its commands exist (1123.5ms)` / `[i] README failure modes: 7` |
| Idempotency | **PASS** | `node --test --test-name-pattern "idempotency" tests/e2e/acceptance.test.mjs` | `✔ idempotency: second install changes nothing and reports 0 writes (31762.8ms)` / `ℹ pass 11  ℹ fail 0` |
| Rollback refusal | **PASS** | `node --test --test-name-pattern "rollback refuses" tests/e2e/acceptance.test.mjs` | `✔ rollback refuses a report whose config-dir fingerprint does not match (189.7ms)` / `ℹ pass 11  ℹ fail 0` |

## AC-002 attribution + control

Control result (this run, no installer running - the test only waits 2 x 8 s and hashes):

```
[CONTROL PROVEN] no installer ran, yet the config dir churned: 4 path(s) in 2 x 8 s
  ~ state/live/injections.jsonl
  ~ state/live/ses_dbd8a0483ffeC1jBwHrjYtsMGU.json
  ~ state/live/injections.jsonl
  ~ state/live/ses_dadb1fe8dffetVOJN0IMXOa4pn.json
```

The churn is ambient harness telemetry, independent of the installer:

- `state/live/ses_*.json` is written by `vendor/harness/plugins/live-guard.js` (`fileFor(sessionID)` -> `STATE_DIR/<sessionID>.json`); filename stem = `sessionID`, content = `{sessionID, epoch, calls, heavy, tools, ...}`.
- `state/lane/lane-events.jsonl` is written by `vendor/harness/plugins/lane-health.js` (`LANE_DIR/lane-events.jsonl`) as a cross-session event log. Example lines from the log (other sessions, not the installer):
  `{"at":"2026-12-08T01:56:53.831Z","session":"ses_dacb52a85ffe36dMy0g8crjWVf","agent":"build","lane":"build@opencode/subq-savant-1.4-free","type":"child.finish","outcome":"succeeded","busySeconds":1271,"tokens":145210,"tools":76,...}`
  `{"at":"2026-12-08T01:58:05.339Z","session":"ses_dacae74b9ffeIQW0usdfO44gr8","agent":"free-fast","lane":"free-fast@freepi/ling-3.0-flash","type":"provider.error","errorType":"provider.rate-limit","httpStatus":429,"provider":"freepi","model":"ling-3.0-flash","retryAfterMs":951000}`

The AC-002 predicate excludes only `state/live/**` and `state/lane/**`, asserts zero additions/removals elsewhere, no `*.bak-*`, byte-identical `opencode.jsonc`/`plugins`/`agents`/`skills`/`mcp`/`docs`/`scripts`/`state/install`, validates the excluded files' content as harness telemetry, and requires all 8 dry-run steps to be `would-do`. In this run the dry-run window had 0 differing paths.

## Defects

None in this run. For history: the pre-fix baseline (`evidence/test-prefix-baseline.txt`) had AC-002 and AC-006 failing; both are green now.
