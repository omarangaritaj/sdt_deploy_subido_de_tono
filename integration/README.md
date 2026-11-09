# Pruebas de integracion real: sdt_backend + sdt_images

Arnes reutilizable que levanta `sdt_backend` y `sdt_images` REALES, juntos, contra Mongo, Redis y un S3 local (Floci), y ejecuta escenarios HTTP de punta a punta. Sirve para ver lo que los mocks de cada servicio no ven: el contrato entre ambos (tickets, subida, pipeline BullMQ, callbacks firmados, reconciliacion, URLs firmadas, borrado).

## Requisitos

- Docker con Compose v2 y las imagenes `mongo:8.2.6`, `redis:8.10.1-alpine3.23`, `floci/floci:2.0.1` y `amazon/aws-cli:2.36.44` ya descargadas.
- Node 22 (el runner resuelve el binario con `asdf which node` desde `sdt_backend/`, porque un shim de asdf ejecutado fuera del repo puede elegir otra version), `pnpm`, `openssl`, `curl`, `ss`, `awk` y las herramientas `rg`, `fd`, `sd`.
- Puertos libres en el host: 3000 (BE), 3002 (sdt_images), 4566 (Floci), 6380 (Redis), 27018 (Mongo). La infraestructura solo se publica en `127.0.0.1`.
- Dependencias instaladas en `sdt_backend/` y `sdt_images/` (`pnpm install`). El runner compila `sdt_backend` con `pnpm build` (el `dist` esta en `.gitignore`) salvo que uses `--skip-build`.

## Uso

```bash
cd sdt_deploy/integration
./run.sh                      # infra + servicios + escenarios + apagado
./run.sh --skip-build         # reutiliza sdt_backend/dist si existe
./run.sh --no-compat          # ejecuta el backend SIN la precarga compat-mongoose9.cjs
./run.sh --keep-infra         # deja Mongo/Redis/Floci arriba al terminar
RUN_DIR=/ruta/temporal ./run.sh   # cambia donde van secretos, logs y estado (por defecto ./.run)
```

El codigo de salida es 0 solo si todos los escenarios pasan. Cada escenario imprime `PASS` o `FAIL` con la evidencia minima (estados HTTP, ids abreviados, nunca secretos). Logs en `$RUN_DIR/logs/` (`backend.log`, `images.log`, `scenarios.log`) y resultados en `$RUN_DIR/results-<fase>.json`.

Que hace `run.sh`, en orden:

1. Genera secretos aleatorios de prueba en `$RUN_DIR/be.env` e `$RUN_DIR/images.env` (modo 600, ignorados por git). Los nombres estan en `be.env.template` e `images.env.template`. `TICKET_ISSUER_SECRET` y `CALLBACK_SECRET` son identicos en ambos servicios; el resto son distintos.
2. Levanta el proyecto compose `luxpair-it` (Mongo, Redis, Floci) y ejecuta el job `floci_buckets`, que crea los tres buckets de forma idempotente (`head-bucket || mb`).
3. Reinicia las bases `luxpair_it` y `sdt_images_it`, vacia Redis y siembra `service_config` en `sdt_images_it`.
4. Comprueba el aislamiento del backend, arranca `sdt_images` y luego el backend con `env -i` y el `dist` compilado, y verifica que ambos solo tienen conexiones a loopback.
5. Ejecuta tres fases de `scenarios.mjs` (`main`, `lost-upload`, `lost-verify`); entre las dos ultimas reinicia `sdt_images` para simular la perdida del callback.
6. Detiene los procesos y ejecuta `docker compose -p luxpair-it down` SIN `-v`.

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

`sdt_images/src/storage/storage.module.ts` crea el `S3Client` sin `forcePathStyle`. Con `endpoint=http://localhost:4566` el SDK direcciona `bucket.localhost:4566`; en esta maquina `*.localhost` resuelve a loopback y Floci acepta el estilo virtual-hosted, asi que no hizo falta ninguna adaptacion. Es una dependencia del resolver del sistema: en un contenedor con endpoint `http://floci:4566` el host `bucket.floci` no resolveria. Las URLs prefirmadas tienen la misma forma (`http://luxpair-it-published.localhost:4566/...`), por lo que el cliente de prueba tambien necesita resolver `*.localhost`.

Floci guarda datos en el volumen `luxpair_it_floci_data` (`FLOCI_STORAGE_MODE=persistent`, montado en `/app/data`). Los objetos de ejecuciones anteriores se conservan aunque se reinicien las bases de datos.

### Adaptaciones del arnes por defectos del backend

Con las dependencias actuales (`mongoose` 9.12, `@nestjs/mongoose` 11.0.4, pnpm estricto) el backend no completa el flujo sin tres adaptaciones. Son defectos del producto (el informe de la ejecucion los detalla con archivo y linea); el arnes los rodea sin tocar `sdt_backend` para poder seguir probando el resto del contrato:

1. `express` no resoluble. `sdt_backend/src/main.ts` hace `require('express')` sin declararlo como dependencia directa; el backend no arranca (`Cannot find module 'express'`). El runner lo detecta y aporta el paquete del almacen de pnpm mediante `NODE_PATH`, solo para el proceso del backend. Si el producto declara la dependencia, el parche se desactiva solo.
2. `@Prop({ type: Types.ObjectId })` produce rutas `Mixed`. `@nestjs/mongoose` 11.0.4 interpreta `Types.ObjectId` como una clase anidada, de modo que ~100 rutas de los schemas pierden el casteo y `findOne({ owner: userIdComoString })` no encuentra nada (`POST /media/upload-sessions` responde `404 Perfil no encontrado` para todo usuario). `compat-mongoose9.cjs` (precarga con `node -r`) hace que `DefinitionsFactory.inspectTypeDefinition` devuelva `Schema.Types.ObjectId` en ese caso.
3. Mongoose 9 rechaza las actualizaciones con pipeline salvo que se active `updatePipeline`. `PostMediaVisibility.release` usa una y, al ejecutarse en el callback `image.published`, lanza una excepcion no capturada que termina el proceso del backend. La misma precarga activa `mongoose.set('updatePipeline', true)`.

La precarga es un parche de comportamiento del backend y condiciona los resultados: con `./run.sh --no-compat` se ejecuta el producto sin ella y el flujo falla en el primer escenario que consulta por id de usuario. Cuando el producto corrija los puntos 2 y 3, la precarga ya no sera necesaria.

### Escenario de callback perdido

`sdt_images` se reinicia con `CALLBACK_URL` apuntando a un puerto muerto, se suben tres imagenes (valida, corrupta y valida) y el runner verifica que `sdt_images` las resuelve pero el BE no conoce ninguna fila. Antes de restablecer el servicio se borran los callbacks pendientes de la outbox de `sdt_images` para simular su perdida definitiva (si no, los reintentos los entregarian). Despues:

- La tercera imagen converge por read-through en `GET /media/:id`.
- Las dos primeras convergen solo por `UploadIntentsSweeper`: el runner retrasa 31 minutos el `createdAt` de sus intents (el sweeper solo mira intents de mas de 30 min) y el intervalo de barrido esta en 3 s (`IMAGES_INTENT_SWEEP_INTERVAL_MS`).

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
| S10 | Callback con firma invalida y replica firmada idempotente |
| S11 | `GET /v1/images?correlationId=` con valores invalidos, reales y desconocidos |
| S12 | Borrado por galeria y por boveda y su efecto en `POST /media/urls` |
| S13a-c | Callback perdido, read-through y `UploadIntentsSweeper` |

## Que NO cubre

- R2 real (Floci emula S3: el comportamiento de R2 con URLs firmadas, CORS y consistencia no se prueba).
- Rekognition real: `REKOGNITION_ENABLED=false` y moderacion en bypass; no se prueban bloqueos por contenido, revision humana ni CSAM.
- Almacen forense real ni Object Lock (`FORENSIC_OBJECT_LOCK=false`).
- Nitro/BFF y navegador: el script emula al BFF a mano (cookies, CSRF, user-agent), no ejecuta el codigo de `sdt_frontend`.
- Produccion: `NODE_ENV=development`; los textos legales estan en borrador y los chequeos de produccion no se ejercitan.
- Carga, concurrencia y los barridos de `sdt_images` basados en tiempo largo (revision escalada, activos atascados).

## Borrar el volumen persistente de Floci

```bash
docker compose -p luxpair-it -f docker-compose.integration.yml down -v
```

Elimina `luxpair_it_floci_data` y `luxpair_it_mongo`. `run.sh` nunca usa `-v`. Para borrar solo Floci: `docker volume rm luxpair_it_floci_data` con el proyecto detenido.

## Archivos

- `docker-compose.integration.yml`: Mongo, Redis, Floci y el job de buckets.
- `run.sh`: orquestacion, aislamiento y apagado.
- `scenarios.mjs`: escenarios (Node 22, sin dependencias externas).
- `compat-mongoose9.cjs`: precarga que rodea los defectos 2 y 3 del backend (ver arriba).
- `fixtures/`: imagenes validas (JPEG y PNG), un PNG truncado y un archivo de texto.
- `be.env.template`, `images.env.template`: nombres de variables, sin valores.
- `.gitignore`: ignora `.run/` y cualquier `*.env`.
