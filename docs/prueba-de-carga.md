# Prueba de carga de UAT

Borrador. La sección «Runbook» recoge los pasos que se derivaron del código y de los compose existentes; el orden operativo final lo confirma quien ejecuta la prueba.

## Qué mide

El comportamiento del stack de UAT (Traefik, frontend Nuxt como BFF, dos réplicas del backend, `sdt_images` y los dos Redis) bajo tráfico de navegación y de tiempo real, con 2 vCPU y 4 GB. Responde a tres preguntas:

- Cuántos recorridos por segundo aguanta antes de que el p95 de una ruta o la tasa de error pasen su umbral.
- Qué componente se satura primero (CPU del servidor, memoria, Mongo, Redis, el BFF o el backend).
- Cuántas conexiones de Socket.IO sostiene el backend con presencia y mensajes de chat ocasionales.

No mide la red de Cloudflare ni su caché: el tráfico va directo al origen (`options.hosts` resuelve `uat.subidodetono.com` a la IP pública del servidor, `CARGA_ORIGEN_IP`, y conserva SNI y `Host`). Tampoco descarga los recursos estáticos de Nuxt (`/_nuxt/*`) ni las imágenes de R2: pide el HTML con SSR y las URLs firmadas, nada más.

## Por qué Mongo local y desechable

UAT usa MongoDB Atlas. Una prueba de carga contra Atlas mediría el plan de Atlas y la latencia de red entre el servidor y el clúster, y llenaría de datos sintéticos una base compartida. Con un `mongo:8.0` local en `sdt_internal`:

- La latencia hacia la base es la de una red Docker, estable y repetible. `carga/latencia-mongo.sh` permite añadir latencia artificial con `tc netem` para simular la distancia a Atlas.
- La base se puede tirar y volver a sembrar sin tocar datos reales ni cuotas de Atlas.
- Los límites de peticiones se pueden subir (`throttleLimits.ipCeiling`) sin cambiarlos en la base de UAT.

El precio: Mongo compite por los 4 GB y los 2 vCPU con el resto del stack (`mem_limit: 1280m`, caché de WiredTiger de 0,75 GB). Los números de CPU y memoria del servidor son más pesimistas que con Atlas, y los de latencia de base más optimistas salvo que se use `latencia-mongo.sh`.

## Archivos

| Archivo | Para qué sirve |
| --- | --- |
| `carga/docker-compose.mongo.yml` | Levanta `mongo-carga` (replica set `rs0` de un nodo) en la red `sdt_internal` |
| `carga/docker-compose.uat-con-mongo-local.yml` | Override que apunta backend y `sdt_images` a `mongo-carga` y vacía las claves de correo y WhatsApp |
| `carga/latencia-mongo.sh` | Añade, quita o muestra latencia de red hacia `mongo-carga` |
| `carga/preparar-sesiones.cjs` | Crea sesiones del BFF para usuarios sintéticos y emite el dataset JSON para k6 |
| `carga/k6/comun.js` | Configuración común: destino, sesión por VU, peticiones etiquetadas, umbrales y perfiles |
| `carga/k6/navegacion.js` | Recorridos ponderados de navegación |
| `carga/k6/sockets.js` | Conexiones Socket.IO sostenidas; los mensajes rechazados llevan la etiqueta `codigo` |
| `carga/muestrear.sh` | Guarda en CSV, cada pocos segundos, la CPU y la memoria de cada contenedor, el load average y la RAM disponible |

## Cómo funciona la autenticación de la prueba

El navegador solo habla con el BFF, y el BFF identifica al usuario con la cookie opaca `sid`. La sesión vive en `redis-sessions` (`sess:<sid>`, con `userId`, `accessToken`, `refreshToken`, `csrfToken`, `createdAt` y `lastSeenAt`, más el índice `user-sessions:<userId>`). Por eso la prueba no pasa nunca por `/auth/login` (5 por minuto por IP): `preparar-sesiones.cjs` firma un access JWT por usuario con `JWT_ACCESS_SECRET` y escribe la sesión con el mismo script Lua que `session-store.ts`. k6 solo manda la cookie `sid`.

El `refreshToken` de esas sesiones es un valor aleatorio sin respaldo en la base: si el access JWT caduca durante la prueba, el BFF intenta renovar, falla y destruye la sesión. Por eso el JWT dura 3 horas por defecto y la sesión como máximo 4. `csrfToken` empieza vacío; k6 hace una lectura al arrancar cada VU (`/api/notifications/unread-count`), igual que el BFF tras un login, y el backend entrega el token CSRF anónimo en esa respuesta.

`preparar-sesiones.cjs` necesita a la vez `JWT_ACCESS_SECRET`, acceso a Mongo y acceso a `redis-sessions`. El contenedor del backend cumple las tres: tiene el secreto, está en las redes `edge` e `internal` (donde vive `redis-sessions`) y trae `mongoose`, `ioredis` y `@nestjs/jwt` como dependencias de producción. El frontend no tiene el secreto. Por eso basta un solo paso, ejecutado con `docker exec` dentro de una réplica del backend.

## Preparar el dataset

Desde `/opt/sdt/sdt_deploy` en el servidor de UAT, con el stack ya apuntando a `mongo-carga` y la base sembrada:

```bash
mkdir -p carga/datos
docker exec -i -w /home/node/app \
  -e CARGA_USUARIOS=1000 -e CARGA_JWT_HORAS=3 \
  "$(./compose.sh ps -q backend | head -n 1)" \
  node - < carga/preparar-sesiones.cjs > carga/datos/dataset.json
```

- La salida estándar es solo el JSON; los avisos y conteos van a stderr.
- El `-w /home/node/app` es necesario: `node -` resuelve `require` desde el directorio de trabajo.
- El script se niega a firmar si la base no parece la de carga (`carga` ni en la URI ni en el nombre). `CARGA_PERMITIR_BASE_NO_CARGA=si` lo salta; no lo uses contra UAT real.
- El dataset contiene los `sid` (equivalen a sesiones iniciadas). Está en `.gitignore` y caduca con las sesiones.

Para quitar las sesiones al terminar (o antes de regenerarlas):

```bash
docker exec -i -w /home/node/app -e CARGA_MODO=limpiar \
  "$(./compose.sh ps -q backend | head -n 1)" \
  node - < carga/preparar-sesiones.cjs
```

Borra cada sesión registrada en el set `carga:sids`, su entrada en `user-sessions:<userId>` y el propio set. Solo toca esas claves: las sesiones reales de UAT no se tocan.

### Variables de `preparar-sesiones.cjs`

| Variable | Default | Qué hace |
| --- | --- | --- |
| `CARGA_MODO` | `crear` | `crear` o `limpiar` |
| `CARGA_MONGODB_URI` | `mongodb://mongo-carga:27017/sdt_carga?replicaSet=rs0` | Base de la que se eligen usuarios y objetivos |
| `CARGA_REDIS_SESIONES_URL` | `redis://redis-sessions:6379` | Redis de sesiones del BFF |
| `CARGA_USUARIOS` | `1000` | Usuarios a preparar |
| `CARGA_JWT_HORAS` | `3` | Vida del access JWT |
| `CARGA_TTL_SESION_SEGUNDOS` | JWT más 15 min, máximo 4 h | TTL de `sess:<sid>`; se rechaza por encima de 4 h |
| `CARGA_SEMILLA` | `1` | Semilla del muestreo, para repetir el mismo dataset |
| `CARGA_PERMITIR_BASE_NO_CARGA` | vacío | `si` salta la protección de nombre de base |

Se admiten titulares activos, con edad verificada, rol único `user`, registro aprobado, documentos legales vigentes (se usa `missingDocuments` del propio backend) y perfil completo y visible. Se prefieren los que tienen conversaciones. Por usuario salen: ids de sus conversaciones, notificaciones y canales; y perfiles, fotos públicas y posts públicos de otras cuentas (sin bloqueos en ningún sentido), más claves de media publicadas de otras cuentas para `mediaUrls`.

## Ejecutar k6

k6 debería correr en otra máquina, no en el servidor de UAT: con 2 vCPU, el generador de carga compite con lo que se mide. Copia `carga/k6/` y `carga/datos/dataset.json` a esa máquina. Las variables se pasan con `-e` después de `run` (así funcionan también con `inspect`). Antes, exporta en tu shell `UAT_IP` con la IP pública del servidor de UAT (la del panel del proveedor o tu `~/.ssh/config`); el repo no la guarda.

```bash
docker run --rm -i \
  -v "$PWD/carga/k6:/scripts:ro" -v "$PWD/carga/datos:/datos:ro" -v "$PWD/carga/resultados:/resultados" \
  grafana/k6:2.4.0 run \
  -e CARGA_ORIGEN_IP="$UAT_IP" -e CARGA_PERFIL=humo \
  --summary-export=/resultados/humo.json \
  /scripts/navegacion.js
```

| Perfil | Qué hace | Comando (cambios sobre el anterior) |
| --- | --- | --- |
| `humo` | 1 o 2 VUs durante 1 minuto. Comprueba que las sesiones, las rutas y el dataset funcionan | `-e CARGA_PERFIL=humo` (`-e CARGA_VUS=2` para dos) |
| `carga` | Modelo abierto `ramping-arrival-rate`: sube hasta `CARGA_TASA` recorridos por segundo y se mantiene `CARGA_DURACION` | `-e CARGA_PERFIL=carga -e CARGA_TASA=5 -e CARGA_DURACION=10m` |
| `estres` | Escalones crecientes de tasa. Aborta cuando `http_req_failed` supera 5 % (`abortOnFail`, evaluado tras 30 s) | `-e CARGA_PERFIL=estres -e CARGA_ESTRES_INICIO=2 -e CARGA_ESTRES_PASO=2 -e CARGA_ESTRES_ESCALONES=10` |

Sockets (escenario separado; corre solo o junto a la navegación en otra terminal):

```bash
docker run --rm -i \
  -v "$PWD/carga/k6:/scripts:ro" -v "$PWD/carga/datos:/datos:ro" \
  grafana/k6:2.4.0 run \
  -e CARGA_ORIGEN_IP="$UAT_IP" -e CARGA_CONEXIONES=200 -e CARGA_RAMPA=2m -e CARGA_DURACION=10m \
  /scripts/sockets.js
```

Si se ejecutan a la vez, usa `-e CARGA_USUARIO_DESDE=500` en uno de los dos para que no compartan usuarios y sus límites por usuario.

Cada recorrido es un VU, y cada VU conserva siempre el mismo usuario. Un recorrido dura de 30 a 60 s por las pausas humanas (3 a 10 s), así que la concurrencia ronda `CARGA_TASA` por 45. Con `CARGA_TASA=5` esperan unos 225 VUs. `CARGA_VUS_MAX` se recorta al total de usuarios del dataset: más VUs que usuarios harían que dos VUs compartan sesión y consuman juntos su límite por usuario. Si k6 reporta `dropped_iterations`, no hay VUs libres: aumenta `CARGA_VUS_MAX` y los usuarios del dataset, o baja la tasa.

### Variables de k6

| Variable | Default | Aplica a | Qué hace |
| --- | --- | --- | --- |
| `CARGA_URL` | `https://uat.subidodetono.com` | ambos | Destino. Cualquier host distinto de UAT o local exige `CARGA_CONFIRMO_DESTINO=si` |
| `CARGA_ORIGEN_IP` | — | ambos | IP pública del servidor de UAT, a la que se resuelve el dominio. Obligatoria contra UAT: sin ella k6 no arranca. Vacía (`CARGA_ORIGEN_IP=`) desactiva el mapeo y el tráfico pasa por Cloudflare. No va en el repo porque es público y esa IP entra sin pasar por Cloudflare |
| `CARGA_DATASET` | `/datos/dataset.json` | ambos | Ruta del dataset dentro del contenedor |
| `CARGA_PERFIL` | `humo` | navegación | `humo`, `carga` o `estres` |
| `CARGA_TASA` | `2` | carga | Recorridos por segundo objetivo |
| `CARGA_RAMPA` | `2m` (sockets: `1m`) | carga, sockets | Duración de la subida |
| `CARGA_DURACION` | `10m` | carga, sockets | Tiempo a plena carga |
| `CARGA_VUS_INICIALES` | `50` | carga, estres | VUs preasignados |
| `CARGA_VUS_MAX` | `1000` | carga, estres | Tope de VUs, recortado al total de usuarios |
| `CARGA_ESTRES_INICIO`, `CARGA_ESTRES_PASO`, `CARGA_ESTRES_ESCALONES`, `CARGA_ESTRES_ESCALON_DURACION` | `2`, `2`, `10`, `2m` | estres | Forma de los escalones |
| `CARGA_PAUSA_FACTOR` | `1` | ambos | Multiplica todas las pausas; `0.1` acelera pruebas locales |
| `CARGA_FACTOR_UMBRAL` | `1` | navegación | Multiplica los umbrales de p95 por ruta |
| `CARGA_USUARIO_DESDE` | `0` | ambos | Desplazamiento en el dataset al asignar usuarios a VUs |
| `CARGA_CONEXIONES` | `100` | sockets | Conexiones simultáneas |
| `CARGA_VIDA_CONEXION_S` | `600` | sockets | Segundos que se sostiene cada conexión antes de cerrarla y reabrir |
| `CARGA_MENSAJE_CADA_MIN_S`, `CARGA_MENSAJE_CADA_MAX_S` | `45`, `150` | sockets | Intervalo entre mensajes de chat por conexión (muy por debajo de 30 por minuto) |
| `CARGA_ENVIAR_MENSAJES` | `si` | sockets | `no` desactiva los mensajes de chat |
| `CARGA_SALA_FEED` | `si` | sockets | `no` evita unirse a la sala `feed` de `/realtime` |

### Recorridos y umbrales

Pesos de `navegacion.js`: abrir el feed 35, Discover «Cerca» 15, perfil y galería 15, chats 12, notificaciones 8, canales 7, eventos 5, likes 3. Abrir una pantalla pide el HTML con SSR y, en paralelo, `check-status`, `platform/settings` y el contador de no leídas, más las lecturas propias de la pantalla y `mediaUrls` con claves del dataset. Todas las peticiones llevan la etiqueta `ruta` y cada ruta tiene un umbral de p95 (HTML 2,5 s, lecturas entre 0,5 y 1,5 s) y de tasa de error (2 %). `sesiones_rechazadas` (cualquier 401) debe ser 0. `CARGA_FACTOR_UMBRAL` los escala si quieres un criterio más laxo o más estricto. `respuestas_429` y `respuestas_5xx` cuentan por ruta.

`sockets.js` habla Socket.IO (Engine.IO v4) a mano: pide dos tickets en `/api/ws-ticket`, abre `wss://<dominio>/socket.io/?EIO=4&transport=websocket` con `Origin`, conecta los namespaces `/chat` y `/realtime` (`40/<ns>,{"ticket":...}`), responde a los pings del servidor, se une a la sala `feed` y envía mensajes `chat:message` a conversaciones propias. Mide el tiempo hasta tener ambos namespaces, el tiempo del ack de cada mensaje y los cierres inesperados. No abre `/channels`.

## Qué evita

- Login, registro, reset de contraseña, verificación de correo y de WhatsApp: ninguna llamada a `/api/auth/*` aparte de `check-status`.
- Subidas de imágenes, edición de perfil, pagos y suscripciones.
- `openChatConversation` y cualquier acción que gaste cupos de primer contacto: los mensajes de chat solo van a conversaciones que ya existen.
- Acciones que envían correo. Además el override de compose vacía `RESEND_API_KEY` y `WHATSAPP_ACCESS_TOKEN`.
- Contacto con producción: el destino por defecto es UAT, y cualquier otro host exige confirmación explícita.

Efectos secundarios que sí ocurren, y por eso la base es desechable: `GET /api/profiles/:id` registra `PROFILE_VIEWED` y puede crear notificaciones, los likes alternan (`toggle`) y notifican, `PATCH /notifications/read` y `read-all` marcan notificaciones, y los mensajes de chat se guardan y notifican al otro participante.

## Runbook

En el servidor, los archivos de `carga/` viven en `/opt/sdt/carga`, fuera del checkout de git: el workflow de despliegue hace `git reset --hard` en `/opt/sdt/sdt_deploy`. Los comandos de `compose.sh` se ejecutan desde `/opt/sdt/sdt_deploy` con el usuario `deploy`.

### Preparación (no afecta a UAT)

1. Anota la línea base: `docker stats --no-stream`, `df -h /` y `free -m`. Mongo con caché de 0,75 GB y `mem_limit` de 1280 MB, más los dos backends, caben justos en 4 GB.
2. Levanta Mongo en su propio proyecto de compose (`sdt_carga`), para que el `--remove-orphans` de los despliegues no lo borre: `docker compose -f /opt/sdt/carga/docker-compose.mongo.yml up -d`. Espera a que el healthcheck inicie `rs0`.
3. Siembra `sdt_carga` con la rama `seed-data` de `sdt_backend` (`write --yes-write --users 5000`; ver `docs/seed.md` de esa rama). `mongo-carga` solo escucha en `127.0.0.1:27027`: usa un túnel SSH (`ssh -f -N -L 127.0.0.1:27027:127.0.0.1:27027 root@<uat>`) y `directConnection=true` en la URI, porque el miembro del replica set se anuncia como `mongo-carga:27017`. Con 5000 usuarios tarda unos 8 minutos desde fuera del servidor.
4. Sube el tope por IP en la base desechable, porque todo el tráfico directo llega como una sola IP: `db.platform_settings.updateOne({ _id: 'platform' }, { $set: { 'throttleLimits.ipCeiling': 1000000 } }, { upsert: true })`. Los límites por usuario (15/s, 120/min, 2000/h y los propios de `check-status` y `ws-ticket`) se dejan como están: son parte de lo que se mide.

### Ventana de prueba (UAT deja de servir sus datos reales)

5. Congela los despliegues: detén el runner self-hosted (`systemctl stop 'actions.runner.*'`). Cualquier despliegue ejecuta `up -d --remove-orphans` sobre todo el stack y devolvería el backend a Atlas a mitad de la medición.
6. Aplica el override: `./compose.sh -f docker-compose.yml -f /opt/sdt/carga/docker-compose.uat-con-mongo-local.yml up -d backend sdt_images`. Apunta a `mongo-carga` las tres conexiones (`MONGODB_URI`, `LANDING_PUBLIC_MONGODB_URI` y el `MONGO_URI` de `sdt_images`). Nunca apliques solo `MONGODB_URI`: con la landing real conectada, el reconciliador del sitio público retiraría todo lo publicado en la landing de UAT. Las sesiones del BFF de los usuarios reales de UAT dejan de ser válidas durante la ventana.
7. Al arrancar, Mongoose crea los índices de cada schema sobre los datos ya sembrados. Antes de medir, confirma que terminaron (`db.currentOp({ 'command.createIndexes': { $exists: true } })` vacío) y que `profiles` tiene su índice `2dsphere`.
8. Revisa en `platform_settings` que `realtimeEnabled` no sea `false` (si lo es, `/realtime` rechaza las conexiones) y que `phoneVerification.mode` sea `off` o `measure` (en `enforce`, `chat:message` exige teléfono verificado y los envíos fallarían).
9. Genera el dataset (sección «Preparar el dataset», con `/opt/sdt/carga/preparar-sesiones.cjs`), guárdalo con permisos `600` y cópialo a la máquina de k6. Contiene los `sid` de las sesiones sintéticas: bórralo al terminar.
10. Ejecuta `humo` y revisa que `sesiones_rechazadas` y `http_req_failed` sean 0 y que `respuestas_429` no exista. Si falla, no sigas.
11. Ejecuta `carga` con una tasa baja y súbela entre corridas. Mientras corre, observa `docker stats`, `vmstat 5`, el log de Traefik y la memoria de Mongo.
12. Ejecuta `estres` hasta que k6 aborte o un umbral falle, y anota el escalón.
13. Ejecuta `sockets.js` por separado y luego junto a `carga` con `CARGA_USUARIO_DESDE` distinto.
14. Opcional: repite `carga` con `/opt/sdt/carga/latencia-mongo.sh aplicar 6` para imitar los ~7 ms que separan NYC3 de Atlas us-east-1, y quítala con `quitar`.

### Cierre

15. Limpia las sesiones sintéticas de `redis-sessions` (`CARGA_MODO=limpiar`).
16. Vuelve al compose base: `./compose.sh up -d backend sdt_images`. Confirma que el backend y `sdt_images` quedan `healthy` y que la landing de UAT sigue mostrando lo publicado.
17. Reactiva el runner (`systemctl start 'actions.runner.*'`).
18. Quita la latencia artificial si quedó aplicada y, si no vas a repetir la prueba, baja Mongo con su volumen: `docker compose -f /opt/sdt/carga/docker-compose.mongo.yml down -v`.

## Limitaciones conocidas

- No se descargan los estáticos de Nuxt ni las imágenes de R2, así que la carga de red y de CPU del BFF es menor que la de un navegador real.
- Los `mediaUrls` dependen de que `sdt_images` conozca los assets: usa su propia base (`images_carga`). Si está vacía, las URLs vuelven vacías y la prueba mide menos trabajo del real en `sdt_images`.
- El tráfico directo al origen no pasa por Cloudflare. Con `NUXT_TRUSTED_PROXY_HOPS=2` el BFF necesita dos entradas en `X-Forwarded-For`; Traefik entrega una, así que, según la configuración (no se comprobó en vivo), el BFF reenvía al backend la IP del contenedor de Traefik. Es coherente con «una sola IP», pero los límites por IP miden esa dirección.
- `preparar-sesiones.cjs` no puede garantizar que cada usuario sea admisible para todas las rutas: filtra por los criterios del guard de acceso, pero cualquier otra regla que añada el backend aparecerá como 4xx en `respuestas_*` y en `http_req_failed` por ruta.
- El healthcheck de `mongo-carga` lanza `mongosh` cada 5 s: abre unas 50 conexiones por minuto y consume cerca del 5 % de la CPU del servidor. No es churn de la aplicación.

## Resultados del 2026-12-19

Servidor de UAT con 2 vCPU y 4 GB, todo el stack más `mongo-carga` en la misma máquina, 5003 usuarios sembrados y 2000 sesiones. k6 corrió desde un droplet en NYC3, a 100 ms de RTT de UAT, así que cada latencia incluye unos 100 ms de red. Un «recorrido» es una visita de unas 6,5 peticiones con pausas cortas. Los datos crudos están en `carga/resultados/2026-12-19-uat/`, fuera de git.

| Escenario | req/s | p50 | p95 | Fallos |
| --- | --- | --- | --- | --- |
| 5 recorridos/s | 27 | 137 ms | 344 ms | 0 |
| 10 recorridos/s | 63 | 205 ms | 601 ms | 0 |
| 15 recorridos/s | 77 (se pidieron ~90) | 2,6 s | 6,0 s | 1 |
| 20 recorridos/s | 73 | 8,6 s | 28,5 s | 296 (503 del BFF) |
| 10 recorridos/s y 500 sockets | 65 | 200–270 ms | 480–900 ms | 0 |
| 10 recorridos/s con Mongo a ~7 ms | 64 | 253 ms | 605 ms | 0 |
| 500 sockets solos | — | ack 123 ms | ack 154 ms | 0 conexiones fallidas |

- **Capacidad:** unas 60–65 req/s sostenidas. A 10 recorridos/s la suma de CPU de los contenedores ya ronda 170 % de 200 %, y Mongo es el que más gasta (58 % en p50). A partir de unas 75 req/s se forma cola.
- **Degradación:** ordenada. No se reinició ni quedó `unhealthy` ningún contenedor. Los 503 los devuelve el BFF al agotar `REQUEST_TIMEOUT_MS` (15 s), y el servicio se recupera en cuanto baja la carga.
- **Atlas desde NYC3:** subir la latencia hacia Mongo de 1 a 7 ms casi no cambia nada a 10 recorridos/s.
- **Operaciones en Mongo:** 530 op/s a 64 req/s (492 de ellas son queries), unas 8 por petición. Un cluster Atlas Flex limita a 500 op/s, y su precio base cubre 100.
- **Consulta más costosa:** el `countDocuments` de `PostsService.getFeed`, que se ejecuta en cada página del feed y examina unos 9200 documentos para devolver un número. Su costo crece con la cantidad de posts.
- **Sockets:** baratos. 500 conexiones sostenidas usan un 5–10 % de CPU por backend. Los mensajes rechazados (`recipient_not_accepting`) son la política de privacidad de los destinatarios sembrados.
- **Reparto entre réplicas:** desigual. `backend-1` llegó a 43 % de CPU en p50 y `backend-2` a 29 %.
