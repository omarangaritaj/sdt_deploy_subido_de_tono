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
openssl rand -hex 32      # FIELD_BLIND_INDEX_KEY y la clave de FIELD_ENCRYPTION_KEYS (distintas entre si)
```

   El backend cifra el teléfono, el correo y el nombre de los miembros con `FIELD_ENCRYPTION_KEYS` (`v1:<64 hex>`, separadas por comas) y busca el correo por un HMAC con `FIELD_BLIND_INDEX_KEY`. `FIELD_ENCRYPTION_ACTIVE_KEY` es la versión con que cifra (`v1`). Sin estas tres variables el backend no arranca. Perder una clave hace ilegibles para siempre los datos cifrados con ella: guárdalas fuera del servidor. Rotación y migraciones en `sdt_backend/docs/field-encryption.md`.

3. `TICKET_ISSUER_SECRET`, `CALLBACK_SECRET`, `PUBLIC_COPIES_SECRET` y `WATERMARKS_SECRET` se comparten solo entre backend y sdt_images; el frontend nunca los recibe. `PUBLIC_COPIES_SECRET` y `WATERMARKS_SECRET` se generan igual que los otros (`openssl rand -base64 48`) y cada uno tiene que ser distinto de los otros cuatro. `WATERMARKS_SECRET` firma `/v1/watermarks/*` (cabecera `x-watermarks-secret`, minimo 32 caracteres); sin el, ni sdt_images ni el backend en produccion arrancan.
4. `NUXT_TRUSTED_PROXY_HOPS` y `TRUST_PROXY_HOPS` valen 1 mientras Traefik sea el unico proxy delante. Detras de Cloudflare (proxy activado) valen 2, y `TRAEFIK_TRUSTED_IPS` lleva los rangos de Cloudflare separados por coma; ver [Detras de Cloudflare](#detras-de-cloudflare).
5. `.env` esta ignorado por git. No commitear valores reales.
6. Sitio publico de eventos (la landing no esta en este compose y se despliega aparte, ver `sdt_landing/README.md`):

| Variable | Servicio | Valor |
| --- | --- | --- |
| `LANDING_PUBLIC_MONGODB_URI` | backend | URI del usuario de Atlas del backend sobre la base de la landing, restringido a `public_events` y `public_organizers`. Obligatoria en produccion: el backend no arranca sin ella |
| `PUBLIC_SITE_BASE_URL` | backend | Dominio de la landing, p. ej. `https://subidodetono.com`. Con el arma la URL publica de cada evento |
| `PUBLIC_WEB_BASE_URL` | backend y sdt_images | Dominio publico que sirve `R2_PUBLIC_WEB_BUCKET`, p. ej. `https://img.subidodetono.com`. Debe ser el mismo en los dos servicios |
| `R2_PUBLIC_WEB_BUCKET` | sdt_images | Bucket R2 de lectura publica con las copias de portadas y logos. Solo escribe sdt_images |
| `PUBLIC_COPIES_SECRET` | backend y sdt_images | Secreto compartido de `/v1/public-copies` |
| `WATERMARKS_SECRET` | backend y sdt_images | Secreto compartido de `/v1/watermarks` (marca de agua por visitante). Distinto de los otros tres secretos compartidos |
| `NUXT_PUBLIC_LANDING_URL` | frontend | Dominio de la landing; el app solo redirige a URLs publicas de ese origen. En produccion tiene que ser exactamente `https://subidodetono.com` o `https://www.subidodetono.com`: con otro valor, ninguna verificacion de "Invita desde X" encuentra el link en la bio y nadie cobra los puntos |

La puesta en marcha completa (usuarios de Atlas, bucket, interruptor `publicEventsEnabled` y primera reconciliacion) esta en `sdt_backend/docs/public-site.md`, seccion "Puesta en marcha".

Las variables de la landing, `NUXT_PUBLIC_APP_URL` y `NUXT_PUBLIC_ZONA_HORARIA_EVENTOS`, estan documentadas en `sdt_landing/README.md`.

## Detras de Cloudflare

Con el proxy de Cloudflare activado (nube naranja), las peticiones llegan a Traefik desde IP de Cloudflare. Sin configurar nada, Traefik descarta el `X-Forwarded-For` que trae Cloudflare y la app ve a todos los visitantes con un punado de IP de Cloudflare: el limite por IP (`ipCeiling`) se vuelve un cupo compartido y las IP de auditoria y consentimiento quedan mal.

1. `TRAEFIK_TRUSTED_IPS`: rangos de Cloudflare separados por coma. Traefik conserva el `X-Forwarded-For` solo si la conexion viene de esos rangos; el de cualquier otro origen lo reemplaza. Vacia, vale `127.0.0.1/32` (no confia en nadie de afuera). Para generarla:

```bash
echo "TRAEFIK_TRUSTED_IPS=$({ curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6; } | grep . | paste -sd, -)"
```

2. `TRUST_PROXY_HOPS=2` y `NUXT_TRUSTED_PROXY_HOPS=2`. La cadena que llega es `cliente, ip-de-cloudflare` y la IP del cliente queda dos posiciones antes del final. Un `X-Forwarded-For` falsificado por el visitante queda a la izquierda y se ignora. El backend da el mismo resultado cuando la peticion viene del BFF, porque el BFF reenvia solo la IP del cliente.
3. SSL/TLS de Cloudflare en modo **Full** (o Full strict cuando ya exista el certificado). Let's Encrypt valida por HTTP-01; en modo Flexible Cloudflare habla HTTP con el origen, Traefik redirige a HTTPS y queda un bucle.
4. Cloudflare publica cambios a sus rangos rara vez; regenerar la variable si cambian.

Limite conocido: quien llegue directo a la IP del servidor, saltandose Cloudflare, no pasa por esa confianza. El BFF lo ve con la IP de Traefik y comparte cupo con otros que hagan lo mismo; los visitantes legitimos no se ven afectados. Cerrar 80/443 a todo lo que no sea Cloudflare requiere reglas en la cadena `DOCKER-USER` de iptables, porque Docker se salta ufw en los puertos publicados.

## Despliegue

El servidor no compila. `docker-compose.yml` usa las imagenes que publica GitHub Actions en GHCR (`ghcr.io/omarangaritaj/<repo>:<tag>`), y el tag de cada servicio se fija en `.env` con `BACKEND_TAG`, `FRONTEND_TAG` e `IMAGES_TAG`, que son obligatorios.

Un push a la rama `uat` de un repositorio de codigo publica su imagen y pide el despliegue a `sdt_deploy`, que lo ejecuta en el servidor con un runner autoalojado (`.github/workflows/desplegar-servicio.yml`). Preparacion del servidor, configuracion de GitHub, primer despliegue y rollback: `docs/uat.md`.

En el servidor, todo comando de compose va por `./compose.sh` (por ejemplo `./compose.sh ps`): inyecta los secretos desde Infisical cuando existe `/etc/sdt/infisical.env` y, si no, usa el `.env`.

Despliegue manual de un servicio desde el servidor:

```bash
./desplegar.sh backend sha-abc1234
```

## Desarrollo (`docker-compose-dev.yml`)

```bash
docker compose -f docker-compose-dev.yml up
```

> **Aviso tras el merge de eventos publicos (`feat/public-events`):** `sdt_images` en desarrollo no arranca hasta anadir `PUBLIC_COPIES_SECRET`, `R2_PUBLIC_WEB_BUCKET` y `PUBLIC_WEB_BASE_URL` a los `.env` locales. `PUBLIC_COPIES_SECRET` va en `sdt_images/.env` y en `sdt_backend/.env`, con el mismo valor (minimo 32 caracteres, `openssl rand -hex 32`). `R2_PUBLIC_WEB_BUCKET=dev-public-web` y `PUBLIC_WEB_BASE_URL=http://dev-public-web.s3.localhost:4566` van en `sdt_images/.env`; el compose de desarrollo ya los fija, pero hacen falta en el `.env` si `sdt_images` se arranca fuera del compose. `PUBLIC_WEB_BASE_URL` tambien va en `sdt_backend/.env` con el mismo valor.

El stack de desarrollo incluye Floci (S3 local) y `sdt_images` lo usa con `STORAGE_DRIVER=s3` (las variables se fijan en el compose y pisan a `sdt_images/.env`). El job `floci_buckets` crea `dev-published`, `dev-quarantine` y `dev-forensic` de forma idempotente; los objetos persisten en el volumen `floci_data`.

Por que el endpoint es `http://s3.localhost:4566`: `sdt_images` firma las URLs con ese mismo host y las consume el navegador. El cliente S3 usa estilo virtual-hosted, asi que la URL queda como `http://dev-published.s3.localhost:4566/...`. Docker resuelve esos nombres dentro de la red gracias a los alias de red de `floci`, y el navegador resuelve cualquier `*.localhost` a loopback, donde Floci publica el puerto `4566`. Cambiar el endpoint a `http://floci:4566` rompe las imagenes en el navegador.

El bucket `dev-public-web` hace de bucket publico de copias del sitio de eventos (`R2_PUBLIC_WEB_BUCKET`), y `PUBLIC_WEB_BASE_URL` vale `http://dev-public-web.s3.localhost:4566` en `sdt_images` y en el backend: los dos tienen que ver el mismo dominio, porque el backend reconoce las copias por ese prefijo. `PUBLIC_COPIES_SECRET` no se fija en el compose y tiene que ser el mismo en `sdt_backend/.env` y en `sdt_images/.env` (minimo 32 caracteres, distinto de los demas secretos). Lo mismo vale para `WATERMARKS_SECRET` (`openssl rand -hex 32`): va en los dos `.env` con el mismo valor y distinto de los otros tres. El compose apunta `PUBLIC_SITE_BASE_URL` (backend) y `NUXT_PUBLIC_LANDING_URL` (frontend) a `http://localhost:${DEV_PORT_LANDING:-3004}`, el puerto del servicio `landing` comentado. `LANDING_PUBLIC_MONGODB_URI` va en `sdt_backend/.env` y es opcional fuera de produccion: sin ella el backend no proyecta eventos y los retiros no hacen nada.

La consola web de Floci esta en `http://localhost:4500` (seccion Storage para navegar los buckets). Es el servicio explicito `floci_ui`, y Floci lleva `FLOCI_SERVICES_UI_ENABLED=false`: el sidecar que Floci arranca solo exige montar `/var/run/docker.sock` en el contenedor, y eso le daria control sobre el Docker del host. `DEV_PORT_FLOCI_UI` cambia el puerto publicado.

Para borrar las imagenes locales: `docker compose -f docker-compose-dev.yml down` y `docker volume rm sdt-dev_floci_data`. `DEV_PORT_FLOCI` cambia el puerto publicado en el host, pero el endpoint de `sdt_images` y el puerto en las URLs firmadas seguiran siendo `4566`.

## Verificacion local de dos replicas (`scale-out/`)

```bash
./scale-out/run.sh            # levanta infraestructura, dos replicas, verifica y limpia
./scale-out/run.sh --keep     # deja Mongo y Redis en marcha al terminar
./scale-out/run.sh --build    # recompila el backend antes de arrancar
```

Levanta Mongo (`127.0.0.1:27028`, replica set `rs0` de un nodo que `run.sh` inicia de forma idempotente, porque las fotos, el matching y cada escritura del monedero usan transacciones; las URI llevan `directConnection=true`) y Redis (`127.0.0.1:6390`) en el proyecto docker `sdt-so`, dos procesos `node dist/main.js` del backend (puertos 3300 y 3301, mismo entorno generado con secretos aleatorios) y ejecuta `scale-out/verify.mjs`. El verificador registra un autor y un fan, el autor publica un post publico por la replica 1 y escucha `post:<id>` desde `/realtime` en la replica 2; el fan da like y comenta por la replica 1 y se exige `post:counters` con `likesCount` 1 y luego `commentsCount` 1 en la replica 2 en menos de 10 s. Despues comprueba que un `chat:message` enviado en la replica 1 llega al destinatario conectado a `/chat` en la replica 2 y queda marcado como entregado. Sale con codigo distinto de 0 si algo falla; los logs quedan en `scale-out/.run/logs/`.

Requiere Docker, Node 26 (se resuelve con asdf desde el backend), pnpm, openssl y el backend con `feat/realtime-scale-out`. `BACKEND_DIR` apunta a otro checkout del backend; `SO_MONGO_PORT`, `SO_REDIS_PORT`, `SO_BACKEND_PORT_1` y `SO_BACKEND_PORT_2` cambian los puertos. No comparte puertos ni proyecto con `integration/` (`sdt-it`) ni con el stack de desarrollo.

## Validacion

```bash
docker compose -f docker-compose.yml config
```
