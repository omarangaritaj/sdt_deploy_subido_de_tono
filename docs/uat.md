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
                                       ├─ docker compose pull + up -d --no-deps <servicio>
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

## 2. Configurar GitHub

### En `sdt_deploy_subido_de_tono`

| Tipo | Nombre | Valor |
| --- | --- | --- |
| Variable | `DEPLOY_PATH` | `/opt/sdt/sdt_deploy` |
| Variable | `UAT_HEALTH_URL` | `https://<dominio-uat>/` |
| Secret | `GHCR_PULL_TOKEN` | PAT **classic** con solo `read:packages`. Los tokens fine-grained no sirven para GHCR |

El job de despliegue corre dentro del GitHub Environment del ambiente (`uat` o `produccion`), que se crea solo en el primer uso. En Settings → Environments → `produccion`, activar **Required reviewers** y limitar las ramas a `main`: así ningún despliegue a producción corre sin aprobación. `repository_dispatch` solo puede pedir `uat`; producción se lanza a mano con "Run workflow".

Si un servicio no queda sano, el workflow no copia sus logs al log de Actions, porque pueden traer datos personales o secretos. Se revisan en el servidor con `docker compose logs`.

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

## 4. Requisitos de `NODE_ENV=production`

Con `NODE_ENV=production` los servicios se niegan a arrancar si:

- **Backend:** alguno de los documentos legales (`terms`, `privacy`, `content-policy`, `cookies`) sigue en borrador.
- **sdt_images:** la moderación está deshabilitada, o `NCMEC_BASE_URL` no es `https://report.cybertip.org/ispws`.

UAT usa por tanto el endpoint real de NCMEC. Las pruebas de subida en UAT tienen que hacerse con material que nunca pueda dar un positivo.

## 5. Primer despliegue

Mientras alguno de `BACKEND_TAG`, `FRONTEND_TAG` o `IMAGES_TAG` esté vacío, el compose no interpola y ningún despliegue funciona. Por eso el arranque inicial es manual:

1. Hacer push a la rama `uat` en los tres repositorios de código. Las imágenes se publican, y los primeros dispatches pueden fallar porque todavía faltan tags.
2. En el servidor, como `deploy`:

   ```bash
   cd /opt/sdt/sdt_deploy
   echo '<GHCR_PULL_TOKEN>' | docker login ghcr.io -u omarangaritaj --password-stdin
   sed -i 's|^BACKEND_TAG=.*|BACKEND_TAG=uat|; s|^FRONTEND_TAG=.*|FRONTEND_TAG=uat|; s|^IMAGES_TAG=.*|IMAGES_TAG=uat|' .env
   docker compose config >/dev/null && docker compose up -d
   docker compose ps
   ```

3. Inicializar los datos (como `deploy`, dentro de los contenedores): super_admin, importación de `places` y lista de espera. Ver `CLAUDE.md` del proyecto.

Desde ese momento, cada push a `uat` sustituye `uat` por el `sha-…` inmutable del servicio.

## 6. Rollback

- Desde GitHub: Actions → "Desplegar servicio" → Run workflow, con el servicio y el tag anterior (el resumen de cada despliegue muestra el tag anterior).
- Desde el servidor: `./desplegar.sh <backend|frontend|sdt_images> <tag>`.

Un despliegue que no queda healthy en 200 s vuelve solo al tag anterior.
