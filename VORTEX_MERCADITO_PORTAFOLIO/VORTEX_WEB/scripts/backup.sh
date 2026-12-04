#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_DIR="${HOME}/VORTEX_WEB"
DATA_DIR="${PROJECT_DIR}/server/data"
DB_FILE="${DATA_DIR}/vortex.db"
BACKUP_ROOT="${HOME}/vortex-backups"
STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
DEST="${BACKUP_ROOT}/${STAMP}"

mkdir -p "$DEST"

if [[ -f "$DB_FILE" ]]; then
  sqlite3 "$DB_FILE" ".backup '${DEST}/vortex.db'"
else
  echo "No existe la base de datos todavía: $DB_FILE"
fi

if [[ -d "${DATA_DIR}/uploads" ]]; then
  tar -czf "${DEST}/uploads.tar.gz" -C "$DATA_DIR" uploads
fi

# Conserva 14 días de respaldos.
find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +14 -exec rm -rf -- {} +

echo "Respaldo creado en: $DEST"
