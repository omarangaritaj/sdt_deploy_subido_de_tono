#!/bin/bash

echo '========================='
echo ' Subido de Tono - Deploy PROD'
echo '========================='
echo ''

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

read -p "¿Desplegar en PRODUCCIÓN? (y/N): " confirm
if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
    echo 'Despliegue cancelado.'
    exit 0
fi
echo ''

echo '>> Actualizando deploy...'
git fetch && git reset --hard origin/main
echo ''

for repo in sdt_backend sdt_frontend sdt_images; do
  echo ">> Actualizando $repo..."
  (cd "$SCRIPT_DIR/../$repo" && git fetch && git reset --hard origin/main)
  echo ''
done

echo '>> Build imagenes (produccion)'
docker compose -f docker-compose.yml build
echo ''

echo '>> Reiniciando servicios...'
docker compose -f docker-compose.yml up -d
echo ''

echo '========================='
echo ' Deploy PROD completado'
echo '========================='
docker ps --filter "label=com.docker.compose.project=sdt" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
