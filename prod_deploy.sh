#!/bin/bash

echo '========================='
echo ' LuxPair - Deploy PROD'
echo '========================='
echo ''

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# -------- Confirmación --------
read -p "¿Desplegar en PRODUCCIÓN? (y/N): " confirm
if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
    echo 'Despliegue cancelado.'
    exit 0
fi
echo ''

# -------- Pull cambios (main/master) --------
echo '>> Actualizando deploy...'
git fetch && git reset --hard origin/main
echo ''

echo '>> Actualizando backend...'
cd ../backend
git fetch && git reset --hard origin/main
echo ''

echo '>> Actualizando frontend...'
cd ../frontend
git fetch && git reset --hard origin/main
echo ''

# -------- Build imágenes --------
cd "$SCRIPT_DIR"

echo '>> Build Backend (producción)'
cd ../backend
docker build -f Dockerfile_prod . -t luxpair/backend:latest
echo ''

echo '>> Build Frontend (producción)'
cd "$SCRIPT_DIR"
cd ../frontend
docker build -f Dockerfile_prod \
  --build-arg NUXT_PUBLIC_API_BASE=$(grep "^NUXT_PUBLIC_API_BASE=" "$SCRIPT_DIR/.env" | cut -d'=' -f2-) \
  --build-arg NUXT_PUBLIC_WS_URL=$(grep "^NUXT_PUBLIC_WS_URL=" "$SCRIPT_DIR/.env" | cut -d'=' -f2-) \
  . -t luxpair/frontend:latest
echo ''

# -------- Levantar servicios --------
cd "$SCRIPT_DIR"

echo '>> Reiniciando servicios...'
docker compose -f docker-compose.yml up -d
echo ''

echo '========================='
echo ' Deploy PROD completado'
echo '========================='
docker ps --filter "network=deploy_luxpair" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
