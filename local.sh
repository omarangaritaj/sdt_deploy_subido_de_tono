#!/bin/bash

echo '========================='
echo ' LuxPair - Build DEV'
echo '========================='
echo ''

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# -------- Backend --------
echo '>> Backend (NestJS)'
cd ../backend
docker build -f Dockerfile . -t luxpair/backend:dev
echo ''

# -------- Frontend --------
echo '>> Frontend (Nuxt)'
cd ../frontend
docker build -f Dockerfile . -t luxpair/frontend:dev
echo ''

# -------- Levantar servicios --------
cd "$SCRIPT_DIR"

echo '>> Iniciando servicios...'
docker compose -f docker-compose-dev.yml up -d
echo ''

echo '========================='
echo ' Servicios activos'
echo '========================='
docker ps --filter "network=deploy_luxpair" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"
echo ''
echo 'Backend:  http://localhost:3000'
echo 'Frontend: http://localhost:3001'
echo 'MongoDB:  localhost:27017'
echo 'Redis:    localhost:6379'
