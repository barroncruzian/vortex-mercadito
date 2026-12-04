#!/usr/bin/env bash
# Guarda las claves de Stripe de Mercadito en tu archivo de claves (~/.config/mercadito-vortex/env.sh).
# Las claves se piden con la pantalla oculta y no se muestran ni se guardan en ningún otro lugar.
# Uso:  bash CONFIGURAR_STRIPE.sh
set -Eeuo pipefail
CONFIG="${VORTEX_ENV:-$HOME/.config/mercadito-vortex/env.sh}"
mkdir -p "$(dirname "$CONFIG")"; touch "$CONFIG"; chmod 600 "$CONFIG"

echo "Necesitas las claves de MODO DE PRUEBA de tu cuenta de Stripe (empiezan con sk_test_)."
echo "En el panel de Stripe: activa 'Modo de prueba' > Desarrolladores > Claves de API."
echo
read -rsp "Clave secreta (sk_test_...): " SK; echo
if [[ ! "$SK" =~ ^(sk|rk)_(test|live)_[A-Za-z0-9]+$ ]]; then
  echo "Esa clave no tiene el formato de Stripe (sk_test_... o sk_live_...). No se cambió nada."; exit 1
fi
if [[ "$SK" == *_live_* ]]; then
  echo
  echo "ATENCIÓN: es una clave de PRODUCCIÓN (cobros reales). Para la presentación se recomienda sk_test_."
  read -rp "Escribe COBRAR para continuar con la clave real, o Enter para cancelar: " C
  [[ "$C" == "COBRAR" ]] || { echo "Cancelado. No se cambió nada."; exit 1; }
fi

echo
echo "Secreto del webhook (whsec_...). Mercadito lo necesita para confirmar los pagos."
read -rsp "Pégalo o presiona Enter para dejarlo para después: " WH; echo
if [[ -n "$WH" && ! "$WH" =~ ^whsec_[A-Za-z0-9]+$ ]]; then
  echo "El secreto del webhook debe empezar con whsec_. No se cambió nada."; exit 1
fi

read -rp "Dirección pública de Mercadito (https://...trycloudflare.com) o Enter para omitir: " URL
URL="${URL%/}"
if [[ -n "$URL" && ! "$URL" =~ ^https://[A-Za-z0-9.-]+$ ]]; then
  echo "La dirección debe empezar con https:// y no llevar nada después del dominio. No se cambió nada."; exit 1
fi

cp "$CONFIG" "$CONFIG.respaldo"
sed -i '/^[[:space:]]*export \(STRIPE_SECRET_KEY\|STRIPE_WEBHOOK_SECRET\)=/d' "$CONFIG"
{
  printf "\nexport STRIPE_SECRET_KEY='%s'\n" "$SK"
  [[ -n "$WH" ]] && printf "export STRIPE_WEBHOOK_SECRET='%s'\n" "$WH"
  true
} >> "$CONFIG"
if [[ -n "$URL" ]]; then
  sed -i '/^[[:space:]]*export PUBLIC_BASE_URL=/d' "$CONFIG"
  printf "export PUBLIC_BASE_URL='%s'\n" "$URL" >> "$CONFIG"
fi
bash -n "$CONFIG"

echo
echo "Listo. Guardado en $CONFIG"
echo "  Clave secreta: ${SK:0:8}… (modo: $([[ "$SK" == *_test_* ]] && echo PRUEBA || echo PRODUCCIÓN))"
echo "  Webhook:       $([[ -n "$WH" ]] && echo configurado || echo 'pendiente (los pagos no se marcarán como pagados sin él)')"
echo "  Dirección:     ${URL:-'sin cambios'}"
echo "Reinicia Mercadito (Ctrl + C y vuelve a ejecutar python3 app.py) para que use las claves."
