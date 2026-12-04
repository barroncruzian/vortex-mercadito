#!/usr/bin/env bash
# Le dice a Vortex y a Mercadito cuál es la dirección PÚBLICA de la tienda (la del túnel de Cloudflare),
# para que el botón "Abrir Mercadito" funcione desde otros equipos.
# Uso:  bash CONFIGURAR_TIENDA_PUBLICA.sh
set -Eeuo pipefail
CONFIG="${VORTEX_ENV:-$HOME/.config/mercadito-vortex/env.sh}"
mkdir -p "$(dirname "$CONFIG")"; touch "$CONFIG"; chmod 600 "$CONFIG"

echo "Pega la dirección del túnel de MERCADITO (la del puerto 5000), por ejemplo https://algo.trycloudflare.com"
read -rp "Dirección: " URL
URL="${URL%/}"
if [[ ! "$URL" =~ ^https://[A-Za-z0-9.-]+$ ]]; then
  echo "Debe empezar con https:// y no llevar nada después del dominio (sin / ni rutas). No se cambió nada."; exit 1
fi

cp "$CONFIG" "$CONFIG.respaldo"
sed -i '/^[[:space:]]*export \(VORTEX_SHOP_SSO_URL\|VORTEX_SHOP_SYNC_URL\|PUBLIC_BASE_URL\)=/d' "$CONFIG"
{
  printf "export VORTEX_SHOP_SSO_URL='%s/sso/vortex'\n" "$URL"
  # La sincronización de productos va de servidor a servidor: se queda LOCAL para que no dependa del túnel.
  printf "export VORTEX_SHOP_SYNC_URL='http://127.0.0.1:5000/api/integrations/vortex/products'\n"
  printf "export PUBLIC_BASE_URL='%s'\n" "$URL"
} >> "$CONFIG"
bash -n "$CONFIG"

echo
echo "Listo. Guardado:"
echo "  Botón 'Abrir Mercadito' -> $URL/sso/vortex"
echo "  Sincronización de productos -> local (127.0.0.1:5000)"
echo "Ahora REINICIA Vortex y Mercadito (Ctrl + C en cada terminal y vuelve a iniciarlos)."
