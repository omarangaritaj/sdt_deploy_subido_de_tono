#!/bin/bash

echo '========================='
echo ' LuxPair - Deploy STAGING'
echo '========================='
echo ''

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# -------- Pull cambios --------
echo '>> Actualizando deploy...'
git fetch && git pull
echo ''

echo '>> Actualizando backend...'
cd ../backend
git fetch && git pull
echo ''

echo '>> Actualizando frontend...'
cd ../frontend
git fetch && git pull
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
echo ' Deploy completado'
echo '========================='
docker ps --filter "network=deploy_luxpair" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
