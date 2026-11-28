# Pruebas de integracion real: sdt_backend + sdt_images (+ sdt_frontend en modo --serve)

Arnes reutilizable que levanta `sdt_backend` y `sdt_images` REALES, juntos, contra Mongo, Redis y un S3 local (Floci), y ejecuta escenarios HTTP de punta a punta. Sirve para ver lo que los mocks de cada servicio no ven: el contrato entre ambos (tickets, subida, pipeline BullMQ, callbacks firmados, reconciliacion, URLs firmadas, borrado).

## Requisitos

- Docker con Compose v2 y las imagenes `mongo:8.2.6`, `redis:8.10.1-alpine3.23`, `floci/floci:2.0.1` y `amazon/aws-cli:2.36.44` ya descargadas.
- Node 26 (el runner resuelve el binario con `asdf which node` desde `sdt_backend/`, porque un shim de asdf ejecutado fuera del repo puede elegir otra version), `pnpm`, `openssl`, `curl`, `ss`, `awk` y las herramientas `rg`, `fd`, `sd`.
- Puertos libres en el host: 3100 (BE), 3101 (Nitro, solo en `--serve`), 3102 (sdt_images), 4666 (Floci), 6380 (Redis), 27018 (Mongo). La infraestructura solo se publica en `127.0.0.1`. Son distintos de los del stack de desarrollo `sdt_dev_*` (3000, 3002, 4001, 4566, 6379, 6381) para poder tener ambos levantados. Se pueden cambiar con `IT_BACKEND_PORT`, `IT_FRONTEND_PORT`, `IT_IMAGES_PORT` e `IT_FLOCI_PORT`.
- Dependencias instaladas en `sdt_backend/` y `sdt_images/` (`pnpm install`), y en `sdt_frontend/` para `--serve`. El runner compila `sdt_backend` con `pnpm build` (el `dist` esta en `.gitignore`) salvo que uses `--skip-build`.

## Uso

```bash
cd sdt_deploy/integration
./run.sh                      # infra + servicios + escenarios + apagado
./run.sh --skip-build         # reutiliza sdt_backend/dist si existe
./run.sh --keep-infra         # deja Mongo/Redis/Floci arriba al terminar
RUN_DIR=/ruta/temporal ./run.sh   # cambia donde van secretos, logs y estado (por defecto ./.run)
BACKEND_DIR=/ruta/a/sdt_backend FRONTEND_DIR=/ruta/a/sdt_frontend ./run.sh --serve   # compila y arranca otro checkout o worktree en lugar de los directorios hermanos
./run.sh --serve              # infra + images + backend + Nitro; compila sdt_frontend; no corre escenarios; queda en primer plano
./run.sh --serve --skip-build-frontend   # reutiliza sdt_frontend/.output si existe
./run.sh --stop               # apaga todo lo levantado por --serve (sin -v); idempotente
```

El codigo de salida es 0 solo si todos los escenarios pasan. Cada escenario imprime `PASS` o `FAIL` con la evidencia minima (estados HTTP, ids abreviados, nunca secretos). Logs en `$RUN_DIR/logs/` (`backend.log`, `images.log`, `scenarios.log`) y resultados en `$RUN_DIR/results-<fase>.json`.

Que hace `run.sh`, en orden:

1. Genera secretos aleatorios de prueba en `$RUN_DIR/be.env` e `$RUN_DIR/images.env` (modo 600, ignorados por git). Los nombres estan en `be.env.template` e `images.env.template`. `TICKET_ISSUER_SECRET`, `CALLBACK_SECRET` y `PUBLIC_COPIES_SECRET` son identicos en ambos servicios; el resto son distintos. `PUBLIC_WEB_BASE_URL` (`http://sdt-it-public-web.localhost:<IT_FLOCI_PORT>`) tambien es la misma en los dos: `sdt_images` la usa para construir la URL de cada copia publica y el backend para reconocer esas URLs al barrer copias. El backend corre con `NODE_ENV=development` y sin `LANDING_PUBLIC_MONGODB_URI`, asi que no proyecta nada al sitio publico. `SUBSCRIPTION_WEBHOOK_SECRET` (firma de `POST /subscriptions/webhook`) toma el valor de `E2E_WEBHOOK_SECRET` si esta definido, para que `sdt_e2e` pueda firmar webhooks de pago; si no, es aleatorio. El backend recibe ademas una configuracion ficticia de CCBill (`CCBILL_MERCHANT_ID`, `CCBILL_SUBACCOUNT`, `CCBILL_FLEX_FORM_ID`, `CCBILL_SALT`) para que el checkout genere una URL; nadie navega a ella fuera de las specs, que la interceptan.
2. Levanta el proyecto compose `sdt-it` (Mongo, Redis, Floci) y ejecuta el job `floci_buckets`, que crea los cuatro buckets (`sdt-it-published`, `sdt-it-quarantine`, `sdt-it-forensic` y `sdt-it-public-web`) de forma idempotente (`head-bucket || mb`).
3. Reinicia las bases `sdt_it` y `sdt_images_it`, vacia Redis y siembra `service_config` en `sdt_images_it`.
4. Comprueba el aislamiento del backend, arranca `sdt_images` y luego el backend con `env -i` y el `dist` compilado, y verifica que ambos solo tienen conexiones a loopback.
5. Ejecuta tres fases de `scenarios.mjs` (`main`, `lost-upload`, `lost-verify`); entre las dos ultimas reinicia `sdt_images` para simular la perdida del callback.
6. Detiene los procesos y ejecuta `docker compose -p sdt-it down` SIN `-v`.

## Modo `--serve` (entorno para `sdt_e2e`)

Deja el stack completo levantado para pruebas end-to-end de navegador (`../../sdt_e2e`) y espera una senal (TERM, INT o `./run.sh --stop`). No ejecuta escenarios. Al terminar la secuencia escribe `$RUN_DIR/serve.ready` y el pid del proceso en `$RUN_DIR/pids/serve.pid`.

1. Genera ademas `$RUN_DIR/nitro.env` con solo lo que el BFF necesita: `NUXT_BACKEND_URL=http://localhost:3100/api/v1`, `NUXT_IMAGES_URL=http://localhost:3102`, `NUXT_REDIS_URL=redis://127.0.0.1:6380/2` (base distinta de las del BE `/0` y sdt_images `/1`), `NUXT_SESSION_TTL_SECONDS=604800`, `NUXT_TRUSTED_PROXY_HOPS=1`, `PORT=3101` y `HOST=127.0.0.1`. Sin `NODE_ENV`: el BFF lo lee como `development` y no marca `Secure` la cookie `sid`, que de otro modo no viajaria por `http://localhost`.
2. Compila `sdt_frontend` con `pnpm exec nuxt build --dotenv <archivo vacio>` bajo `env -i`. `sdt_frontend/.env` existe y define `NUXT_PUBLIC_*`: el build lo habria incorporado a `.output`. Tras compilar, `assert_frontend_build_clean` busca los valores de ese `.env` dentro de `.output` y aborta si aparece alguno (ignora `NODE_ENV`, URLs a localhost y valores de menos de 12 caracteres). El log del build va a `$RUN_DIR/logs/frontend-build.log`.
3. Arranca `node .output/server/index.mjs` con `env -i`, cwd `$RUN_DIR/cwd-nitro` y el log en `$RUN_DIR/logs/nitro.log`, y espera a `http://localhost:3101/login`.
4. El BE arranca con `TRUST_PROXY_HOPS=1` (en el modo de escenarios sigue en `0`) y `FRONTEND_URL=http://localhost:3101`, que es el origen del navegador. Con `NUXT_TRUSTED_PROXY_HOPS=1` y `TRUST_PROXY_HOPS=1` el BFF reenvia el ultimo valor de `X-Forwarded-For` y el BE lo usa para el throttling: cada cliente de prueba con su propia IP tiene su propio cubo. Con `0` todo el trafico del BFF comparte `127.0.0.1` y el throttle global (3/s) bloquea cualquier prueba en paralelo.
5. Comprueba que backend e images solo conectan a loopback. Nitro tiene una unica excepcion: `api.iconify.design:443`, porque `@nuxt/icon` resuelve en servidor los iconos `i-heroicons-*` contra la API publica de Iconify (no hay `@iconify-json/*` local). Cualquier otra conexion no local aborta el arranque.
6. `--stop` envia TERM al proceso `--serve` y espera, y despues detiene nitro, images, backend y ejecuta `docker compose -p sdt-it down` sin `-v`. Si el `--serve` murio sin limpiar, `--stop` termina el trabajo igualmente.

## Decisiones de diseno y por que

### Aislamiento del `.env` real del backend

El backend carga `.env` con `ConfigModule.forRoot({ envFilePath: '.env' })` (`sdt_backend/src/app.module.ts`), relativo al directorio de trabajo, y ese archivo contiene credenciales reales. Para que ninguna variable pueda venir de ahi:

- El proceso se ejecuta con `env -i` (entorno vacio mas las variables de `be.env`) y con directorio de trabajo `$RUN_DIR/cwd-backend`, que esta vacio y se comprueba que no contiene `.env*`.
- Se arranca el `dist` con `node`, no `pnpm start:dev`, para no depender del directorio del paquete.
- Antes de arrancar se evalua `database.config.js` con el mismo entorno y se exige que la URI sea `127.0.0.1|localhost:27018`; el runner aborta si no lo es.
- Tras arrancar se inspecciona `ss` y se aborta si el proceso tiene conexiones a una direccion que no sea loopback.

`sdt_images` no lee ningun `.env` (solo `process.env`).

### Moderacion en modo desarrollo

El adaptador de bypass (`DevBypass*`) se activa cuando el documento `service_config` con `_id: "runtime"` en la base de `sdt_images` tiene `moderationEnabled: false` y `NODE_ENV` no es `production` (`sdt_images/src/config/production-lock.ts`, `moderation/engine-provider.ts`). No depende de una variable de entorno: es configuracion en Mongo, y en produccion el arranque falla. El runner siembra ese documento, junto con una ventana de firma de 15 s y una expiracion de 30 s (el BE recibe `IMAGES_URL_WINDOW_SECONDS=15`) para poder probar caducidad y rotacion de URLs sin esperar horas.

### Redis

Una sola instancia con `noeviction`. Backend y `sdt_images` usan bases logicas distintas (`/0` y `/1`), asi sus claves de BullMQ no pueden colisionar. En el estado actual el BE solo registra la conexion de BullMQ, no colas.

### S3 con Floci

`sdt_images/src/storage/storage.module.ts` crea el `S3Client` sin `forcePathStyle`. Con `endpoint=http://localhost:4666` el SDK direcciona `bucket.localhost:4666`; en esta maquina `*.localhost` resuelve a loopback y Floci acepta el estilo virtual-hosted, asi que no hizo falta ninguna adaptacion. Es una dependencia del resolver del sistema: en un contenedor con endpoint `http://floci:4566` el host `bucket.floci` no resolveria. Las URLs prefirmadas tienen la misma forma (`http://sdt-it-published.localhost:4666/...`), por lo que el cliente de prueba tambien necesita resolver `*.localhost`.

Floci guarda datos en el volumen `sdt_it_floci_data` (`FLOCI_STORAGE_MODE=persistent`, montado en `/app/data`). Los objetos de ejecuciones anteriores se conservan aunque se reinicien las bases de datos.

### Defectos que esta prueba detecto

La primera ejecucion de este arnes encontro defectos del backend bajo `mongoose` 9.12 y `@nestjs/mongoose` 11.0.4 que ninguno de los tests con mocks veia, y que ya estan corregidos en `sdt_backend`:

1. `@Prop({ type: Types.ObjectId })` dejaba ~100 rutas de los schemas como `Mixed`, sin casteo: `POST /media/upload-sessions` respondia `404 Perfil no encontrado` para todo usuario. Ahora se declara `Schema.Types.ObjectId` y `src/common/schemas/schema-types.spec.ts` falla si una ruta con `ref` o con nombre de id vuelve a quedar `Mixed`.
2. Mongoose 9 rechaza un `update` con pipeline sin `updatePipeline`: al recibir el callback `image.published` el listener lanzaba y terminaba el proceso. Ahora se pasa la opcion y los listeners de visibilidad capturan el error.
3. `main.ts` hacia `require('express')` sin declararlo y con pnpm estricto no arrancaba. Ahora usa `rawBody` de Nest.

El arnes ejecuta el producto tal cual, sin precargas ni parches: si un escenario falla, el fallo es del producto o del contrato.

### Escenario de callback perdido

`sdt_images` se reinicia con `CALLBACK_URL` apuntando a un puerto muerto, se suben tres imagenes (valida, corrupta y valida) y el runner verifica que `sdt_images` las resuelve pero el BE no conoce ninguna fila. Antes de restablecer el servicio se borran los callbacks pendientes de la outbox de `sdt_images` para simular su perdida definitiva (si no, los reintentos los entregarian). Despues:

- La tercera imagen converge por read-through en `GET /media/:id`.
- Las dos primeras convergen solo por `UploadIntentsSweeper`: el runner retrasa 31 minutos el `createdAt` de sus intents (el sweeper solo mira intents de mas de 30 min) y el intervalo de barrido esta en 3 s (`imagesIntentSweepIntervalMs`, que `run.sh` siembra en `platform_settings` de `sdt_it`).

## Que cubre

| Escenario | Cubre |
| --- | --- |
| S01 | Registro, login, autodeclaracion de edad, documentos legales, cookies |
| S02 | Cuerpo y errores de `POST /media/upload-sessions` y `/media/upload-tickets` |
| S03 | Subida multipart a `sdt_images` con ticket y checksum, como lo haria Nitro |
| S04 | Pipeline BullMQ real hasta `published`, callback firmado, `transitionedAt` == `occurredAt` == `lastEventAt` |
| S05 | `POST /media/urls`, descarga real de la variante mas ancha, ventana de firma, estabilidad y caducidad |
| S06 | Visibilidad: `vault` solo del dueno, `posts` y `avatars` para otros usuarios |
| S07 | Checksum incorrecto, ticket consumido, cabecera ausente |
| S08 | Reutilizacion de ticket |
| S09 | PNG truncado (`CORRUPT_IMAGE`, `rejection`, sin strike) y archivo de texto (415) |
| S10 | Callback con firma incorrecta y replica firmada idempotente |
| S11 | `GET /v1/images?correlationId=` con valores incorrectos, reales y desconocidos |
| S12 | Borrado por galeria y por boveda y su efecto en `POST /media/urls` |
| S13a-c | Callback perdido, read-through y `UploadIntentsSweeper` |

## Que NO cubre

- R2 real (Floci emula S3: el comportamiento de R2 con URLs firmadas, CORS y consistencia no se prueba).
- Rekognition real: `REKOGNITION_ENABLED=false` y moderacion en bypass; no se prueban bloqueos por contenido, revision humana ni CSAM.
- Almacen forense real ni Object Lock (`FORENSIC_OBJECT_LOCK=false`).
- Nitro/BFF y navegador: los escenarios emulan al BFF a mano (cookies, CSRF, user-agent). El codigo real de `sdt_frontend` se ejecuta solo en modo `--serve`, y lo ejercita `sdt_e2e`.
- Produccion: `NODE_ENV=development`; los textos legales estan en borrador y los chequeos de produccion no se ejercitan.
- Carga, concurrencia y los barridos de `sdt_images` basados en tiempo largo (revision escalada, activos atascados).

## Borrar el volumen persistente de Floci

```bash
docker compose -p sdt-it -f docker-compose.integration.yml down -v
```

Elimina `sdt_it_floci_data` y `sdt_it_mongo`. `run.sh` nunca usa `-v`. Para borrar solo Floci: `docker volume rm sdt_it_floci_data` con el proyecto detenido.

## Archivos

- `docker-compose.integration.yml`: Mongo, Redis, Floci y el job de buckets.
- `run.sh`: orquestacion, aislamiento y apagado (`--serve`, `--stop`, `--skip-build`, `--skip-build-frontend`, `--keep-infra`).
- `scenarios.mjs`: escenarios (Node 26, sin dependencias externas).
- `fixtures/`: imagenes validas (JPEG y PNG), un PNG truncado y un archivo de texto.
- `be.env.template`, `images.env.template`: nombres de variables, sin valores.
- `.gitignore`: ignora `.run/` y cualquier `*.env`.
