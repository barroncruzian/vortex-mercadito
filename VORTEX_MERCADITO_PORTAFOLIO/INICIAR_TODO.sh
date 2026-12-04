#!/usr/bin/env bash
# Enciende Vortex, Mercadito y sus túneles de Cloudflare, y los mantiene conectados:
#  - detecta la dirección nueva de cada túnel y se la pasa a Vortex y a Mercadito;
#  - vigila que todo siga vivo y, si algo se cae, lo reinicia con la dirección actualizada.
# Uso:  bash INICIAR_TODO.sh        (Ctrl + C detiene todo)
set -uo pipefail
umask 077

RAIZ="${VORTEX_RAIZ:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
VORTEX="$RAIZ/VORTEX_WEB"
TIENDA="$RAIZ/tienda"
ENVF="${VORTEX_ENV:-$HOME/.config/mercadito-vortex/env.sh}"
LOGS="${VORTEX_LOGS:-$HOME/vortex-logs}"
PUERTO_VORTEX=4173
PUERTO_TIENDA=5000
INTERVALO="${INTERVALO:-20}"
VERIFICAR="${VERIFICAR_URL_PUBLICA:-1}"
UMBRAL_TUNEL="${UMBRAL_TUNEL:-6}"        # revisiones SEGUIDAS con error 530 antes de reabrir un túnel
GRACIA_TUNEL="${GRACIA_TUNEL:-90}"       # segundos sin vigilar la dirección pública tras abrir un túnel
ESPERA_PUBLICA="${ESPERA_PUBLICA:-60}"   # segundos que se espera a que la dirección nueva responda
PROTOCOLO="${TUNEL_PROTOCOLO:-http2}"    # http2 funciona mejor que quic en redes que bloquean UDP

falla() { echo "ERROR: $*" >&2; exit 1; }
for c in cloudflared curl python3 node npm; do command -v "$c" >/dev/null || falla "Falta el programa '$c'."; done
[[ -d "$VORTEX/server" ]] || falla "No encuentro $VORTEX (usa VORTEX_RAIZ=/ruta bash INICIAR_TODO.sh)."
[[ -f "$TIENDA/app.py" ]] || falla "No encuentro $TIENDA/app.py."
[[ -f "$ENVF" ]] || falla "No existe $ENVF. Crea tus claves primero."
mkdir -p "$LOGS"; chmod 700 "$LOGS"

# shellcheck disable=SC1090
source "$ENVF"
[[ "$(printf %s "${VORTEX_DATA_KEY:-}" | base64 -d 2>/dev/null | wc -c)" -eq 32 ]] || falla "VORTEX_DATA_KEY falta o no es válida en $ENVF."
(( ${#SECRET_KEY} >= 32 )) 2>/dev/null || falla "SECRET_KEY falta o es corta en $ENVF (necesaria para Mercadito)."
(( ${#VORTEX_SHOP_SSO_SECRET} >= 32 )) 2>/dev/null || falla "VORTEX_SHOP_SSO_SECRET falta o es corto en $ENVF."

responde() { local c; c="$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://127.0.0.1:$1/" 2>/dev/null)"; [[ -n "$c" && "$c" != "000" ]]; }
if responde "$PUERTO_VORTEX" || responde "$PUERTO_TIENDA"; then
  falla "Ya hay algo funcionando en los puertos $PUERTO_VORTEX o $PUERTO_TIENDA. Cierra las terminales viejas de Vortex y Mercadito (Ctrl + C) y vuelve a intentar."
fi
if pgrep -x cloudflared >/dev/null 2>&1; then
  echo "AVISO: ya hay un cloudflared abierto en otra terminal. Ciérralo para no saturar el límite de Cloudflare."
fi

PID_VORTEX=""; PID_TIENDA=""; PID_TUN_V=""; PID_TUN_T=""; PID_STRIPE=""
T_TUN_V=0; T_TUN_T=0; AVISO_VERIF=0
URL_VORTEX=""; URL_TIENDA=""
SALIENDO=0

para() {
  local pid="${1:-}"; [[ -n "$pid" ]] || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
}
limpia() {
  (( SALIENDO )) && return; SALIENDO=1
  echo; echo "Deteniendo todo..."
  para "$PID_STRIPE"; para "$PID_VORTEX"; para "$PID_TIENDA"; para "$PID_TUN_V"; para "$PID_TUN_T"
  echo "Listo. Todo detenido."
  exit 0
}
trap limpia INT TERM HUP

# Inicia un túnel rápido. Deja la dirección en URL_VORTEX / URL_TIENDA y el proceso en PID_TUN_V / PID_TUN_T.
inicia_tunel() {
  local nombre="$1" puerto="$2" log="$LOGS/tunel-$1.log" intento=0 url pid espera
  while (( intento < 12 )); do
    : > "$log"
    setsid cloudflared tunnel --no-autoupdate --protocol "$PROTOCOLO" --url "http://127.0.0.1:$puerto" >> "$log" 2>&1 &
    pid=$!
    url=""
    for _ in $(seq 1 45); do
      url="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$log" | grep -v '^https://api\.' | head -1)"
      [[ -n "$url" ]] && break
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if [[ -n "$url" ]]; then
      if [[ "$nombre" == "vortex" ]]; then URL_VORTEX="$url"; PID_TUN_V="$pid"; T_TUN_V=$(date +%s); else URL_TIENDA="$url"; PID_TUN_T="$pid"; T_TUN_T=$(date +%s); fi
      return 0
    fi
    para "$pid"
    if grep -q '429' "$log"; then espera=60; echo "Cloudflare limitó las solicitudes (429). Reintento en ${espera}s..."; else espera=15; echo "No se obtuvo la dirección del túnel de $nombre. Reintento en ${espera}s..."; fi
    intento=$((intento+1)); sleep "$espera"
  done
  return 1
}

exporta_direcciones() {
  export VORTEX_SHOP_SSO_URL="$URL_TIENDA/sso/vortex"
  export PUBLIC_BASE_URL="$URL_TIENDA"
  # La sincronización de productos es de servidor a servidor: se queda local.
  export VORTEX_SHOP_SYNC_URL="http://127.0.0.1:$PUERTO_TIENDA/api/integrations/vortex/products"
}
inicia_tienda() {
  local act=""; [[ -f "$TIENDA/.venv/bin/activate" ]] && act="source '$TIENDA/.venv/bin/activate' && "
  setsid bash -c "cd '$TIENDA' && ${act}exec python3 app.py" >> "$LOGS/mercadito.log" 2>&1 &
  PID_TIENDA=$!
}
inicia_vortex() {
  setsid bash -c "cd '$VORTEX' && exec bash scripts/run-production.sh" >> "$LOGS/vortex.log" 2>&1 &
  PID_VORTEX=$!
}
espera_puerto() {
  local puerto="$1" pid="$2" max="$3" i
  for ((i=0; i<max; i++)); do
    responde "$puerto" && return 0
    kill -0 "$pid" 2>/dev/null || return 1
    sleep 1
  done
  return 1
}
guarda_direcciones() {
  { echo "Vortex:    $URL_VORTEX"; echo "Mercadito: $URL_TIENDA"; echo "Actualizado: $(date '+%Y-%m-%d %H:%M:%S')"; } > "$LOGS/direcciones.txt"
}
muestra() {
  echo
  echo "=============================================================="
  echo "  Vortex:     $URL_VORTEX"
  echo "  Mercadito:  $URL_TIENDA"
  echo "=============================================================="
  echo "  (También quedan en $LOGS/direcciones.txt)"
  echo
}
codigo_publico() {
  local c; c="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$1/" 2>/dev/null)"
  [[ -n "$c" ]] || c=000
  echo "${c:0:3}"
}
# Espera a que una dirección nueva responda (a veces tarda unos segundos en propagarse).
espera_publico() {
  [[ "$VERIFICAR" == "1" ]] || return 0
  local i c max=$(( ESPERA_PUBLICA / 5 ))
  for ((i=0; i<max; i++)); do
    c="$(codigo_publico "$1")"
    [[ "$c" != "000" && "$c" != "530" ]] && return 0
    sleep 5
  done
  return 1
}

echo "Iniciando... (puede tardar un minuto)"

# Stripe CLI (opcional): reenvía los avisos de pago a Mercadito y entrega el secreto del webhook.
# Requiere haber ejecutado una vez:  stripe login
if command -v stripe >/dev/null 2>&1 && [[ "${STRIPE_SECRET_KEY:-}" == sk_test_* ]]; then
  : > "$LOGS/stripe.log"
  setsid stripe listen --forward-to "http://127.0.0.1:$PUERTO_TIENDA/stripe/webhook" >> "$LOGS/stripe.log" 2>&1 &
  PID_STRIPE=$!
  SECRETO=""
  for _ in $(seq 1 30); do
    SECRETO="$(grep -oE 'whsec_[A-Za-z0-9]+' "$LOGS/stripe.log" | head -1)"
    [[ -n "$SECRETO" ]] && break
    kill -0 "$PID_STRIPE" 2>/dev/null || break
    sleep 1
  done
  if [[ -n "$SECRETO" ]]; then
    export STRIPE_WEBHOOK_SECRET="$SECRETO"
    echo "Stripe CLI activo: los pagos de prueba se confirmarán automáticamente."
  else
    para "$PID_STRIPE"; PID_STRIPE=""
    echo "AVISO: Stripe CLI no arrancó (¿falta ejecutar 'stripe login'?). Los pagos no se marcarán como pagados sin el webhook."
    echo "       Detalle en $LOGS/stripe.log"
  fi
elif [[ "${STRIPE_SECRET_KEY:-}" == sk_test_* ]]; then
  echo "AVISO: Stripe CLI no está instalado; los pagos no se marcarán como pagados sin el webhook."
fi

echo "1/4 Túnel de Mercadito..."; inicia_tunel tienda "$PUERTO_TIENDA" || { limpia; falla "No se pudo abrir el túnel de Mercadito."; }
exporta_direcciones
echo "2/4 Mercadito..."; inicia_tienda
espera_puerto "$PUERTO_TIENDA" "$PID_TIENDA" 60 || { echo "Revisa $LOGS/mercadito.log"; tail -n 15 "$LOGS/mercadito.log"; limpia; }
echo "3/4 Vortex (compila la interfaz, puede tardar)..."; inicia_vortex
espera_puerto "$PUERTO_VORTEX" "$PID_VORTEX" 180 || { echo "Revisa $LOGS/vortex.log"; tail -n 15 "$LOGS/vortex.log"; limpia; }
echo "4/4 Túnel de Vortex..."; inicia_tunel vortex "$PUERTO_VORTEX" || { limpia; falla "No se pudo abrir el túnel de Vortex."; }
echo "Comprobando que las direcciones ya responden..."
espera_publico "$URL_TIENDA" || echo "AVISO: la dirección de Mercadito aún no responde desde esta máquina. Puede tardar 1-2 minutos en propagarse; si el navegador no la encuentra, espera y recarga."
espera_publico "$URL_VORTEX" || echo "AVISO: la dirección de Vortex aún no responde desde esta máquina. Puede tardar 1-2 minutos en propagarse; si el navegador no la encuentra, espera y recarga."
guarda_direcciones; muestra
echo "Todo listo. Déjalo abierto; vigilo cada ${INTERVALO}s y reinicio lo que se caiga. Ctrl + C detiene todo."

F_T=0; F_V=0; F_TT=0; F_TV=0
while true; do
  sleep "$INTERVALO"
  cambio=0

  # --- Túnel de Mercadito: si cae, la dirección cambia y hay que reiniciar Vortex y Mercadito ---
  reabrir=0
  if ! kill -0 "$PID_TUN_T" 2>/dev/null; then reabrir=1
  elif [[ "$VERIFICAR" == "1" ]] && (( $(date +%s) - T_TUN_T > GRACIA_TUNEL )); then
    c="$(codigo_publico "$URL_TIENDA")"
    if [[ "$c" == "530" ]]; then F_TT=$((F_TT+1)); else F_TT=0; fi
    (( F_TT >= UMBRAL_TUNEL )) && reabrir=1
    if [[ "$c" == "000" && $AVISO_VERIF -eq 0 ]]; then
      AVISO_VERIF=1
      echo "[$(date +%H:%M:%S)] Nota: desde esta máquina no puedo comprobar la dirección pública (DNS o red). No reinicio nada por eso; sigo vigilando que el túnel esté vivo."
    fi
  fi
  if (( reabrir )); then
    echo "[$(date +%H:%M:%S)] El túnel de Mercadito se cayó. Abriendo uno nuevo..."
    para "$PID_TUN_T"
    if inicia_tunel tienda "$PUERTO_TIENDA"; then
      exporta_direcciones; para "$PID_TIENDA"; para "$PID_VORTEX"
      inicia_tienda; espera_puerto "$PUERTO_TIENDA" "$PID_TIENDA" 60
      inicia_vortex; espera_puerto "$PUERTO_VORTEX" "$PID_VORTEX" 180
      F_TT=0; F_T=0; F_V=0; cambio=1
    fi
  fi

  # --- Túnel de Vortex: solo cambia su dirección pública ---
  reabrir=0
  if ! kill -0 "$PID_TUN_V" 2>/dev/null; then reabrir=1
  elif [[ "$VERIFICAR" == "1" ]] && (( $(date +%s) - T_TUN_V > GRACIA_TUNEL )); then
    c="$(codigo_publico "$URL_VORTEX")"
    if [[ "$c" == "530" ]]; then F_TV=$((F_TV+1)); else F_TV=0; fi
    (( F_TV >= UMBRAL_TUNEL )) && reabrir=1
  fi
  if (( reabrir )); then
    echo "[$(date +%H:%M:%S)] El túnel de Vortex se cayó. Abriendo uno nuevo..."
    para "$PID_TUN_V"
    inicia_tunel vortex "$PUERTO_VORTEX" && { F_TV=0; cambio=1; }
  fi

  # --- Mercadito ---
  if ! kill -0 "$PID_TIENDA" 2>/dev/null || ! responde "$PUERTO_TIENDA"; then F_T=$((F_T+1)); else F_T=0; fi
  if (( F_T >= 2 )); then
    echo "[$(date +%H:%M:%S)] Mercadito dejó de responder. Reiniciándolo..."
    para "$PID_TIENDA"; exporta_direcciones; inicia_tienda; espera_puerto "$PUERTO_TIENDA" "$PID_TIENDA" 60; F_T=0
  fi

  # --- Vortex ---
  if ! kill -0 "$PID_VORTEX" 2>/dev/null || ! responde "$PUERTO_VORTEX"; then F_V=$((F_V+1)); else F_V=0; fi
  if (( F_V >= 2 )); then
    echo "[$(date +%H:%M:%S)] Vortex dejó de responder. Reiniciándolo..."
    para "$PID_VORTEX"; exporta_direcciones; inicia_vortex; espera_puerto "$PUERTO_VORTEX" "$PID_VORTEX" 180; F_V=0
  fi

  (( cambio )) && { guarda_direcciones; muestra; }
done
