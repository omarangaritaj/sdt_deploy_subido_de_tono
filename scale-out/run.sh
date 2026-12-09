#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKTREES="$(cd "$HERE/../.." && pwd)"
RUN_DIR="${RUN_DIR:-$HERE/.run}"
LOG_DIR="$RUN_DIR/logs"
PID_DIR="$RUN_DIR/pids"
BE_ENV="$RUN_DIR/be.env"
SO_MONGO_PORT="${SO_MONGO_PORT:-27028}"
SO_REDIS_PORT="${SO_REDIS_PORT:-6390}"
SO_BACKEND_PORT_1="${SO_BACKEND_PORT_1:-3300}"
SO_BACKEND_PORT_2="${SO_BACKEND_PORT_2:-3301}"
MONGO_DB="sdt_so"
COMPOSE=(docker compose -p sdt-so -f "$HERE/docker-compose.yml")
KEEP=0
FORCE_BUILD=0

export SO_MONGO_PORT SO_REDIS_PORT

if [[ -z "${BACKEND_DIR:-}" ]]; then
  if [[ -d "$WORKTREES/sdt_backend-scale-out" ]]; then
    BACKEND_DIR="$WORKTREES/sdt_backend-scale-out"
  else
    BACKEND_DIR="$WORKTREES/sdt_backend"
  fi
fi

for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --build) FORCE_BUILD=1 ;;
    *) echo "opcion desconocida: $arg" >&2; exit 64 ;;
  esac
done

log() { printf '[so] %s\n' "$*"; }
die() { printf '[so] ERROR: %s\n' "$*" >&2; exit 1; }

hex() { openssl rand -hex "$1"; }

stop_service() {
  local pidfile=$1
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
}

teardown() {
  set +e
  stop_service "$PID_DIR/replica-1.pid"
  stop_service "$PID_DIR/replica-2.pid"
  if [[ "$KEEP" -eq 1 ]]; then
    log "dejado en marcha (--keep): replicas $SO_BACKEND_PORT_1 y $SO_BACKEND_PORT_2 detenidas, infraestructura viva en Mongo $SO_MONGO_PORT y Redis $SO_REDIS_PORT"
  else
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
    log "infraestructura y volumen eliminados"
  fi
}

cleanup() {
  local code=$?
  teardown
  exit "$code"
}

resolve_node() {
  local bin=""
  if command -v asdf >/dev/null 2>&1; then
    bin="$(cd "$BACKEND_DIR" && asdf which node 2>/dev/null || true)"
  fi
  bin="${bin:-$(command -v node)}"
  [[ "$("$bin" -p 'process.versions.node.split(".")[0]')" == "26" ]] || die "se requiere Node 26, encontrado $("$bin" -v) en $bin"
  NODE_BIN="$bin"
  NODE_PATH_DIR="$(dirname "$NODE_BIN")"
  log "usando Node $("$NODE_BIN" -v)"
}

start_infra() {
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  log "levantando Mongo:$SO_MONGO_PORT y Redis:$SO_REDIS_PORT (proyecto sdt-so)"
  "${COMPOSE[@]}" up -d --wait mongo redis
  init_replica_set
}

init_replica_set() {
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval '
    try { rs.status().ok } catch (e) {
      rs.initiate({_id: "rs0", members: [{_id: 0, host: "127.0.0.1:27017"}]})
    }
    while (!db.hello().isWritablePrimary) { sleep(500) }
  ' >/dev/null
  log "replica set rs0 de un nodo listo"
}

seed_platform_settings() {
  "${COMPOSE[@]}" exec -T mongo mongosh --quiet --eval '
    db.getSiblingDB("'"$MONGO_DB"'").platform_settings.updateOne(
      { _id: "platform" },
      { $set: { imagesIntentSweepIntervalMs: 3000 } },
      { upsert: true }
    );
  ' >/dev/null
  log "platform_settings sembrado en $MONGO_DB: imagesIntentSweepIntervalMs=3000"
}

build_backend() {
  if [[ "$FORCE_BUILD" -eq 0 && -f "$BACKEND_DIR/dist/main.js" ]]; then
    log "dist existente en $BACKEND_DIR (usa --build para recompilar)"
    return 0
  fi
  log "compilando el backend"
  (cd "$BACKEND_DIR" && PATH="$NODE_PATH_DIR:$PATH" pnpm build)
}

write_backend_env() {
  umask 077
  cat > "$BE_ENV" <<ENVEOF
NODE_ENV=development
FRONTEND_URL=http://localhost:3101
COOKIE_DOMAIN=localhost
MONGODB_URI=mongodb://127.0.0.1:$SO_MONGO_PORT/$MONGO_DB?directConnection=true
REDIS_URL=redis://127.0.0.1:$SO_REDIS_PORT/0
IMAGES_URL=http://localhost:3102
JWT_ACCESS_SECRET=$(hex 64)
JWT_REFRESH_SECRET=$(hex 64)
JWT_2FA_SECRET=$(hex 64)
TWO_FACTOR_ENCRYPTION_KEY=$(hex 32)
FIELD_ENCRYPTION_KEYS=v1:$(hex 32)
FIELD_ENCRYPTION_ACTIVE_KEY=v1
FIELD_BLIND_INDEX_KEY=$(hex 32)
COOKIE_SECRET=$(hex 32)
CSRF_SECRET=$(hex 32)
TICKET_ISSUER_SECRET=$(hex 32)
CALLBACK_SECRET=$(hex 32)
IMAGES_URL_WINDOW_SECONDS=15
IMAGES_TIMEOUT_MS=5000
TRUST_PROXY_HOPS=0
PUBLIC_API_URL=http://localhost:$SO_BACKEND_PORT_1/api/v1
ENVEOF
}

start_replica() {
  local name=$1 port=$2 cwd="$RUN_DIR/cwd-$1"
  rm -rf "$cwd"
  mkdir -p "$cwd"
  (
    cd "$cwd"
    setsid env -i PATH="$NODE_PATH_DIR:$PATH" HOME="$HOME" $(tr '\n' ' ' < "$BE_ENV") PORT="$port" "$NODE_BIN" "$BACKEND_DIR/dist/main.js" >> "$LOG_DIR/$name.log" 2>&1 &
    echo $! > "$PID_DIR/$name.pid"
  )
  log "arrancada $name en el puerto $port (pid $(<"$PID_DIR/$name.pid"))"
}

wait_http() {
  local url=$1 label=$2
  for _ in $(seq 1 120); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then
      log "$label lista"
      return 0
    fi
    sleep 1
  done
  die "$label no respondio en $url; revisa $LOG_DIR"
}

main() {
  command -v docker >/dev/null || die "falta docker"
  command -v node >/dev/null || die "falta node"
  command -v pnpm >/dev/null || die "falta pnpm"
  command -v openssl >/dev/null || die "falta openssl"
  [[ -d "$BACKEND_DIR" ]] || die "no existe BACKEND_DIR=$BACKEND_DIR"
  mkdir -p "$LOG_DIR" "$PID_DIR"
  : > "$LOG_DIR/replica-1.log"
  : > "$LOG_DIR/replica-2.log"
  : > "$LOG_DIR/verify.log"
  trap cleanup EXIT
  trap 'exit 143' TERM INT HUP

  resolve_node
  start_infra
  seed_platform_settings
  build_backend
  write_backend_env
  start_replica replica-1 "$SO_BACKEND_PORT_1"
  start_replica replica-2 "$SO_BACKEND_PORT_2"
  wait_http "http://localhost:$SO_BACKEND_PORT_1/api/v1/health" "replica 1"
  wait_http "http://localhost:$SO_BACKEND_PORT_2/api/v1/health" "replica 2"

  local rc=0
  BACKEND_DIR="$BACKEND_DIR" \
  REPLICA_1_URL="http://localhost:$SO_BACKEND_PORT_1" \
  REPLICA_2_URL="http://localhost:$SO_BACKEND_PORT_2" \
  MONGO_URI="mongodb://127.0.0.1:$SO_MONGO_PORT/$MONGO_DB?directConnection=true" \
  FRONTEND_ORIGIN="http://localhost:3101" \
    "$NODE_BIN" "$HERE/verify.mjs" 2>&1 | tee "$LOG_DIR/verify.log" || rc=${PIPESTATUS[0]}
  log "logs en $LOG_DIR"
  return "$rc"
}

main
