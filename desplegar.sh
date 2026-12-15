#!/bin/bash
set -euo pipefail

uso() {
  echo "Uso: $0 <backend|frontend|sdt_images> <tag>"
  echo "Ejemplo: $0 backend sha-abc1234"
  exit 1
}

[ $# -eq 2 ] || uso

SERVICE="$1"
TAG="$2"

case "$SERVICE" in
  backend)    TAG_VAR=BACKEND_TAG ;;
  frontend)   TAG_VAR=FRONTEND_TAG ;;
  sdt_images) TAG_VAR=IMAGES_TAG ;;
  *) uso ;;
esac

[[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Tag inválido: $TAG"; exit 1; }

cd "$(dirname "$0")"
[ -f .env ] || { echo "Falta .env en $(pwd)"; exit 1; }

if grep -q "^${TAG_VAR}=" .env; then
  anterior=$(grep "^${TAG_VAR}=" .env | head -1 | cut -d'=' -f2-)
  sed -i "s|^${TAG_VAR}=.*|${TAG_VAR}=${TAG}|" .env
else
  anterior=""
  echo "${TAG_VAR}=${TAG}" >> .env
fi

echo ">> $TAG_VAR: ${anterior:-(vacío)} -> $TAG"
docker compose pull "$SERVICE"
docker compose up -d --no-deps --remove-orphans "$SERVICE"
docker compose ps "$SERVICE"
echo ">> Para revertir: $0 $SERVICE ${anterior:-<tag-anterior>}"
