#!/bin/bash
set -euo pipefail

salida="${1:?uso: $0 <archivo.csv>}"
intervalo="${INTERVALO:-5}"

echo "hora,contenedor,cpu_pct,mem_mb,load1,ram_disponible_mb" > "$salida"
while true; do
  hora=$(date -u +%H:%M:%S)
  load1=$(cut -d' ' -f1 /proc/loadavg)
  disponible=$(awk '/MemAvailable/{printf "%d", $2/1024}' /proc/meminfo)
  docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' |
    awk -F, -v h="$hora" -v l="$load1" -v d="$disponible" '{
      cpu = $2; sub(/%/, "", cpu)
      split($3, m, " / "); mem = m[1]
      if (mem ~ /GiB/) { sub(/GiB/, "", mem); mem = mem * 1024 } else { sub(/MiB/, "", mem) }
      printf "%s,%s,%s,%d,%s,%s\n", h, $1, cpu, mem, l, d
    }' >> "$salida"
  sleep "$intervalo"
done
