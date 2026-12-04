#!/usr/bin/env bash
# Ejecuta las pruebas de integración: una instancia LIMPIA de la API (base temporal) por archivo.
# Uso:  bash tests/run.sh            (requiere haber ejecutado `npm install` en VORTEX_WEB)
# Opcional: TEST_PORT=3911  NODE_TEST_FLAGS="--import ./preload.mjs"
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PORT="${TEST_PORT:-3911}"
TMP="$(mktemp -d)"
SPID=""
cleanup() { [[ -n "$SPID" ]] && kill "$SPID" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT

fallo=0
for t in tests/*.test.mjs; do
  echo "=== $(basename "$t")"
  rm -f "$TMP"/t.db*
  export VORTEX_DB="$TMP/t.db" PORT API_BASE="http://127.0.0.1:$PORT/api"
  VORTEX_DATA_KEY="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))")"; export VORTEX_DATA_KEY
  # shellcheck disable=SC2086
  (cd VORTEX_WEB && exec node ${NODE_TEST_FLAGS:-} server/index.js > "$TMP/servidor.log" 2>&1) &
  SPID=$!
  for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$PORT/api/session" && break; sleep 0.5; done
  node "$t" || fallo=1
  kill "$SPID" 2>/dev/null; wait "$SPID" 2>/dev/null; SPID=""
done
echo
[[ $fallo -eq 0 ]] && echo "TODAS LAS PRUEBAS PASARON" || { echo "HAY PRUEBAS QUE FALLARON (revisa la salida)"; exit 1; }
