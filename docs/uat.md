# Despliegue en UAT

UAT es el ambiente de pruebas cercano a producción: corre el mismo `docker-compose.yml`, con `NODE_ENV=production`, sus propios datos y sus propios secretos. El servidor nunca compila: descarga imágenes ya publicadas en GHCR.

| Servidor | Valor |
| --- | --- |
| Nombre | `uat-sdt` |
| Sistema | Ubuntu 26.04 con Docker |
| Recursos | 2 vCPU, 4 GB de RAM, 10 GB de disco |
| Ruta del despliegue | `/opt/sdt/sdt_deploy` |
| Usuario del runner | `deploy` (sin sudo, en el grupo `docker`) |

## Cómo funciona

```
push a la rama uat de sdt_backend / sdt_frontend / sdt_images
        │
        ├─ job "publicar"   (ubuntu-latest)
        │   └─ docker build → ghcr.io/omarangaritaj/<repo>:sha-abc1234 y :uat
        │
        └─ job "desplegar"  → repository_dispatch a sdt_deploy
                                   │
                                   ├─ job "verificar-servidor" (ubuntu-latest): sondea UAT_HEALTH_URL
                                   └─ job "deploy" (runner autoalojado con label uat)
                                       ├─ git reset del compose a la rama uat de sdt_deploy
                                       ├─ fija <SERVICIO>_TAG=sha-abc1234 en .env
                                       ├─ ./compose.sh pull + up -d --no-deps <servicio>
                                       ├─ espera a que todos sus contenedores estén healthy con esa imagen
                                       ├─ si falla, vuelve al tag anterior
                                       └─ docker image prune de imágenes sin uso de más de 72 h
```

El runner mantiene una conexión HTTPS saliente con GitHub: el servidor no abre puertos para el despliegue y GitHub no guarda llaves SSH. Por qué se eligió así frente a SSH desde Actions: el rollback y la verificación corren en el mismo servidor, y el patrón es el mismo que ya usa digired.

Cada workflow:

| Repositorio | Workflow | Servicio | Variable del tag |
| --- | --- | --- | --- |
| `sdt_backend` | `publicar-imagen.yml` | `backend` | `BACKEND_TAG` |
| `sdt_frontend` | `publicar-imagen.yml` | `frontend` | `FRONTEND_TAG` |
| `sdt_images` | `publicar-imagen.yml` | `sdt_images` | `IMAGES_TAG` |
| `sdt_deploy` | `desplegar-servicio.yml` | los tres | — |

El ambiente decide la rama de `sdt_deploy` que el runner aplica: `uat` usa la rama `uat`, `produccion` usa `main`.

## Dimensionamiento

Medido con las imágenes de producción (memoria de cgroup):

| Servicio | Reposo | Pico medido |
| --- | --- | --- |
| backend (por réplica) | 281 MiB | 282 MiB (sin tráfico autenticado) |
| sdt_images | 157 MiB | ~310 MiB procesando un JPEG de 6000×4000 a cuatro WebP |
| frontend | 61 MiB | 284 MiB y 1,5 núcleos con 40 peticiones SSR concurrentes |
| redis | 6 MiB | 7 MiB |

Con dos réplicas del backend el pico ronda 1,4 GB, así que 4 GB dejan margen. sharp usa todos los núcleos que ve durante el procesamiento de cada foto: `IMAGES_CPU_LIMIT` (1 por defecto) le reserva el resto al backend y al frontend. Con 10 GB de disco, los logs se limitan con `LOG_MAX_SIZE` y `LOG_MAX_FILE`.

## 1. Preparar el servidor

Todo como root, salvo donde se indica.

1. Comprobar Docker y Compose:

   ```bash
   docker version && docker compose version
   ```

2. Usuario del runner y ruta del despliegue:

   ```bash
   adduser --disabled-password --gecos "" deploy
   usermod -aG docker deploy
   mkdir -p /opt/sdt && chown deploy:deploy /opt/sdt
   ```

   Pertenecer al grupo `docker` equivale a ser root en el servidor. Por eso el usuario no tiene contraseña ni sudo, y solo el runner lo usa.

3. Cortafuegos:

   ```bash
   ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw enable
   ```

4. Swap de 1 GB, como colchón si un pico coincide con un despliegue:

   ```bash
   fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
   echo '/swapfile none swap sw 0 0' >> /etc/fstab
   ```

5. Clonar `sdt_deploy` como `deploy`. El repositorio es privado: el token se usa una sola vez y se quita del remoto. El runner después trae los cambios con su propio token efímero.

   ```bash
   su - deploy
   cd /opt/sdt
   git clone --branch uat https://x-access-token:<PAT>@github.com/omarangaritaj/sdt_deploy_subido_de_tono.git sdt_deploy
   git -C sdt_deploy remote set-url origin https://github.com/omarangaritaj/sdt_deploy_subido_de_tono.git
   ```

6. Crear el `.env` desde `.env.template`, con valores propios de UAT (ver sección 3):

   ```bash
   cd /opt/sdt/sdt_deploy && cp .env.template .env && chmod 600 .env
   ```

   Moderación de imágenes en UAT: Rekognition real y sin las protecciones que UAT no tiene configuradas (PhotoDNA y el motor especializado). Producción usa siempre `MODERATION_STRICT=true`:

   ```bash
   REKOGNITION_ENABLED=true
   AWS_ACCESS_KEY_ID=<clave IAM con rekognition:DetectModerationLabels, rekognition:DetectFaces y rekognition:DetectLabels>
   AWS_SECRET_ACCESS_KEY=<secreto>
   MODERATION_STRICT=false
   ```

   `rekognition:DetectLabels` da la señal de persona de la galería: sin ese permiso toda foto queda con `person: null` y, con `galleryPersonRule.enabled`, se rechaza cualquier alta a la galería, incluida la foto del registro.

   Valores de recursos para este servidor:

   ```bash
   BACKEND_REPLICAS=2
   LOG_MAX_SIZE=20m
   LOG_MAX_FILE=5
   IMAGES_CPU_LIMIT=1.0
   ```

7. Instalar el runner como `deploy`. En GitHub: `sdt_deploy_subido_de_tono` → Settings → Actions → Runners → New self-hosted runner → Linux x64. El token caduca en una hora.

   ```bash
   mkdir -p ~/actions-runner && cd ~/actions-runner
   RUNNER_VERSION=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | sed -n 's/.*"tag_name": *"v\([^"]*\)".*/\1/p')
   curl -o runner.tar.gz -L "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
   tar xzf runner.tar.gz && rm runner.tar.gz
   ./config.sh --url https://github.com/omarangaritaj/sdt_deploy_subido_de_tono --token <TOKEN> --labels uat --unattended
   exit
   ```

   La etiqueta `uat` no es opcional: el workflow elige el runner por ella. Sin etiqueta, un despliegue a producción podría ejecutarse aquí y terminar en verde en el servidor equivocado. `config.sh` se niega a correr como root y no hay que forzarlo: el job hace `git reset` y `sed -i` sobre el despliegue, y como root dejaría los archivos con otro dueño.

8. Dejar el runner como servicio (como root):

   ```bash
   cd /home/deploy/actions-runner && ./svc.sh install deploy && ./svc.sh start && ./svc.sh status
   ```

   En GitHub debe aparecer como **Idle**.

## Protección del servidor

Aplicada el 2026-12-15:

| Pieza | Configuración |
| --- | --- |
| SSH | `/etc/ssh/sshd_config.d/00-sdt-hardening.conf`: solo llave pública, root con `prohibit-password`, `MaxAuthTries 3`, sin X11 ni agent forwarding. El `50-cloud-init.conf` del proveedor sigue con `PasswordAuthentication yes`, pero lo anula el `00-`: sshd se queda con el primer valor que lee |
| Cortafuegos | ufw: entrada denegada salvo 22 (con `limit`), 80 y 443 |
| fail2ban | `/etc/fail2ban/jail.local`: jail `sshd` en modo `aggressive` y `recidive` (una semana para reincidentes), con bloqueo vía ufw y `bantime.increment` |
| Actualizaciones | `unattended-upgrades` diario, sin reinicio automático: el reinicio por kernel nuevo se hace a mano |
| Kernel | `/etc/sysctl.d/90-sdt-hardening.conf`: syncookies, rp_filter, sin redirects ni source routing, `kptr_restrict`, `dmesg_restrict` y `swappiness 10` |
| Docker | `/etc/docker/daemon.json`: logs `20m × 5` por defecto, `live-restore` y `no-new-privileges` |
| Swap | `/swapfile` de 1 GB |

Docker escribe sus propias reglas de iptables y se salta ufw para los puertos que publica. Solo Traefik publica (80 y 443), así que no abre nada que ufw no permita ya. Nunca agregar `ports:` a otro servicio.

Entrar como root exige la llave que está en `/root/.ssh/authorized_keys`. Antes de cambiar de máquina, agrega la llave nueva ahí.

## Secretos con Infisical

Todo comando de compose pasa por `./compose.sh`: el workflow, `desplegar.sh` y el operador. Mientras no exista `/etc/sdt/infisical.env`, `compose.sh` es `docker compose` a secas y los secretos salen del `.env`. Cuando existe, se autentica con una machine identity (Universal Auth) y ejecuta `infisical secrets-manager run -- docker compose …`. Las variables que inyecta Infisical tienen prioridad sobre el `.env` en la interpolación del compose. Llegan a los contenedores porque `docker-compose.yml` las pasa con `environment:` y `${VAR}`, sin `env_file`. No agregar `env_file: .env` a un servicio, porque saltaría Infisical.

`compose.sh` usa `secrets-manager run` y no `infisical run`: desde la 0.46 `run` es un alias oculto que la ayuda ya no lista, y puede desaparecer. También apaga la telemetría y el aviso de versiones del CLI (`INFISICAL_DISABLE_TELEMETRY`, `INFISICAL_DISABLE_UPDATE_CHECK`).

Al copiar un valor del `.env` a Infisical, revisa los `$`. En el `.env`, compose interpreta `$VAR` y `$$`, mientras que un valor inyectado por Infisical llega tal cual. Infisical sí resuelve las referencias `${...}` entre secretos. Un `$$` del `.env` se escribe `$` en Infisical, y un valor que contenga `${` se escapa o se evita. Al 18/12/2026 ningún valor del `.env` de UAT contiene `$`.

El `.env` del servidor sigue guardando lo que no es secreto: los `*_TAG` que reescribe el workflow, `DOMAIN`, los límites de recursos. Así el workflow no necesita escribir en Infisical.

Infisical entrega los secretos, pero no los oculta de quien administra Docker. Cada servicio los recibe como variables de entorno: `docker inspect` los muestra y Docker los guarda en `/var/lib/docker/containers/<id>/config.v2.json` (`root`, `600`). Pertenecer al grupo `docker` equivale a ser root, y hoy solo `deploy` pertenece a él. Además, `deploy` puede leer Infisical con `/etc/sdt/infisical.env`. Cualquier componente que monte `/var/run/docker.sock` (Traefik, un recolector de logs o de métricas) puede leer todos los secretos con un inspect, y montar `:ro` no lo impide. Tampoco hay que montar `/var/lib/docker/containers` completo en un recolector de logs, porque junto a los `*-json.log` están los `config.v2.json`. El 18/12/2026 se comprobó que ningún secreto aparece en los archivos de los contenedores, ni en las imágenes, ni en los `docker logs`.

Para activarlo:

1. En Infisical (organización ExpoRed, Infisical Cloud US), **un proyecto por servidor**. UAT usa `sdt-uat` (id `e1d0563d-c24c-4d82-96d9-ca8762b130a4`), que tiene un único ambiente activo, `uat`, con los 28 secretos (cargados el 18/12/2026). El servidor se autentica con la machine identity `sdt-uat-server`: rol de organización `No Access`, rol `Viewer` solo en `sdt-uat`, Universal Auth con tokens de 1 hora y bloqueo tras 3 fallos. Producción tendrá su propio proyecto (`sdt-prod`) y su propia identity, nunca la de UAT.

   ¿Por qué no un solo proyecto con los ambientes `uat` y `prod`? En el plan gratuito no hay roles personalizados, así que una identity del proyecto solo puede ser `Viewer`, y `Viewer` lee todos los ambientes: quien comprometa UAT obtendría también los secretos de producción. Los proyectos son ilimitados en el plan gratuito, así que separarlos no cuesta nada. El límite que sí aprieta son las 5 identities, que incluyen personas y máquinas. La restricción por IP de Universal Auth también es de pago, así que el client secret funciona desde cualquier IP: guárdalo como lo que es.

   Para cargar secretos con el CLI hace falta una sesión con permiso de escritura, porque la identity del servidor solo lee. Usa `infisical login --save-as <perfil>` y `secrets-manager secrets create --file <yaml>`, y cierra con `infisical logout --profile <perfil>`. Copia los valores sin las comillas del `.env`. Con una sesión de usuario, el CLI deja una copia offline de lo que descarga en `~/.infisical/secrets-backup/`, y el logout la borra. Con la machine identity (token por `INFISICAL_TOKEN`, que es lo que hace `compose.sh`) no escribe nada en disco: el 18/12/2026 se comprobó como `deploy` que no aparece ningún archivo nuevo en el home, `/tmp` ni `/dev/shm`.

   Lo comprobado ese día con `sdt-uat-server`: el login por Universal Auth funciona, `secrets-manager run` inyecta los 28 secretos (28/28 por hash contra el `.env`), crear un secreto falla con «not allowed to create on secrets» y leer otro ambiente falla.
2. En el servidor, como root, instalar el CLI. En UAT ya está instalado (0.46.2, el 18/12/2026). El repositorio se agregó a mano, con los mismos pasos que hace `https://artifacts-cli.infisical.com/setup.deb.sh`, pero sin la detección del sistema que ese script puede resolver instalando `pip`:

   ```bash
   curl -1sLf https://artifacts-cli.infisical.com/infisical.gpg | gpg --dearmor > /usr/share/keyrings/infisical-archive-keyring.gpg
   echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/infisical-archive-keyring.gpg] https://artifacts-cli.infisical.com/deb stable main" > /etc/apt/sources.list.d/infisical.list
   apt-get update && apt-get install -y infisical
   ```

   La huella de la llave es `698C E22D CBD9 C675 62F3 C474 9CC3 97ED C268 078E` («Infisical code artifacts»); compruébala con `gpg --show-keys` antes de confiar en una llave nueva. El repositorio es genérico (`stable`) y no depende de la versión de Ubuntu. El repositorio antiguo de Cloudsmith dejó de servir el 16/09/2026: si aparece en `/etc/apt/sources.list.d/`, bórralo. unattended-upgrades solo actualiza los orígenes de Ubuntu, así que el CLI no se actualiza solo. Para actualizarlo, ejecuta `apt-get install --only-upgrade infisical` y después comprueba `infisical secrets-manager run --help`.
3. Crear `/etc/sdt/infisical.env` (`deploy:deploy`, `600`). Prepáralo primero como `/etc/sdt/infisical.env.pendiente` y renómbralo solo cuando esté completo: con una variable vacía, `compose.sh` falla y detiene los despliegues. El client secret se crea en la página de la identity (tabla Authentication, `⋯` de Universal Auth, View auth method, sección Client secrets) y lo pega el operador por SSH. Infisical lo muestra una sola vez:

   ```bash
   INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=
   INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=
   INFISICAL_PROJECT_ID=
   INFISICAL_ENV=uat
   INFISICAL_PATH=/
   INFISICAL_API_URL=
   ```

   `INFISICAL_API_URL` solo hace falta con una instancia propia o regional. La credencial llega al CLI por variables de entorno y nunca como argumento, porque los argumentos de un proceso los puede leer cualquier usuario del servidor en `/proc`.
4. Comprobar como `deploy` que interpola (`./compose.sh config >/dev/null`) y que no recrearía nada (`./compose.sh --dry-run up -d`: todos los contenedores deben quedar en `Running`, ninguno en `Recreate`).

   En UAT se activó el 18/12/2026 con esas dos pruebas en verde. Desde entonces cada comando de compose escribe en stderr `INF Injecting 28 Infisical secrets into your application process`. stdout queda limpio, y el workflow depende de eso porque arma la lista de contenedores con `./compose.sh ps -q`. Desde el paso 5 el `.env` ya no tiene secretos, así que volver al `.env` exige dos pasos. Primero, exportar los secretos desde Infisical y añadirlos al `.env` (`infisical secrets-manager secrets export --env uat --projectId <id> --format dotenv`, con una sesión que pueda leer `sdt-uat`). Después, renombrar el archivo: `mv /etc/sdt/infisical.env /etc/sdt/infisical.env.pendiente`. Si solo se renombra, `compose.sh` pasa a usar `docker compose` a secas y la interpolación falla con `required variable … is missing`, sin recrear ningún contenedor. Cada despliegue hace un login y el paso de verificación llama a `compose.sh` hasta 40 veces, así que si Infisical empieza a limitar peticiones (429), mira primero ahí.
5. Borrar los secretos del `.env` y dejar solo la configuración y los tags. Borrar también las copias `.env.bak-*`, que guardan los mismos secretos. Antes de borrar una copia, compárala por hash con Infisical: si tiene un valor distinto (por ejemplo, una llave de cifrado anterior), guárdalo antes en Infisical. Usa `shred -u`, no `rm`.

   En UAT se hizo el 18/12/2026, después del primer despliegue real por Infisical. Se quitaron las 28 claves del `.env` reemplazándolo de forma atómica y se destruyeron con `shred` el `.env` anterior y `.env.bak-20261216142939`, que tenía los mismos valores. Ojo con VS Code Remote: su historial local guarda una copia del `.env` cada vez que se guarda, en `/root/.vscode-server/data/User/History/`. Ese día había 15 copias con los secretos y se destruyeron con `shred`. Después, una búsqueda de los valores de Infisical en `/opt`, `/root`, `/home`, `/etc`, `/tmp`, `/var` y `/dev/shm` no encontró ninguna copia fuera de los `config.v2.json` de Docker. Para que no vuelva a pasar, excluye los `.env*` del historial local de VS Code con `workbench.localHistory.exclude`.

## 2. Configurar GitHub

### En `sdt_deploy_subido_de_tono`

| Tipo | Nombre | Valor |
| --- | --- | --- |
| Variable | `DEPLOY_PATH` | `/opt/sdt/sdt_deploy` |
| Variable | `UAT_HEALTH_URL` | `https://<dominio-uat>/` |
| Secret | `GHCR_PULL_TOKEN` | PAT **classic** con solo `read:packages`. Los tokens fine-grained no sirven para GHCR |

El job de despliegue corre dentro del GitHub Environment del ambiente (`uat` o `produccion`), que se crea solo en el primer uso. En Settings → Environments → `produccion`, activar **Required reviewers** y limitar las ramas a `main`: así ningún despliegue a producción corre sin aprobación. `repository_dispatch` solo puede pedir `uat`; producción se lanza a mano con "Run workflow".

Si un servicio no queda sano, el workflow no copia sus logs al log de Actions, porque pueden traer datos personales o secretos. Se revisan en el servidor con `./compose.sh logs`.

`repository_dispatch` solo dispara workflows que estén en la rama por defecto (`main`). `desplegar-servicio.yml` tiene que estar en `main` aunque el compose que se aplica salga de la rama `uat`.

### En `sdt_backend`, `sdt_frontend` y `sdt_images`

| Tipo | Nombre | Valor |
| --- | --- | --- |
| Secret | `DEPLOY_DISPATCH_TOKEN` | PAT fine-grained, solo con el repositorio `sdt_deploy_subido_de_tono` y permiso **Contents: Read and write** |
| Variable | `DEPLOY_REPO` | Opcional. Por defecto `omarangaritaj/sdt_deploy_subido_de_tono` |

`GITHUB_TOKEN` no cruza repositorios, por eso el dispatch necesita un PAT. Al caducar, la imagen se sigue publicando, pero el job `desplegar` falla con 403. Anota la fecha de caducidad.

Publicar no lleva secretos: el job usa el `GITHUB_TOKEN` con `packages: write`. Los paquetes nacen privados y quedan vinculados al repositorio por la etiqueta `org.opencontainers.image.source`.

### Ramas

Crear la rama `uat` en los cuatro repositorios. Cada push a `uat` de un repositorio de código publica y despliega ese servicio.

## 3. Datos y secretos propios de UAT

- Atlas: bases propias para el backend, sdt_images y la landing pública. Agregar la IP pública del servidor en Network Access.
- R2: buckets propios (`published`, `quarantine`, `public-web`) y su dominio público para `PUBLIC_WEB_BASE_URL`.
- Spaces: bucket forense propio.
- Todos los secretos generados de nuevo, como indica el `README.md`. Nunca reutilizar los de producción: las claves de `FIELD_ENCRYPTION_KEYS` y `FIELD_BLIND_INDEX_KEY` de UAT no deben poder leer datos de producción.
- DNS: el registro A del dominio de UAT apunta a la IP del servidor **antes** del primer `up`. Traefik pide el certificado con el desafío HTTP y Let's Encrypt limita los reintentos fallidos.
- Dominio: `uat.subidodetono.com`, en `DOMAIN` y en `COOKIE_DOMAIN`. `COOKIE_DOMAIN` va sin punto inicial para que las cookies de UAT nunca viajen a `subidodetono.com` ni a sus otros subdominios.
- Cloudflare: el dominio pasa por el proxy de Cloudflare, así que el `.env` lleva `TRAEFIK_TRUSTED_IPS` con sus rangos, `TRUST_PROXY_HOPS=2` y `NUXT_TRUSTED_PROXY_HOPS=2`, y Cloudflare usa SSL en modo Full. Detalle en la sección "Detras de Cloudflare" del `README.md`. Con el proxy activo, `UAT_HEALTH_URL` solo detecta fallas de DNS: Cloudflare responde (521) aunque el servidor esté apagado.

## 4. Requisitos de `NODE_ENV=production`

Con `NODE_ENV=production` los servicios se niegan a arrancar si:

- **Backend:** alguno de los documentos legales (`terms`, `privacy`, `content-policy`, `cookies`) sigue en borrador.
- **sdt_images:** la moderación está deshabilitada, o `NCMEC_BASE_URL` no es `https://report.cybertip.org/ispws`.

`MODERATION_STRICT=false` no levanta esos candados: solo hace que el hash matcher y el motor especializado sin configurar no manden toda subida a revisión (ver `sdt_images/README.md`). UAT usa por tanto el endpoint real de NCMEC. Las pruebas de subida en UAT tienen que hacerse con material que nunca pueda dar un positivo.

## 5. Primer despliegue

Mientras alguno de `BACKEND_TAG`, `FRONTEND_TAG` o `IMAGES_TAG` esté vacío, el compose no interpola y ningún despliegue funciona. Por eso el arranque inicial es manual:

1. Hacer push a la rama `uat` en los tres repositorios de código. Las imágenes se publican, y los primeros dispatches pueden fallar porque todavía faltan tags.
2. En el servidor, como `deploy`:

   ```bash
   cd /opt/sdt/sdt_deploy
   echo '<GHCR_PULL_TOKEN>' | docker login ghcr.io -u omarangaritaj --password-stdin
   sed -i 's|^BACKEND_TAG=.*|BACKEND_TAG=uat|; s|^FRONTEND_TAG=.*|FRONTEND_TAG=uat|; s|^IMAGES_TAG=.*|IMAGES_TAG=uat|' .env
   ./compose.sh config >/dev/null && ./compose.sh up -d
   ./compose.sh ps
   ```

3. Inicializar los datos (como `deploy`, dentro de los contenedores): super_admin, importación de `places` y lista de espera. Ver `CLAUDE.md` del proyecto.

Desde ese momento, cada push a `uat` sustituye `uat` por el `sha-…` inmutable del servicio.

## 6. Rollback

- Desde GitHub: Actions → "Desplegar servicio" → Run workflow, con el servicio y el tag anterior (el resumen de cada despliegue muestra el tag anterior).
- Desde el servidor: `./desplegar.sh <backend|frontend|sdt_images> <tag>`.

Un despliegue que no queda healthy en 200 s vuelve solo al tag anterior.
