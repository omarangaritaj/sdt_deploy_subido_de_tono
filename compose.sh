#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"

INFISICAL_CONF="${INFISICAL_CONF:-/etc/sdt/infisical.env}"

if [ ! -r "$INFISICAL_CONF" ]; then
  exec docker compose "$@"
fi

set -a
# shellcheck source=/dev/null
. "$INFISICAL_CONF"
set +a

for var in INFISICAL_UNIVERSAL_AUTH_CLIENT_ID INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET INFISICAL_PROJECT_ID INFISICAL_ENV; do
  if [ -z "${!var:-}" ]; then
    echo "compose.sh: falta $var en $INFISICAL_CONF" >&2
    exit 1
  fi
done

if ! command -v infisical >/dev/null 2>&1; then
  echo "compose.sh: $INFISICAL_CONF existe pero el CLI de Infisical no está instalado" >&2
  exit 1
fi

dominio=()
if [ -n "${INFISICAL_API_URL:-}" ]; then
  dominio=(--domain "$INFISICAL_API_URL")
fi

export INFISICAL_DISABLE_TELEMETRY=1 INFISICAL_DISABLE_UPDATE_CHECK=true

INFISICAL_TOKEN=$(infisical login "${dominio[@]}" --method=universal-auth --silent --plain)
export INFISICAL_TOKEN
unset INFISICAL_UNIVERSAL_AUTH_CLIENT_ID INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET

exec infisical secrets-manager run "${dominio[@]}" --projectId="$INFISICAL_PROJECT_ID" --env="$INFISICAL_ENV" \
  --path="${INFISICAL_PATH:-/}" --silent -- docker compose "$@"
