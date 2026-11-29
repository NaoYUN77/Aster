#!/usr/bin/env bash
set -Eeuo pipefail

# Structural validation of every Compose file combination that deployment documentation
# tells operators to run. `docker compose config` parses the files, resolves includes,
# interpolates variables and type-checks the schema; a combination that fails here would
# fail the same way on the production host.
#
# Validation copies the files into a temporary directory because the app services declare
# `env_file: .env`; the copy pairs them with the committed .env.example placeholders, so
# no real credential is ever read and nothing in the working tree is touched. Output is
# limited to fixed labels — variable values must not reach the CI log.

root=$(cd "$(dirname "$0")/../.." && pwd)

failures=0
check() {
  local label=$1 dir=$2
  shift 2
  if (cd "$dir" && docker compose "$@" config -q >/dev/null 2>&1); then
    printf 'compose-validate ok: %s\n' "$label"
  else
    printf 'compose-validate FAILED: %s\n' "$label"
    failures=$((failures + 1))
  fi
}

# Root application stack: base and every documented overlay combination.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" "$tmp_web"' EXIT
cp "$root"/docker-compose.yml "$root"/docker-compose.browser.yml "$root"/docker-compose.mitm.yml "$tmp/"
cp "$root/.env.example" "$tmp/.env"
check "app base" "$tmp" -f docker-compose.yml
check "app + browser" "$tmp" -f docker-compose.yml -f docker-compose.browser.yml
check "app + mitm" "$tmp" -f docker-compose.yml -f docker-compose.mitm.yml
check "app + mitm + browser" "$tmp" -f docker-compose.yml -f docker-compose.mitm.yml -f docker-compose.browser.yml
# docker-compose.build.yml 是叠加在 base 上的本地构建覆盖（文档用法是合并后 build），
# 单独渲染它验证不到运维真正执行的组合。
cp "$root/docker-compose.build.yml" "$tmp/"
check "app + build override" "$tmp" -f docker-compose.yml -f docker-compose.build.yml

# Dev web stack (deploy/web).
tmp_web=$(mktemp -d)
cp "$root/deploy/web/docker-compose.yml" "$tmp_web/"
# deploy/web/.env.example contains instructional lines like `<PROVIDER>_API_KEY=...` that are
# not valid env syntax; keep only well-formed KEY=value lines and comments.
grep -E '^[[:space:]]*(#|$)|^[A-Za-z_][A-Za-z0-9_]*=' "$root/deploy/web/.env.example" > "$tmp_web/.env"
check "deploy/web dev stack" "$tmp_web" -f docker-compose.yml

# OpenBao + MITM stack: required variables are set to dummy shape-valid values.
# 同样在临时目录渲染：compose 会读取运行目录下的 .env，在校验机真实 checkout 里跑会让
# 本地遗留的 .env 影响结果，违背「只用占位符」的约定。
export OPENBAO_IMAGE=openbao:ci-validation
export MITMPROXY_IMAGE=mitmproxy:ci-validation
export ASTER_OPENBAO_SECRETS=/ci-validation
cp "$root/deploy/openbao-mitm/compose.yml" "$tmp_web/"
check "openbao-mitm stack" "$tmp_web" -f compose.yml

if (( failures > 0 )); then
  printf 'compose-validate: %d combination(s) failed\n' "$failures" >&2
  exit 1
fi
printf 'compose-validate-ok\n'
