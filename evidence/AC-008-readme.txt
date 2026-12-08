AC-008 - README covers install (both OSes), verify, rollback, >=5 failure modes; its commands exist
README headings:
  # Kraken installer
  ## Prerequisites
  ## One command per OS
  ### Exit codes and warnings
  ## What each prompt means
  ## What each numbered step does
  ## Verify it yourself
  ## Rollback
  ## Troubleshooting
Windows command (install.ps1) present: True
POSIX command (install.sh) present: True
Verify section present: True
Rollback section present: True
Failure-mode table rows: 8 (need >=5)
  | Node missing or old | `[!!] Node.js is not installed` or `Node >= 20 required` | Windows
  | winget or npm offline | step 2 `[--]` with `npm install` skipped/failed, or winget error
  | OpenCode config parse error | step 5 `[!!]` or `opencode debug config` exits non-zero | 
  | MCP shows disconnected | `opencode mcp list` prints `disconnected` / `needs auth` for a 
  | Provider key rejected or provider unreachable | step 6 `[!!]` with `invalid or expired k
  | Rollback refuses wrong target | `[!!] rollback target mismatch` | You are in a different
  | Vendored files stopped matching `manifest.json` | `--verify-manifest` prints `[!!] drift
  | Hermes bridge skipped | step 7 `[--] Hermes config.yaml not found` | Install/start Herme

COMMAND: node tui/index.mjs --help
EXIT: 0
OUTPUT: Kraken installer Usage: node tui/index.mjs [mode] [options]
COMMAND: node tui/index.mjs --version
EXIT: 0
OUTPUT: kraken-installer 0.1.0 (node v24.20.0)
COMMAND: powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Help
EXIT: 0
OUTPUT: Kraken installer (Windows bootstrap) Usage:

VERDICT: PASS - both OS commands, verify+rollback sections and 8 failure-mode rows documented; --help/0, --version/0, install.ps1 -Help/0
