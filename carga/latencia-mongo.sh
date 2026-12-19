#!/bin/bash
set -euo pipefail

contenedor="${CONTENEDOR:-sdt_mongo_carga}"

interfaz_del_host() {
  local indice
  indice=$(docker exec "$contenedor" cat /sys/class/net/eth0/iflink)
  ip -o link | awk -F': ' -v i="$indice" '$1 == i { sub(/@.*/, "", $2); print $2 }'
}

uso() {
  echo "uso: $0 aplicar <ms> | quitar | ver" >&2
  exit 2
}

[ $# -ge 1 ] || uso
veth=$(interfaz_del_host)
[ -n "$veth" ] || { echo "no encontré la interfaz de $contenedor" >&2; exit 1; }

case "$1" in
  aplicar)
    [[ "${2:-}" =~ ^[0-9]+(\.[0-9]+)?$ ]] || uso
    tc qdisc replace dev "$veth" root netem delay "${2}ms"
    echo "latencia agregada hacia $contenedor ($veth): ${2} ms"
    ;;
  quitar)
    tc qdisc del dev "$veth" root 2>/dev/null || true
    echo "sin latencia agregada hacia $contenedor ($veth)"
    ;;
  ver)
    tc qdisc show dev "$veth"
    ;;
  *)
    uso
    ;;
esac
