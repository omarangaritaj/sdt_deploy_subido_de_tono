#!/bin/bash

echo '========================='
echo ' Subido de Tono - Deploy STAGING'
echo '========================='
echo ''

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

echo '>> Actualizando deploy...'
git fetch && git pull
echo ''

for repo in sdt_backend sdt_frontend sdt_images; do
  echo ">> Actualizando $repo..."
  (cd "$SCRIPT_DIR/../$repo" && git fetch && git pull)
  echo ''
done

echo '>> Build imagenes (produccion)'
docker compose -f docker-compose.yml build
echo ''

echo '>> Reiniciando servicios...'
docker compose -f docker-compose.yml up -d
echo ''

echo '========================='
echo ' Deploy completado'
echo '========================='
docker ps --filter "label=com.docker.compose.project=sdt" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
