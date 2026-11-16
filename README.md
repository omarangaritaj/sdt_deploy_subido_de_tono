# sdt_deploy

Despliegue de Subido de Tono con un solo `docker-compose.yml`: Traefik, frontend (Nuxt/BFF), backend, sdt_images y dos Redis.

## Topologia

- Solo Traefik publica puertos (80 y 443). Ningun otro servicio publica puertos.
- Red `sdt_edge`: Traefik, frontend y backend. Red `sdt_internal`: frontend, backend, sdt_images y los Redis.
- Traefik enruta el dominio publico (`DOMAIN`) al frontend. Al backend solo llegan `/socket.io` (namespaces `/chat`, `/channels`, `/realtime` y `video`) y `POST /api/v1/subscriptions/webhook` (CCBill). El resto del backend y todo sdt_images son inaccesibles desde fuera.
- Redis `redis-queues` (BullMQ del backend y de sdt_images) y `redis-sessions` (sesiones del BFF) son instancias separadas, ambas con `noeviction`: una cola o una sesion nunca se descarta en silencio; si la memoria se llena, la escritura falla de forma visible. Las claves de sesion llevan TTL, pero `volatile-lru` seguiria pudiendo expulsar sesiones activas bajo presion.
- El backend corre con `BACKEND_REPLICAS` réplicas (2 por defecto). Las réplicas comparten estado a través de `redis-queues`: adaptador Redis de Socket.IO, presencia, throttler, coalescing de salas y locks de crons (detalle en `sdt_backend/docs/realtime.md`). Traefik fija cada cliente de `/socket.io` a una réplica con la cookie `sdt_be_affinity` (necesario para el transporte polling de Socket.IO). El BFF llama a `http://backend:3000`, que Docker reparte entre réplicas: HTTP no necesita afinidad.
- Con más de una réplica, el backend desplegado DEBE incluir `feat/realtime-scale-out` (adaptador Redis, throttler compartido, presencia y crons deduplicados). Sin eso, la revocación de sesiones y la suspensión solo desconectan los sockets de la réplica que procesó el evento y los límites de peticiones se multiplican por réplica: en ese caso usar `BACKEND_REPLICAS=1`.
- MongoDB es externo (Atlas). `MONGODB_URI` (backend) e `IMAGES_MONGO_URI` (sdt_images) deben apuntar a bases distintas, idealmente con credenciales distintas.

## Configuracion

1. Copiar `.env.template` a `.env` y completarlo. El compose falla con un mensaje claro si falta una variable obligatoria.
2. Generar los secretos, cada uno distinto:

```bash
openssl rand -base64 48   # TICKET_ISSUER_SECRET, CALLBACK_SECRET, PREVIEW_SECRET (>= 32 caracteres, los tres distintos)
openssl rand -hex 64      # JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, JWT_2FA_SECRET
openssl rand -hex 32      # TWO_FACTOR_ENCRYPTION_KEY, COOKIE_SECRET, CSRF_SECRET
openssl rand -hex 32      # FORENSIC_MASTER_KEY y FORENSIC_SIGNING_KEY (64 hex cada una, distintas entre si)
```

3. `TICKET_ISSUER_SECRET` y `CALLBACK_SECRET` se comparten solo entre backend y sdt_images; el frontend nunca los recibe.
4. `NUXT_TRUSTED_PROXY_HOPS` y `TRUST_PROXY_HOPS` valen 1 mientras Traefik sea el unico proxy delante. Si se antepone una CDN, subir ambos.
5. `.env` esta ignorado por git. No commitear valores reales.

## Despliegue

```bash
./deploy.sh        # staging
./prod_deploy.sh   # produccion (pide confirmacion)
```

Los scripts asumen que `sdt_backend`, `sdt_frontend` y `sdt_images` son carpetas hermanas de `sdt_deploy`.

## Validacion

```bash
docker compose -f docker-compose.yml config
```
