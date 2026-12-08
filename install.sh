#!/usr/bin/env sh
# Kraken installer bootstrap for macOS/Linux (POSIX sh).
#
# Checks Node >= 20, refuses to pretend Git Bash/MSYS is a POSIX target, then
# hands off to tui/index.mjs. Usage: sh install.sh [installer options]
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ALLOW_GITBASH=${KRAKEN_ALLOW_GITBASH:-0}
FORCE_POSIX=0
for arg in "$@"; do
  case "$arg" in
    --force-posix) FORCE_POSIX=1 ;;
  esac
done

KERNEL=$(uname -s 2>/dev/null || echo unknown)
case "$KERNEL" in
  MINGW*|MSYS*|CYGWIN*)
    if [ "$ALLOW_GITBASH" != "1" ] && [ "$FORCE_POSIX" -ne 1 ]; then
      echo "[!!] Git Bash/MSYS is not a POSIX target." >&2
      echo "     Run from WSL, macOS or Linux, or set KRAKEN_ALLOW_GITBASH=1 (or pass --force-posix) to continue anyway." >&2
      exit 1
    fi
    echo "[--] warning: running under $KERNEL; native POSIX behavior is not guaranteed" >&2
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "[!!] Node.js >= 20 is required but 'node' was not found." >&2
  case "$KERNEL" in
    Darwin) echo "     Install: brew install node   (or https://nodejs.org)" >&2 ;;
    Linux)  echo "     Install with your package manager, or see https://nodejs.org/en/download" >&2 ;;
    *)      echo "     Install Node 20+ from https://nodejs.org" >&2 ;;
  esac
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
  echo "[!!] Node >= 20 required; found $(node --version)." >&2
  echo "     Update Node from https://nodejs.org or your package manager." >&2
  exit 1
fi

exec node "$SCRIPT_DIR/tui/index.mjs" "$@"
