#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
RUN_DIR="${RUN_DIR:-$HERE/.run}"
LOG_DIR="$RUN_DIR/logs"
PID_DIR="$RUN_DIR/pids"
BE_CWD="$RUN_DIR/cwd-backend"
IMAGES_CWD="$RUN_DIR/cwd-images"
BE_ENV="$RUN_DIR/be.env"
IMAGES_ENV="$RUN_DIR/images.env"
IMAGES_LOST_ENV="$RUN_DIR/images.lost.env"
NITRO_CWD="$RUN_DIR/cwd-nitro"
NITRO_ENV="$RUN_DIR/nitro.env"
BUILD_DOTENV="$RUN_DIR/build.empty.env"
SERVE_PID_FILE="$PID_DIR/serve.pid"
READY_FILE="$RUN_DIR/serve.ready"
FRONTEND_DIR="${FRONTEND_DIR:-$REPO/sdt_frontend}"
BACKEND_DIR="${BACKEND_DIR:-$REPO/sdt_backend}"
COMPOSE=(docker compose -p sdt-it -f "$HERE/docker-compose.integration.yml")
KEEP_INFRA=0
SKIP_BUILD=0
SKIP_BUILD_FRONTEND=0
MODE=scenarios
BE_TRUST_HOPS=0
NITRO_TRUST_HOPS=0
IT_BACKEND_PORT="${IT_BACKEND_PORT:-3100}"
IT_FRONTEND_PORT="${IT_FRONTEND_PORT:-3101}"
IT_IMAGES_PORT="${IT_IMAGES_PORT:-3102}"
export IT_FLOCI_PORT="${IT_FLOCI_PORT:-4666}"
BE_URL_BASE="http://localhost:$IT_BACKEND_PORT/api/v1"
IMAGES_URL_BASE="http://localhost:$IT_IMAGES_PORT"
FRONTEND_URL_BASE="http://localhost:$IT_FRONTEND_PORT"
PUBLIC_WEB_BASE_URL="http://sdt-it-public-web.localhost:$IT_FLOCI_PORT"

for arg in "$@"; do
  case "$arg" in
    --keep-infra) KEEP_INFRA=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --skip-build-frontend) SKIP_BUILD_FRONTEND=1 ;;
    --serve) MODE=serve ;;
    --stop) MODE=stop ;;
    *) echo "opcion desconocida: $arg" >&2; exit 64 ;;
  esac
done

log() { printf '[it] %s\n' "$*"; }
die() { printf '[it] ERROR: %s\n' "$*" >&2; exit 1; }

stop_service() {
  local name=$1 pidfile="$PID_DIR/$1.pid"
  [[ -f "$pidfile" ]] || return 0
  local pid
  pid="$(<"$pidfile")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 40); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  rm -f "$pidfile"
  log "detenido $name"
}

teardown() {
  set +e
  stop_service nitro
  stop_service images
  stop_service backend
  if [[ "$KEEP_INFRA" -eq 0 ]]; then
    "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1
    log "infraestructura detenida (los volumenes sdt_it_* se conservan)"
  else
    log "infraestructura dejada en marcha (--keep-infra)"
  fi
  rm -f "$SERVE_PID_FILE" "$READY_FILE"
}

cleanup() {
  local code=$?
  teardown
  exit "$code"
}

stop_everything() {
  KEEP_INFRA=0
  mkdir -p "$PID_DIR"
  if [[ -f "$SERVE_PID_FILE" ]]; then
    local pid
    pid="$(<"$SERVE_PID_FILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      for _ in $(seq 1 120); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 1
      done
      kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  teardown
}

hex() { openssl rand -hex "$1"; }

write_backend_env() {
  umask 077
  cat > "$BE_ENV" <<EOF
NODE_ENV=development
PORT=$IT_BACKEND_PORT
FRONTEND_URL=$FRONTEND_URL_BASE
COOKIE_DOMAIN=localhost
MONGODB_URI=mongodb://127.0.0.1:27018/sdt_it?directConnection=true
REDIS_URL=redis://127.0.0.1:6380/0
IMAGES_URL=$IMAGES_URL_BASE
JWT_ACCESS_SECRET=$(hex 64)
JWT_REFRESH_SECRET=$(hex 64)
JWT_2FA_SECRET=$(hex 64)
TWO_FACTOR_ENCRYPTION_KEY=$(hex 32)
FIELD_ENCRYPTION_KEYS=v1:$(hex 32)
FIELD_ENCRYPTION_ACTIVE_KEY=v1
FIELD_BLIND_INDEX_KEY=$(hex 32)
COOKIE_SECRET=$(hex 32)
CSRF_SECRET=$(hex 32)
TICKET_ISSUER_SECRET=$TICKET_ISSUER_SECRET
CALLBACK_SECRET=$CALLBACK_SECRET
PUBLIC_COPIES_SECRET=$PUBLIC_COPIES_SECRET
WATERMARKS_SECRET=$WATERMARKS_SECRET
PUBLIC_WEB_BASE_URL=$PUBLIC_WEB_BASE_URL
IMAGES_URL_WINDOW_SECONDS=15
IMAGES_TIMEOUT_MS=5000
TRUST_PROXY_HOPS=$BE_TRUST_HOPS
PUBLIC_API_URL=$BE_URL_BASE
SUBSCRIPTION_WEBHOOK_SECRET=$SUBSCRIPTION_WEBHOOK_SECRET
CCBILL_MERCHANT_ID=900000
CCBILL_SUBACCOUNT=0000
CCBILL_FLEX_FORM_ID=sdt-it-flexform
CCBILL_SALT=$(hex 16)
WHATSAPP_ACCESS_TOKEN=
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_API_VERSION=
PHONE_HASH_SECRET=$(hex 32)
EOF
}

write_images_env() {
  umask 077
  cat > "$IMAGES_ENV" <<EOF
NODE_ENV=development
PORT=$IT_IMAGES_PORT
MONGO_URI=mongodb://127.0.0.1:27018/sdt_images_it?directConnection=true
REDIS_URL=redis://127.0.0.1:6380/1
QUEUE_DRIVER=bullmq
STORAGE_DRIVER=s3
R2_ENDPOINT=http://localhost:$IT_FLOCI_PORT
R2_ACCESS_KEY_ID=sdt-it-key
R2_SECRET_ACCESS_KEY=sdt-it-secret
R2_PUBLISHED_BUCKET=sdt-it-published
R2_QUARANTINE_BUCKET=sdt-it-quarantine
R2_PUBLIC_WEB_BUCKET=sdt-it-public-web
PUBLIC_WEB_BASE_URL=$PUBLIC_WEB_BASE_URL
FORENSIC_ENDPOINT=http://localhost:$IT_FLOCI_PORT
FORENSIC_REGION=us-east-1
FORENSIC_ACCESS_KEY_ID=sdt-it-key
FORENSIC_SECRET_ACCESS_KEY=sdt-it-secret
FORENSIC_BUCKET=sdt-it-forensic
FORENSIC_OBJECT_LOCK=false
FORENSIC_MASTER_KEY=$(hex 32)
FORENSIC_SIGNING_KEY=$(hex 32)
CALLBACK_URL=$BE_URL_BASE/internal/images/callbacks
CALLBACK_SECRET=$CALLBACK_SECRET
PREVIEW_SECRET=$(hex 32)
TICKET_ISSUER_SECRET=$TICKET_ISSUER_SECRET
PUBLIC_COPIES_SECRET=$PUBLIC_COPIES_SECRET
WATERMARKS_SECRET=$WATERMARKS_SECRET
AWS_REGION=us-east-1
REKOGNITION_ENABLED=false
MODERATION_STRICT=true
PLATFORM_NAME=SdtIT
PLATFORM_URL=$FRONTEND_URL_BASE
PLATFORM_CONTACT_EMAIL=it@example.test
UPLOAD_HARD_CEILING_BYTES=26214400
EOF
  sd '^CALLBACK_URL=.*$' 'CALLBACK_URL=http://127.0.0.1:9/dead-callback' < "$IMAGES_ENV" > "$IMAGES_LOST_ENV"
}

write_nitro_env() {
  umask 077
  cat > "$NITRO_ENV" <<EOF
NUXT_BACKEND_URL=$BE_URL_BASE
NUXT_IMAGES_URL=$IMAGES_URL_BASE
NUXT_REDIS_URL=redis://127.0.0.1:6380/2
NUXT_SESSION_TTL_SECONDS=604800
NUXT_TRUSTED_PROXY_HOPS=$NITRO_TRUST_HOPS
PORT=$IT_FRONTEND_PORT
HOST=127.0.0.1
EOF
}

generate_env() {
  mkdir -p "$RUN_DIR" "$LOG_DIR" "$PID_DIR" "$BE_CWD" "$IMAGES_CWD" "$NITRO_CWD"
  TICKET_ISSUER_SECRET="$(hex 32)"
  CALLBACK_SECRET="$(hex 32)"
  PUBLIC_COPIES_SECRET="$(hex 32)"
  WATERMARKS_SECRET="$(hex 32)"
  SUBSCRIPTION_WEBHOOK_SECRET="${E2E_WEBHOOK_SECRET:-$(hex 32)}"
  write_backend_env
  write_images_env
  write_nitro_env
}

env_value() { rg -m1 "^$2=" "$1" | sd "^$2=" ''; }

assert_local_target() {
  local label=$1 value=$2
  [[ "$value" =~ ^(mongodb|redis)://(127\.0\.0\.1|localhost):(27018|6380)(/|$) ]] \
    || die "$label no apunta a la infraestructura local de integracion: $(printf '%s' "$value" | sd '//[^@/]*@' '//***@')"
}

preflight_backend_isolation() {
  [[ ! -e "$BE_CWD/.env" ]] || die "el cwd del backend contiene un .env"
  [[ -z "$(fd -H -t f '^\.env' "$BE_CWD")" ]] || die "el cwd del backend contiene archivos .env*"
  assert_local_target MONGODB_URI "$(env_value "$BE_ENV" MONGODB_URI)"
  assert_local_target REDIS_URL "$(env_value "$BE_ENV" REDIS_URL)"
  local effective
  effective="$(cd "$BE_CWD" && env -i PATH="$(dirname "$NODE_BIN"):$PATH" HOME="$HOME" $(tr '\n' ' ' < "$BE_ENV") \
    "$NODE_BIN" -e "console.log(require('$BACKEND_DIR/dist/config/database.config.js').default().uri)")"
  assert_local_target "MONGODB_URI efectiva" "$effective"
  log "aislamiento verificado: cwd sin .env, MONGODB_URI efectiva=$effective"
}

resolve_node() {
  local bin
  if command -v asdf >/dev/null 2>&1; then
    bin="$(cd "$REPO/sdt_backend" && asdf which node 2>/dev/null || true)"
  fi
  bin="${bin:-$(command -v node)}"
  [[ "$("$bin" -p 'process.versions.node.split(".")[0]')" == "26" ]] || die "se requiere Node 26, encontrado $("$bin" -v) en $bin"
  NODE_BIN="$bin"
  log "usando Node $("$NODE_BIN" -v) ($NODE_BIN)"
}

start_service() {
  local name=$1 cwd=$2 envfile=$3 entry=$4
  mkdir -p "$cwd"
  (
    cd "$cwd"
    setsid env -i PATH="$(dirname "$NODE_BIN"):$PATH" HOME="$HOME" $(tr '\n' ' ' < "$envfile") "$NODE_BIN" "$entry" >> "$LOG_DIR/$name.log" 2>&1 &
    echo $! > "$PID_DIR/$name.pid"
  )
  log "arrancado $name (pid $(<"$PID_DIR/$name.pid"))"
}

wait_http() {
  local url=$1 label=$2 tries=${3:-120}
  for _ in $(seq 1 "$tries"); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then
      log "$label listo"
      return 0
    fi
    sleep 1
  done
  die "$label no respondio en $url; revisa $LOG_DIR"
}

assert_only_loopback_connections() {
  local name=$1 allowed_host=${2:-} pid offenders allowed=""
  pid="$(<"$PID_DIR/$name.pid")"
  if [[ -n "$allowed_host" ]]; then
    allowed="$(getent ahostsv4 "$allowed_host" | awk '{print $1":443"}' | sort -u | paste -sd'|' -)"
  fi
  offenders="$(ss -tnpH 2>/dev/null | awk -v p="pid=$pid," 'index($0,p) {print $5}' | rg -v '^(127\.0\.0\.1|\[::1\]|\[::ffff:127\.0\.0\.1\]):' || true)"
  if [[ -n "$allowed" ]]; then
    offenders="$(printf '%s\n' "$offenders" | rg -v "^(${allowed//./\\.})$" || true)"
  fi
  [[ -z "$offenders" ]] || die "$name tiene conexiones no locales: $offenders"
  log "$name solo conecta a loopback${allowed_host:+ (o a $allowed_host:443)}"
}

init_replica_set() {
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval '
    try { rs.status().ok } catch (e) {
      rs.initiate({_id: "rs0", members: [{_id: 0, host: "127.0.0.1:27017"}]})
    }
    while (!db.hello().isWritablePrimary) { sleep(500) }
  ' >/dev/null
}

start_infra() {
  "${COMPOSE[@]}" up -d --wait mongo redis floci
  init_replica_set
  "${COMPOSE[@]}" run --rm floci_buckets
}

reset_databases() {
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval '
    db.getSiblingDB("sdt_it").dropDatabase();
    db.getSiblingDB("sdt_images_it").dropDatabase();
    db.getSiblingDB("sdt_it").platform_settings.insertOne({
      _id: "platform",
      imagesIntentSweepIntervalMs: 3000
    });
    db.getSiblingDB("sdt_images_it").service_config.insertOne({
      _id: "runtime",
      moderationEnabled: false,
      signedUrlWindowSeconds: 15,
      signedUrlExpirySeconds: 30
    });
  ' >/dev/null
  "${COMPOSE[@]}" exec -T redis redis-cli FLUSHALL >/dev/null
  log "bases sdt_it y sdt_images_it reiniciadas; moderacion en modo desarrollo y platform_settings (barrido de intents cada 3 s) sembrados"
}

wait_outbox_drained() {
  local pending
  for _ in $(seq 1 30); do
    pending="$("${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval 'db.getSiblingDB("sdt_images_it").callback_outbox.countDocuments({deliveredAt: {$exists: false}})' | tr -d '[:space:]')"
    [[ "$pending" == "0" ]] && return 0
    sleep 2
  done
  die "la outbox de sdt_images no se vacio antes de la fase de callback perdido"
}

build_backend() {
  if [[ "$SKIP_BUILD" -eq 1 && -f "$BACKEND_DIR/dist/main.js" ]]; then return 0; fi
  log "compilando sdt_backend (dist esta en .gitignore)"
  (cd "$BACKEND_DIR" && pnpm build >/dev/null)
  if [[ ! -f "$REPO/sdt_images/dist/main.js" ]]; then
    log "compilando sdt_images"
    (cd "$REPO/sdt_images" && pnpm build >/dev/null)
  fi
}

build_frontend() {
  if [[ "$SKIP_BUILD_FRONTEND" -eq 1 && -f "$FRONTEND_DIR/.output/server/index.mjs" ]]; then
    log "reutilizando sdt_frontend/.output (--skip-build-frontend)"
    return 0
  fi
  log "compilando sdt_frontend con entorno vacio y sin su .env real (puede tardar)"
  : > "$BUILD_DOTENV"
  (cd "$FRONTEND_DIR" && env -i PATH="$(dirname "$NODE_BIN"):$PATH" HOME="$HOME" NODE_OPTIONS=--max-old-space-size=4096 \
    pnpm exec nuxt build --dotenv "$BUILD_DOTENV" > "$LOG_DIR/frontend-build.log" 2>&1) \
    || die "fallo la compilacion de sdt_frontend; revisa $LOG_DIR/frontend-build.log"
  [[ -f "$FRONTEND_DIR/.output/server/index.mjs" ]] || die "la compilacion no genero .output/server/index.mjs"
}

assert_frontend_build_clean() {
  local env_file="$FRONTEND_DIR/.env" line value leaked=0
  [[ -f "$env_file" ]] || return 0
  while IFS= read -r line; do
    value="${line#*=}"
    value="${value%\"}"
    value="${value#\"}"
    [[ "${line%%=*}" != "NODE_ENV" ]] || continue
    [[ "$value" =~ ^https?://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$) ]] && continue
    [[ "$value" =~ ^redis://(localhost|127\.0\.0\.1)(:[0-9]+)?(/[0-9]+)?$ ]] && continue
    [[ ${#value} -ge 12 ]] || continue
    if rg -qF -- "$value" "$FRONTEND_DIR/.output/server" "$FRONTEND_DIR/.output/public" 2>/dev/null; then
      leaked=1
    fi
  done < <(rg '^[A-Za-z_]+=.+' "$env_file")
  [[ "$leaked" -eq 0 ]] || die "valores del .env real de sdt_frontend aparecen en .output"
  log "build verificado: ningun valor sensible de sdt_frontend/.env aparece en .output (se ignoran NODE_ENV, URLs a localhost y valores de menos de 12 caracteres)"
}

start_nitro() {
  start_service nitro "$NITRO_CWD" "$NITRO_ENV" "$FRONTEND_DIR/.output/server/index.mjs"
  wait_http "$FRONTEND_URL_BASE/login" "frontend (Nitro)"
}

start_images() { start_service images "$IMAGES_CWD" "$1" "$REPO/sdt_images/dist/main.js"; wait_http "$IMAGES_URL_BASE/health" sdt_images; }

restart_images_with() {
  stop_service images
  start_images "$1"
}

run_phase() {
  local phase=$1
  RUN_DIR="$RUN_DIR" BE_URL="$BE_URL_BASE" IMAGES_URL="$IMAGES_URL_BASE" "$NODE_BIN" "$HERE/scenarios.mjs" "$phase" 2>&1 | tee -a "$LOG_DIR/scenarios.log"
  return "${PIPESTATUS[0]}"
}

serve() {
  if [[ -f "$SERVE_PID_FILE" ]] && kill -0 "$(<"$SERVE_PID_FILE")" 2>/dev/null; then
    die "ya hay un --serve en marcha (pid $(<"$SERVE_PID_FILE")); usa --stop"
  fi
  BE_TRUST_HOPS=1
  NITRO_TRUST_HOPS=1
  trap 'exit 143' TERM INT HUP
  trap cleanup EXIT
  mkdir -p "$PID_DIR"
  echo $$ > "$SERVE_PID_FILE"
  rm -f "$READY_FILE"
  generate_env
  resolve_node
  : > "$LOG_DIR/backend.log"
  : > "$LOG_DIR/images.log"
  : > "$LOG_DIR/nitro.log"
  start_infra
  reset_databases
  build_backend
  build_frontend
  assert_frontend_build_clean
  assert_local_target MONGO_URI "$(env_value "$IMAGES_ENV" MONGO_URI)"
  assert_local_target NUXT_REDIS_URL "$(env_value "$NITRO_ENV" NUXT_REDIS_URL)"
  preflight_backend_isolation
  start_images "$IMAGES_ENV"
  start_service backend "$BE_CWD" "$BE_ENV" "$BACKEND_DIR/dist/main.js"
  wait_http "$BE_URL_BASE/health" backend
  start_nitro
  assert_only_loopback_connections backend
  assert_only_loopback_connections images
  assert_only_loopback_connections nitro api.iconify.design
  date -u +%FT%TZ > "$READY_FILE"
  log "ENTORNO LISTO: frontend $FRONTEND_URL_BASE, backend $BE_URL_BASE, images $IMAGES_URL_BASE (usa --stop o una senal TERM para apagar)"
  while true; do sleep 1; done
}

main() {
  command -v docker >/dev/null || die "falta docker"
  command -v node >/dev/null || die "falta node"
  command -v pnpm >/dev/null || die "falta pnpm"
  command -v sd >/dev/null || die "falta sd"
  command -v rg >/dev/null || die "falta rg"
  command -v fd >/dev/null || die "falta fd"
  generate_env
  resolve_node
  : > "$LOG_DIR/scenarios.log"
  : > "$LOG_DIR/backend.log"
  : > "$LOG_DIR/images.log"
  start_infra
  reset_databases
  build_backend
  assert_local_target MONGO_URI "$(env_value "$IMAGES_ENV" MONGO_URI)"
  preflight_backend_isolation
  start_images "$IMAGES_ENV"
  start_service backend "$BE_CWD" "$BE_ENV" "$BACKEND_DIR/dist/main.js"
  wait_http "$BE_URL_BASE/health" backend
  assert_only_loopback_connections backend
  assert_only_loopback_connections images

  local rc=0
  run_phase main || rc=1

  wait_outbox_drained
  log "fase de callback perdido: sdt_images con CALLBACK_URL muerta"
  restart_images_with "$IMAGES_LOST_ENV"
  run_phase lost-upload || rc=1
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval \
    'db.getSiblingDB("sdt_images_it").callback_outbox.deleteMany({deliveredAt: {$exists: false}}).deletedCount' >/dev/null
  restart_images_with "$IMAGES_ENV"
  run_phase lost-verify || rc=1

  assert_only_loopback_connections backend
  log "logs en $LOG_DIR (backend.log, images.log, scenarios.log)"
  return "$rc"
}

case "$MODE" in
  stop) stop_everything ;;
  serve) serve ;;
  *) trap cleanup EXIT; main ;;
esac
