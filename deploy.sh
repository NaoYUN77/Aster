#!/usr/bin/env bash
set -Eeuo pipefail

# Aster one-command deployment entry point.
#
# Local (inside a clone):        ./deploy.sh [command] [options]
# Remote one-liner (no clone):   curl -fsSL https://raw.githubusercontent.com/NaoYUN77/Aster/main/deploy.sh | bash
#
# When this script does not sit inside an Aster checkout it clones the repository
# to ${ASTER_DIR:-/opt/aster} (or $HOME/aster when /opt is not writable) and then
# hands off to scripts/deploy/quick-deploy.sh.

REPO_URL="https://github.com/NaoYUN77/Aster.git"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-}")" 2>/dev/null && pwd || true)"

is_aster_repo() {
  [ -f "$1/docker-compose.yml" ] \
    && [ -f "$1/scripts/deploy/quick-deploy.sh" ] \
    && [ -f "$1/src/providers.ts" ]
}

# Parse --dir <path> early: it selects the install/checkout directory.
DIR_ARG=""
_remaining=("$@")
for ((i = 0; i < ${#_remaining[@]}; i++)); do
  case "${_remaining[$i]}" in
    --dir) DIR_ARG="${_remaining[$((i + 1))]:-}" ;;
    --dir=*) DIR_ARG="${_remaining[$i]#*=}" ;;
  esac
done

if [ -n "$SELF_DIR" ] && is_aster_repo "$SELF_DIR"; then
  exec bash "$SELF_DIR/scripts/deploy/quick-deploy.sh" "$@"
fi
if is_aster_repo "$PWD"; then
  exec bash "$PWD/scripts/deploy/quick-deploy.sh" "$@"
fi

# Remote path: we were piped (curl | bash) or launched outside a checkout.
command -v git >/dev/null 2>&1 || {
  printf 'error: git is required for remote install — install git first, or clone %s and run ./deploy.sh\n' "$REPO_URL" >&2
  exit 1
}

DIR="${DIR_ARG:-${ASTER_DIR:-}}"
if [ -z "$DIR" ]; then
  if [ -d /opt ] && [ -w /opt ]; then
    DIR="/opt/aster"
  elif [ ! -d /opt ] && mkdir -p /opt 2>/dev/null && [ -w /opt ]; then
    DIR="/opt/aster"
  else
    DIR="$HOME/aster"
  fi
fi

if is_aster_repo "$DIR"; then
  printf 'Using existing checkout at %s\n' "$DIR" >&2
  git -C "$DIR" fetch --quiet origin 2>/dev/null || true
  git -C "$DIR" pull --ff-only --quiet 2>/dev/null || printf 'note: checkout left as-is (pull not fast-forward)\n' >&2
else
  printf 'Cloning %s into %s\n' "$REPO_URL" "$DIR" >&2
  git clone --depth 1 "$REPO_URL" "$DIR"
fi

exec bash "$DIR/scripts/deploy/quick-deploy.sh" "$@"
