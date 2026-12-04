#!/usr/bin/env bash
# Testes de saturação: roda os mesmos planos contra os dois servidores, um de
# cada vez, com e sem o controle de admissão.
#   A) moderado, sem controle      -> referência
#   B) saturado, sem controle      -> a fila cresce sem limite
#   C) saturado, com controle      -> excesso recusado com 503
#   D) saturado, com controle + clientes respeitando Retry-After
# Uso: bash saturacao.sh [go|node|ambos]
set -euo pipefail
cd "$(dirname "$0")"
ROOT=..
OUT=$ROOT/results/saturacao
WHICH=${1:-ambos}

wait_ready() {
  for _ in $(seq 1 120); do
    curl -s "localhost:$1/status" >/dev/null && return 0
    sleep 1
  done
  echo "servidor na porta $1 não respondeu" >&2
  return 1
}

run_server() { # nome porta controle(on|off) -> inicia o servidor em segundo plano
  local name=$1 port=$2 ctrl=$3
  if [ "$name" = go ]; then
    local flag=-control=true; [ "$ctrl" = off ] && flag=-control=false
    (cd $ROOT/server-go && exec ./bin/server.exe -addr ":$port" $flag) > "$OUT/$name-servidor-$ctrl.log" 2>&1 &
  else
    local flag=""; [ "$ctrl" = off ] && flag=--no-control
    (cd $ROOT/server-node && exec node server.js --port "$port" $flag) > "$OUT/$name-servidor-$ctrl.log" 2>&1 &
  fi
  SERVER_PID=$!
  wait_ready "$port"
}

stop_server() {
  kill "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
  sleep 2
}

SERVER_PID=""
# Garante que nenhum servidor fique rodando se um teste falhar no meio.
trap '[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null' EXIT
mkdir -p "$OUT"
for name in go node; do
  [ "$WHICH" != ambos ] && [ "$WHICH" != "$name" ] && continue
  port=8081; [ "$name" = node ] && port=8082
  url=http://localhost:$port

  run_server $name $port off
  node run.js --plan planos/moderado.json --url $url --out "$OUT/$name-A-moderado-sem-controle"
  node run.js --plan planos/saturado.json --url $url --out "$OUT/$name-B-saturado-sem-controle"
  stop_server

  run_server $name $port on
  node run.js --plan planos/saturado.json --url $url --out "$OUT/$name-C-saturado-com-controle"
  node run.js --plan planos/saturado.json --url $url --out "$OUT/$name-D-saturado-controle-retry" --retry
  stop_server
done
echo "resultados em $OUT"
