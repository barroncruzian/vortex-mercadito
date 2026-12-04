#!/usr/bin/env bash
# Guarda en tu archivo de claves los datos del servidor TURN (relevo) para las videollamadas con datos móviles.
# Acepta lo que muestra Metered en "Show ICE Servers Array" tal cual (pegado completo).
# Uso:  bash CONFIGURAR_TURN.sh
set -Eeuo pipefail
CONFIG="${VORTEX_ENV:-$HOME/.config/mercadito-vortex/env.sh}"
mkdir -p "$(dirname "$CONFIG")"; touch "$CONFIG"; chmod 600 "$CONFIG"

echo "En Metered: Credentials > Get credential > Show ICE Servers Array > copia TODO el texto."
echo "Pégalo aquí. Cuando termine, presiona Enter en una línea vacía:"
TEXTO=""
while IFS= read -r line; do
  if [[ -z "${line// }" ]]; then
    printf '%s' "$TEXTO" | grep -qE 'turns?:' && break
    continue
  fi
  TEXTO+="$line"$'\n'
done

# Direcciones turn:/turns: (se ignoran las stun:), sin repetir y en orden.
mapfile -t LISTA < <(printf '%s' "$TEXTO" | grep -oE 'turns?:[A-Za-z0-9._-]+(:[0-9]+)?(\?transport=(tcp|udp))?' | awk '!seen[$0]++')
[[ ${#LISTA[@]} -gt 0 ]] || { echo "No encontré direcciones turn: ni turns: en lo que pegaste. No se cambió nada."; exit 1; }
URLS="$(IFS=,; echo "${LISTA[*]}")"

# Usuario y contraseña: se toman del texto si vienen ("username" / "credential"); si no, se piden.
USUARIO="$(printf '%s' "$TEXTO" | grep -oE '"?username"?[[:space:]]*:[[:space:]]*"[^"]+"' | head -1 | sed -E 's/.*:[[:space:]]*"([^"]+)"/\1/' || true)"
CRED="$(printf '%s' "$TEXTO" | grep -oE '"?credential"?[[:space:]]*:[[:space:]]*"[^"]+"' | head -1 | sed -E 's/.*:[[:space:]]*"([^"]+)"/\1/' || true)"
[[ -n "$USUARIO" ]] || read -rp "Usuario (username): " USUARIO
[[ -n "$CRED" ]] || { read -rsp "Contraseña/credencial (no se verá al escribir): " CRED; echo; }
[[ -n "$USUARIO" && -n "$CRED" ]] || { echo "Falta usuario o contraseña. No se cambió nada."; exit 1; }
[[ "$USUARIO$CRED$URLS" != *"'"* ]] || { echo "Los datos no deben contener comillas simples. No se cambió nada."; exit 1; }

cp "$CONFIG" "$CONFIG.respaldo"
sed -i '/^[[:space:]]*export VORTEX_TURN_\(URLS\|USERNAME\|CREDENTIAL\)=/d' "$CONFIG"
{
  printf "\nexport VORTEX_TURN_URLS='%s'\n" "$URLS"
  printf "export VORTEX_TURN_USERNAME='%s'\n" "$USUARIO"
  printf "export VORTEX_TURN_CREDENTIAL='%s'\n" "$CRED"
} >> "$CONFIG"
bash -n "$CONFIG"
echo
echo "Listo. Direcciones guardadas (${#LISTA[@]}):"
printf '  %s\n' "${LISTA[@]}"
echo "Usuario: $USUARIO   (la contraseña quedó guardada, no se muestra)"
echo "Ahora reinicia Vortex (Ctrl + C y vuelve a ejecutar run-production.sh)."
