#!/usr/bin/env bash
set -Eeuo pipefail

# Aster one-command deployment wizard.
#
#   install (default)  interactive wizard: env checks -> .env -> image -> health -> pairing
#   update             git pull --ff-only, refresh image, restart (volumes are kept)
#   status             container state + health endpoint + resource usage
#   pair               reprint the EasyTier pairing link and QR from the app logs
#   logs               follow the app logs
#   doctor             offline check of .env and `docker compose config`
#   stop | restart     stop / restart the stack
#
# By default install/update pull the prebuilt release image from GHCR (~30s on a
# small VPS); --build or --cn-mirror switches to a local source build.
#
# Flags: --provider <id> --model <id> --api-key <value> --peer-url <url>
#        --port <port> --image <ref> --build --cn-mirror --dir <repo>
#        --dry-run --yes --help
#
# Credentials are accepted via flag or hidden prompt and are never echoed back;
# --dry-run previews the generated .env with every secret value masked.

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SELF_DIR/../.." && pwd)"

# ---------------------------------------------------------------- output

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_CYAN=""
fi

info()  { printf '%s\n' "$*"; }
step()  { printf '%s==>%s %s\n' "$C_CYAN" "$C_RESET" "$*"; }
ok()    { printf '%s ✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn()  { printf '%s !%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()   { printf '%serror:%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Aster one-command deployment

Usage:
  deploy.sh [command] [options]
  scripts/deploy/quick-deploy.sh [command] [options]

Commands:
  install   (default) interactive deployment wizard
  update    git pull --ff-only, refresh image and restart; data volumes are kept
  status    container state, health endpoint and resource usage
  pair      reprint the EasyTier pairing link and QR code
  logs      follow the personal-agent logs
  doctor    offline check of .env and `docker compose config`
  stop      stop the stack
  restart   restart the stack
  help      show this text

Options:
  --provider <id>   model provider: deepseek, openai, anthropic, google,
                    openrouter, moonshotai-cn, moonshotai, zai, minimax,
                    xai, groq, mistral
  --model <id>      model id in the provider catalog (a default is suggested)
  --api-key <value> API key for the selected provider (never echoed)
  --peer-url <url>  public EasyTier relay URL, e.g. tcp://1.2.3.4:11010
  --port <port>     host loopback port for the web UI (default 8787)
  --image <ref>     prebuilt image to deploy
                    (default: ghcr.io/naoyun77/aster:latest)
  --build           build the image locally from source instead of pulling the
                    prebuilt release image (for modified source)
  --cn-mirror       build with the npmmirror.com registry (faster in China;
                    implies a local source build)
  --dir <path>      Aster repository directory (default: auto-detected)
  --dry-run         validate and preview without touching files or Docker;
                    secret values are always masked
  --yes, -y         accept defaults and skip confirmations
  --help, -h        show this text

Remote one-liner:
  curl -fsSL https://raw.githubusercontent.com/NaoYUN77/Aster/main/deploy.sh | bash
EOF
}

# ---------------------------------------------------------------- providers
# Mirrors src/providers.ts exactly: id -> credential env var + a catalog-valid
# default model (verified against @earendil-works/pi-ai 1.7.0 provider data).

PROVIDER_IDS="anthropic openai deepseek google xai mistral groq moonshotai moonshotai-cn minimax zai openrouter"

provider_key_env() {
  case "$1" in
    anthropic)        printf 'ANTHROPIC_API_KEY' ;;
    openai)           printf 'OPENAI_API_KEY' ;;
    deepseek)         printf 'DEEPSEEK_API_KEY' ;;
    google)           printf 'GEMINI_API_KEY' ;;
    xai)              printf 'XAI_API_KEY' ;;
    mistral)          printf 'MISTRAL_API_KEY' ;;
    groq)             printf 'GROQ_API_KEY' ;;
    moonshotai|moonshotai-cn) printf 'MOONSHOT_API_KEY' ;;
    minimax)          printf 'MINIMAX_API_KEY' ;;
    zai)              printf 'ZAI_API_KEY' ;;
    openrouter)       printf 'OPENROUTER_API_KEY' ;;
    *)                return 1 ;;
  esac
}

provider_default_model() {
  case "$1" in
    anthropic)        printf 'claude-haiku-4-5' ;;
    openai)           printf 'gpt-5-mini' ;;
    deepseek)         printf 'deepseek-flash' ;;
    google)           printf 'gemini-2.5-flash' ;;
    xai)              printf 'grok-4.3' ;;
    mistral)          printf 'mistral-large-2512' ;;
    groq)             printf 'openai/gpt-oss-120b' ;;
    moonshotai|moonshotai-cn) printf 'kimi-k2.6' ;;
    minimax)          printf 'MiniMax-M2.7' ;;
    zai)              printf 'glm-4.7' ;;
    openrouter)       printf 'deepseek/deepseek-v4.1-flash' ;;
    *)                return 1 ;;
  esac
}

provider_label() {
  case "$1" in
    anthropic)        printf 'Anthropic (Claude)' ;;
    openai)           printf 'OpenAI' ;;
    deepseek)         printf 'DeepSeek' ;;
    google)           printf 'Google Gemini' ;;
    xai)              printf 'xAI (Grok)' ;;
    mistral)          printf 'Mistral' ;;
    groq)             printf 'Groq' ;;
    moonshotai)       printf 'Moonshot AI (international)' ;;
    moonshotai-cn)    printf 'Moonshot AI (China endpoint)' ;;
    minimax)          printf 'MiniMax' ;;
    zai)              printf 'Z.AI (GLM)' ;;
    openrouter)       printf 'OpenRouter' ;;
    *)                return 1 ;;
  esac
}

is_provider() {
  local id
  for id in $PROVIDER_IDS; do [ "$id" = "$1" ] && return 0; done
  return 1
}

# ---------------------------------------------------------------- args

COMMAND=""
ARG_PROVIDER=""
ARG_MODEL=""
ARG_API_KEY=""
ARG_PEER_URL=""
ARG_PORT=""
ARG_IMAGE=""
ARG_BUILD=0
ARG_CN_MIRROR=0
ARG_DIR=""
ARG_DRY_RUN=0
ARG_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    install|update|status|pair|logs|doctor|stop|restart|help)
      [ -z "$COMMAND" ] || die "only one command may be given (got '$COMMAND' and '$1')"
      COMMAND="$1" ;;
    --provider)  ARG_PROVIDER="${2:?--provider needs a value}"; shift ;;
    --provider=*) ARG_PROVIDER="${1#*=}" ;;
    --model)     ARG_MODEL="${2:?--model needs a value}"; shift ;;
    --model=*)   ARG_MODEL="${1#*=}" ;;
    --api-key)   ARG_API_KEY="${2:?--api-key needs a value}"; shift ;;
    --api-key=*) ARG_API_KEY="${1#*=}" ;;
    --peer-url)  ARG_PEER_URL="${2:?--peer-url needs a value}"; shift ;;
    --peer-url=*) ARG_PEER_URL="${1#*=}" ;;
    --port)      ARG_PORT="${2:?--port needs a value}"; shift ;;
    --port=*)    ARG_PORT="${1#*=}" ;;
    --image)     ARG_IMAGE="${2:?--image needs a value}"; shift ;;
    --image=*)   ARG_IMAGE="${1#*=}" ;;
    --build)     ARG_BUILD=1 ;;
    --cn-mirror) ARG_CN_MIRROR=1 ;;
    --dir)       ARG_DIR="${2:?--dir needs a value}"; shift ;;
    --dir=*)     ARG_DIR="${1#*=}" ;;
    --dry-run)   ARG_DRY_RUN=1 ;;
    --yes|-y)    ARG_YES=1 ;;
    --help|-h)   COMMAND="help" ;;
    *)           die "unknown argument: $1 (see --help)" ;;
  esac
  shift
done

COMMAND="${COMMAND:-install}"
[ "$COMMAND" = "help" ] && { usage; exit 0; }
if [ -n "$ARG_DIR" ]; then
  [ -d "$ARG_DIR" ] || die "--dir is not a directory: $ARG_DIR"
  ROOT="$(cd "$ARG_DIR" && pwd)"
fi
[ -f "$ROOT/docker-compose.yml" ] && [ -f "$ROOT/Dockerfile" ] \
  || die "$ROOT does not look like the Aster repository (missing Dockerfile/docker-compose.yml)"

if [ -n "$ARG_PROVIDER" ] && ! is_provider "$ARG_PROVIDER"; then
  die "unknown --provider '$ARG_PROVIDER' (expected one of: $PROVIDER_IDS)"
fi
if [ -n "$ARG_PORT" ]; then
  { [[ "$ARG_PORT" =~ ^[0-9]+$ ]] && [ "$ARG_PORT" -ge 1 ] && [ "$ARG_PORT" -le 65535 ]; } \
    || die "--port must be an integer in 1..65535"
fi

TTY_OK=0
{ [ -t 0 ] || [ -r /dev/tty ]; } && TTY_OK=1

ask() { # ask <var> <prompt> [default]
  local __var=$1 __prompt=$2 __default=${3:-}
  local __reply
  if [ "$TTY_OK" != "1" ]; then
    __reply="$__default"
  elif [ -t 0 ]; then
    printf '%s' "$__prompt" >&2
    read -r __reply || __reply="$__default"
  else
    printf '%s' "$__prompt" >&2
    read -r __reply < /dev/tty || __reply="$__default"
  fi
  [ -z "$__reply" ] && __reply="$__default"
  printf -v "$__var" '%s' "$__reply"
}

ask_secret() { # ask_secret <var> <prompt> ; empty input stays empty
  local __var=$1 __prompt=$2 __reply=""
  if [ "$TTY_OK" = "1" ]; then
    if [ -t 0 ]; then
      printf '%s' "$__prompt" >&2
      read -rs __reply || true
      printf '\n' >&2
    else
      printf '%s' "$__prompt" >&2
      read -rs __reply < /dev/tty || true
      printf '\n' >&2
    fi
  fi
  printf -v "$__var" '%s' "$__reply"
}

confirm() { # confirm <prompt> -> 0 yes / 1 no ; --yes or no tty => yes
  [ "$ARG_YES" = "1" ] && return 0
  [ "$TTY_OK" != "1" ] && return 0
  local __reply
  ask __reply "$1 [Y/n] " "y"
  case "$__reply" in [Nn]*) return 1 ;; *) return 0 ;; esac
}

# ---------------------------------------------------------------- compose

COMPOSE_FILES=(-f "$ROOT/docker-compose.yml" -f "$ROOT/docker-compose.build.yml")
dc() { docker compose "${COMPOSE_FILES[@]}" "$@"; }
dc_base() { docker compose -f "$ROOT/docker-compose.yml" "$@"; }

# Release image published by .github/workflows/release.yml; pulled by default so a
# 1 GiB VPS never compiles TypeScript/Vite. --build / --cn-mirror switch to source.
DEFAULT_RELEASE_IMAGE="ghcr.io/naoyun77/aster:latest"

# Pull-path target image: --image flag > ASTER_IMAGE env > .env > release default.
resolve_target_image() {
  if [ -n "$ARG_IMAGE" ]; then printf '%s' "$ARG_IMAGE"; return; fi
  if [ -n "${ASTER_IMAGE:-}" ]; then printf '%s' "$ASTER_IMAGE"; return; fi
  if [ -f "$ROOT/.env" ]; then
    local v
    v=$(grep -E '^ASTER_IMAGE=' "$ROOT/.env" | tail -n 1 | cut -d= -f2-)
    [ -n "$v" ] && { printf '%s' "$v"; return; }
  fi
  printf '%s' "$DEFAULT_RELEASE_IMAGE"
}

# Record the pulled image in .env so compose invocations outside this script
# resolve the same image. No-op when .env does not exist yet.
persist_image_env() {
  local file="$ROOT/.env" image="$1" tmp
  [ -f "$file" ] || return 0
  if grep -qE '^ASTER_IMAGE=' "$file"; then
    tmp="$file.tmp.$$"
    sed "s|^ASTER_IMAGE=.*|ASTER_IMAGE=$image|" "$file" > "$tmp" \
      && cat "$tmp" > "$file" && rm -f "$tmp"
  else
    printf 'ASTER_IMAGE=%s\n' "$image" >> "$file"
  fi
}

# ---------------------------------------------------------------- preflight

ensure_docker() {
  if command -v docker >/dev/null 2>&1 && docker version >/dev/null 2>&1 \
      && docker compose version >/dev/null 2>&1; then
    return 0
  fi
  warn "Docker Engine or Compose v2 was not found on this machine."
  if [ -r /etc/os-release ]; then . /etc/os-release; else ID=""; fi
  case "${ID:-}" in
    ubuntu|debian)
      if confirm "Install Docker now via scripts/deploy/install-docker.sh? (needs sudo; Ubuntu only works end-to-end)"; then
        if [ "${ID}" = "ubuntu" ]; then
          sudo bash "$SELF_DIR/install-docker.sh"
        else
          warn "Debian: install docker.io and docker-compose-v2 manually, e.g.:"
          info "    sudo apt-get update && sudo apt-get install -y docker.io docker-compose-v2"
          info "    sudo systemctl enable --now docker"
          exit 1
        fi
      else
        die "Docker is required. See https://docs.docker.com/engine/install/ and re-run."
      fi ;;
    *)
      die "Install Docker Engine 24+ and Compose v2 first (https://docs.docker.com/engine/install/)" ;;
  esac
  docker version >/dev/null 2>&1 || die "Docker daemon is not reachable (permission? try: sudo usermod -aG docker \$USER)"
}

preflight_host() {
  step "Host preflight"
  case "$(uname -s)" in
    Linux|Darwin) ok "OS: $(uname -s) $(uname -m)" ;;
    *) warn "Untested OS: $(uname -s); Linux x86_64 is the supported target" ;;
  esac
  local kib
  kib=$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}')
  if [ -n "${kib:-}" ] && [ "$kib" -ge 10485760 ]; then
    ok "Disk: $((kib / 1024 / 1024)) GiB free"
  else
    warn "Disk: less than 10 GiB free on the volume holding $ROOT — build may fail"
  fi
  if [ "$(uname -s)" = "Linux" ]; then
    local mem_kib
    mem_kib=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || true)
    if [ -n "${mem_kib:-}" ]; then
      if [ "$mem_kib" -ge 3500000 ]; then ok "Memory: $((mem_kib / 1024 / 1024)) GiB";
      else warn "Memory: $((mem_kib / 1024 / 1024)) GiB — 4 GiB+ recommended"; fi
    fi
  fi
  local port="${ARG_PORT:-8787}"
  for p in 11010 "$port"; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
      exec 3>&- 3<&-
      warn "Port $p is already in use on 127.0.0.1 — pick another --port or free it"
    else
      ok "Port $p free"
    fi
  done
}

detect_public_ip() {
  local url ip=""
  for url in https://api.ipify.org https://ifconfig.me/ip https://ipinfo.io/ip; do
    ip=$(curl -fsS --max-time 3 "$url" 2>/dev/null | tr -d '[:space:]' || true)
    [ -n "$ip" ] && break
  done
  printf '%s' "$ip"
}

# ---------------------------------------------------------------- .env

write_env() {
  local file="$ROOT/.env" tmp
  tmp="$file.tmp.$$"
  umask 077
  {
    printf '# Generated by deploy.sh on %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'MODEL_PROVIDER=%s\n' "$ENV_PROVIDER"
    printf 'MODEL_ID=%s\n' "$ENV_MODEL"
    printf '%s=%s\n' "$ENV_KEY_NAME" "$ENV_KEY_VALUE"
    if [ -n "$ENV_DEEPSEEK_WEB" ]; then printf 'DEEPSEEK_WEB_API_KEY=%s\n' "$ENV_DEEPSEEK_WEB"; fi
    if [ -n "$ENV_EXA" ]; then printf 'EXA_API_KEY=%s\n' "$ENV_EXA"; fi
    if [ -n "$ENV_PEER_URL" ]; then printf 'ASTER_NET_PEER_URL=%s\n' "$ENV_PEER_URL"; fi
    if [ -n "$ENV_PORT" ]; then printf 'ASTER_WEB_PORT=%s\n' "$ENV_PORT"; fi
  } > "$tmp"
  mv "$tmp" "$file"
  chmod 600 "$file"
}

preview_env() {
  local mask="***"
  cat <<EOF
MODEL_PROVIDER=$ENV_PROVIDER
MODEL_ID=$ENV_MODEL
$ENV_KEY_NAME=$mask
EOF
  if [ -n "$ENV_DEEPSEEK_WEB" ]; then printf 'DEEPSEEK_WEB_API_KEY=%s\n' "$mask"; fi
  if [ -n "$ENV_EXA" ]; then printf 'EXA_API_KEY=%s\n' "$mask"; fi
  if [ -n "$ENV_PEER_URL" ]; then printf 'ASTER_NET_PEER_URL=%s\n' "$ENV_PEER_URL"; fi
  if [ -n "$ENV_PORT" ]; then printf 'ASTER_WEB_PORT=%s\n' "$ENV_PORT"; fi
  return 0
}

# resolved .env inputs
ENV_PROVIDER="" ENV_MODEL="" ENV_KEY_NAME="" ENV_KEY_VALUE=""
ENV_DEEPSEEK_WEB="" ENV_EXA="" ENV_PEER_URL="" ENV_PORT=""

resolve_env_interactive() {
  step "Model provider"
  # Numbered menu in the documented order; deepseek first as the entry pick.
  local menu=(deepseek openai anthropic google openrouter moonshotai-cn moonshotai zai minimax xai groq mistral)
  local i
  for i in "${!menu[@]}"; do
    local mark=""
    [ "${menu[$i]}" = "deepseek" ] && mark=" (recommended for a first install)"
    printf '  %2d) %-14s %s%s\n' "$((i + 1))" "${menu[$i]}" "$(provider_label "${menu[$i]}")" "$mark"
  done
  local pick
  ask pick "Provider number or id [1]: " "1"
  if [[ "$pick" =~ ^[0-9]+$ ]] && [ "$pick" -ge 1 ] && [ "$pick" -le "${#menu[@]}" ]; then
    ENV_PROVIDER="${menu[$((pick - 1))]}"
  elif is_provider "$pick"; then
    ENV_PROVIDER="$pick"
  else
    die "invalid provider selection: $pick"
  fi

  local suggested
  suggested="${ARG_MODEL:-$(provider_default_model "$ENV_PROVIDER")}"
  ask ENV_MODEL "MODEL_ID [$suggested]: " "$suggested"
  [ -n "$ENV_MODEL" ] || die "MODEL_ID must not be empty"

  ENV_KEY_NAME=$(provider_key_env "$ENV_PROVIDER")
  if [ -n "$ARG_API_KEY" ]; then
    ENV_KEY_VALUE="$ARG_API_KEY"
  elif [ "$TTY_OK" = "1" ]; then
    ask_secret ENV_KEY_VALUE "$ENV_KEY_NAME (input hidden, not logged): "
    [ -n "$ENV_KEY_VALUE" ] || die "an API key is required for $ENV_PROVIDER"
  else
    die "non-interactive run: pass --api-key (it is never echoed)"
  fi

  step "Optional web-search credentials (press Enter to skip each)"
  if [ "$TTY_OK" = "1" ]; then
    ask_secret ENV_DEEPSEEK_WEB "DEEPSEEK_WEB_API_KEY enables web_search + web_fetch [skip]: "
    ask_secret ENV_EXA "EXA_API_KEY enables exa_search [skip]: "
  fi

  step "EasyTier relay address"
  if [ -z "$ENV_PEER_URL" ]; then
    local ip
    ip=$(detect_public_ip)
    if [ -n "$ip" ]; then
      info "Detected public IP: $ip"
      ENV_PEER_URL="tcp://$ip:11010"
    elif [ "$TTY_OK" = "1" ]; then
      ask ENV_PEER_URL "Public IP for the pairing link (Enter to skip): " ""
      if [ -n "$ENV_PEER_URL" ]; then ENV_PEER_URL="tcp://$ENV_PEER_URL:11010"; fi
    fi
  fi
  if [ "$ARG_CN_MIRROR" != "1" ] && [ "$TTY_OK" = "1" ] && [ "$ARG_YES" != "1" ]; then
    local cn
    ask cn "Use China npm mirror for the image build? [y/N] " "n"
    case "$cn" in [Yy]*) ARG_CN_MIRROR=1 ;; esac
  fi
}

resolve_env() {
  ENV_PROVIDER="$ARG_PROVIDER"
  ENV_PEER_URL="$ARG_PEER_URL"
  if [ -n "$ARG_PORT" ] && [ "$ARG_PORT" != "8787" ]; then ENV_PORT="$ARG_PORT"; fi
  if [ -z "$ENV_PROVIDER" ]; then
    if [ "$TTY_OK" = "1" ] && [ "$ARG_YES" != "1" ]; then
      resolve_env_interactive
    else
      ENV_PROVIDER="deepseek"
      ENV_MODEL="${ARG_MODEL:-$(provider_default_model deepseek)}"
      ENV_KEY_NAME=$(provider_key_env deepseek)
      ENV_KEY_VALUE="$ARG_API_KEY"
      [ -n "$ENV_KEY_VALUE" ] || die "pass --provider/--api-key, or run interactively for the wizard"
    fi
    return
  fi
  ENV_MODEL="${ARG_MODEL:-$(provider_default_model "$ENV_PROVIDER")}"
  ENV_KEY_NAME=$(provider_key_env "$ENV_PROVIDER")
  ENV_KEY_VALUE="$ARG_API_KEY"
  if [ -z "$ENV_KEY_VALUE" ] && [ "$TTY_OK" = "1" ] && [ "$ARG_YES" != "1" ]; then
    ask_secret ENV_KEY_VALUE "$ENV_KEY_NAME (input hidden, not logged): "
  fi
  [ -n "$ENV_KEY_VALUE" ] || die "an API key is required for $ENV_PROVIDER (pass --api-key)"
  if [ -z "$ENV_PEER_URL" ]; then
    local ip
    ip=$(detect_public_ip)
    if [ -n "$ip" ]; then ENV_PEER_URL="tcp://$ip:11010"; fi
  fi
  return 0
}

# ---------------------------------------------------------------- run

build_from_source_and_up() {
  step "Building and starting (first build downloads base images — a few minutes)"
  if [ "$ARG_CN_MIRROR" = "1" ]; then
    info "Using npm registry mirror: https://registry.npmmirror.com"
    ASTER_IMAGE=aster:local DOCKER_BUILDKIT=1 dc build --build-arg NPM_REGISTRY=https://registry.npmmirror.com
    ASTER_IMAGE=aster:local DOCKER_BUILDKIT=1 dc up -d
  else
    ASTER_IMAGE=aster:local DOCKER_BUILDKIT=1 dc up -d --build
  fi
}

build_and_up() {
  if [ "$ARG_BUILD" = "1" ] || [ "$ARG_CN_MIRROR" = "1" ]; then
    build_from_source_and_up
    return
  fi
  local target_image
  target_image=$(resolve_target_image)
  step "Pulling prebuilt image: $target_image"
  if docker pull "$target_image"; then
    persist_image_env "$target_image"
    ASTER_IMAGE="$target_image" dc_base up -d
    return
  fi
  warn "Prebuilt image pull failed; falling back to local source build..."
  build_from_source_and_up
}

wait_healthy() {
  local port="${ARG_PORT:-8787}" url="http://127.0.0.1:${ARG_PORT:-8787}/api/v1/health" n
  step "Waiting for $url"
  for n in $(seq 1 60); do
    if curl -fsS --max-time 2 "$url" 2>/dev/null | grep -q '"ok":true'; then
      ok "healthy after ${n}s"
      return 0
    fi
    sleep 1
  done
  warn "health check timed out after 60s — inspect: $0 logs (or docker compose logs personal-agent)"
  return 1
}

print_pairing() {
  local banner
  banner=$(dc_base logs --no-color personal-agent 2>/dev/null \
    | awk '/Aster pairing/{f=1} f{print} /└─/{if(f) exit}' || true)
  if [ -n "$banner" ]; then
    printf '\n%s' "$C_BOLD"
    printf '%s\n' "$banner"
    printf '%s\n' "$C_RESET"
  else
    warn "pairing banner not in logs yet; run: $0 pair"
  fi
  local port="${ARG_PORT:-8787}"
  info "Web UI (this host): http://127.0.0.1:$port"
  info "Android APK: https://github.com/NaoYUN77/Aster/releases/latest"
  warn "Firewall/security group: open TCP+UDP 11010 for the EasyTier mesh — NEVER expose $port publicly."
}

cmd_install() {
  if [ "$ARG_DRY_RUN" = "1" ]; then
    resolve_env
    step "dry-run — .env preview (secrets masked)"
    preview_env
    step "dry-run — commands that would run"
    if [ "$ARG_CN_MIRROR" = "1" ]; then
      printf '  DOCKER_BUILDKIT=1 docker compose -f docker-compose.yml -f docker-compose.build.yml build --build-arg NPM_REGISTRY=https://registry.npmmirror.com\n'
      printf '  DOCKER_BUILDKIT=1 docker compose -f docker-compose.yml -f docker-compose.build.yml up -d\n'
    elif [ "$ARG_BUILD" = "1" ]; then
      printf '  DOCKER_BUILDKIT=1 docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build\n'
    else
      local image
      image=$(resolve_target_image)
      printf '  docker pull %s\n' "$image"
      printf '  ASTER_IMAGE=%s docker compose -f docker-compose.yml up -d\n' "$image"
      printf '  # if the pull fails the installer falls back to a local source build:\n'
      printf '  DOCKER_BUILDKIT=1 docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build\n'
    fi
    printf '  curl -fsS http://127.0.0.1:%s/api/v1/health\n' "${ARG_PORT:-8787}"
    ok "dry-run done; nothing was written and Docker was not called"
    return 0
  fi

  # No explicit provider flags + existing .env => probably a re-run; offer to just redeploy.
  if [ -f "$ROOT/.env" ] && [ -z "$ARG_PROVIDER" ] && [ -z "$ARG_API_KEY" ] && [ -z "$ARG_MODEL" ]; then
    if confirm ".env already exists — keep it and only (re)build+start?"; then
      ensure_docker
      preflight_host
      build_and_up
      wait_healthy || true
      print_pairing
      ok "Done. Manage with: $0 status | logs | pair | update | stop"
      return 0
    fi
  fi
  if [ -f "$ROOT/.env" ]; then
    local bak="$ROOT/.env.bak.$(date +%Y%m%d%H%M%S)"
    cp -p "$ROOT/.env" "$bak"
    chmod 600 "$bak"
    ok "existing .env backed up to $bak"
  fi

  ensure_docker
  preflight_host
  resolve_env
  write_env
  ok ".env written (mode 0600)"
  build_and_up
  wait_healthy || true
  print_pairing
  ok "Done. Manage with: $0 status | logs | pair | update | stop"
}

cmd_update() {
  ensure_docker
  step "Pulling latest code"
  git -C "$ROOT" pull --ff-only
  build_and_up
  wait_healthy || true
  print_pairing
  ok "Updated."
}

cmd_status() {
  ensure_docker
  dc_base ps
  local port="${ARG_PORT:-8787}"
  if curl -fsS --max-time 3 "http://127.0.0.1:$port/api/v1/health" 2>/dev/null; then
    printf '\n'
  else
    warn "health endpoint not answering on 127.0.0.1:$port"
  fi
  local ids
  ids=$(dc_base ps -q 2>/dev/null || true)
  [ -n "$ids" ] && docker stats --no-stream $ids || true
}

cmd_pair() {
  ensure_docker
  local banner
  banner=$(dc_base logs --no-color personal-agent 2>/dev/null \
    | awk '/Aster pairing/{f=1} f{print} /└─/{if(f) exit}' || true)
  if [ -n "$banner" ]; then
    printf '%s\n' "$banner"
    info "Android APK: https://github.com/NaoYUN77/Aster/releases/latest"
  else
    warn "no pairing banner in logs — is the stack up? try: $0 status"
    exit 1
  fi
}

cmd_logs() {
  ensure_docker
  dc_base logs -f --tail=100 personal-agent
}

cmd_doctor() {
  local failures=0
  step "doctor — offline checks"
  if [ -f "$ROOT/.env" ]; then
    ok ".env exists"
    local missing=0
    for key in MODEL_PROVIDER MODEL_ID; do
      grep -qE "^${key}=.+" "$ROOT/.env" || { warn ".env is missing $key"; missing=1; }
    done
    if grep -qE '^MODEL_PROVIDER=' "$ROOT/.env"; then
      local p keyname
      p=$(grep -E '^MODEL_PROVIDER=' "$ROOT/.env" | head -n1 | cut -d= -f2)
      if is_provider "$p"; then
        keyname=$(provider_key_env "$p")
        grep -qE "^${keyname}=.+" "$ROOT/.env" || { warn ".env is missing $keyname"; missing=1; }
      else
        warn ".env MODEL_PROVIDER=$p is not a built-in provider id (custom providers need providers.json)"
      fi
    fi
    [ "$missing" = "0" ] && ok ".env required keys present (values not shown)"
  else
    warn ".env does not exist — run: $0 install"
    failures=$((failures + 1))
  fi
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    if dc_base config -q >/dev/null 2>&1; then
      ok "docker compose config renders"
    else
      warn "docker compose config failed"
      failures=$((failures + 1))
    fi
  else
    warn "docker compose unavailable — skipping render check"
    failures=$((failures + 1))
  fi
  [ "$failures" = "0" ] && ok "doctor: all checks passed" || die "doctor: $failures check(s) failed"
}

cmd_stop()    { ensure_docker; dc_base stop; ok "stopped (volumes untouched)"; }
cmd_restart() { ensure_docker; dc_base restart; ok "restarted"; }

case "$COMMAND" in
  install) cmd_install ;;
  update)  cmd_update ;;
  status)  cmd_status ;;
  pair)    cmd_pair ;;
  logs)    cmd_logs ;;
  doctor)  cmd_doctor ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  *)       die "unknown command: $COMMAND" ;;
esac
