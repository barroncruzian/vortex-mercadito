#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."

export COOKIE_SECURE=1
export NODE_ENV=production
export MAX_UPLOAD_MB="${MAX_UPLOAD_MB:-100}"

# Recompila siempre la interfaz para que "vite preview" no muestre una versión vieja.
npm run build

npm run server &
API_PID=$!

cleanup() {
  kill "$API_PID" 2>/dev/null || true
  wait "$API_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

npm run preview -- --host 127.0.0.1 --port 4173 --strictPort &
WEB_PID=$!

cleanup_all() {
  kill "$WEB_PID" "$API_PID" 2>/dev/null || true
  wait "$WEB_PID" "$API_PID" 2>/dev/null || true
}
trap cleanup_all EXIT INT TERM

wait -n "$API_PID" "$WEB_PID"
exit $?
