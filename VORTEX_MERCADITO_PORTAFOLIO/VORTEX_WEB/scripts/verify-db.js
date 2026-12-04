import { db, DB_PATH } from '../server/db.js';

const requiredTables = [
  'users',
  'web_sessions',
  'products',
  'suppliers',
  'activity_logs',
  'workspaces',
  'workspace_members',
  'messages',
  'chat_groups',
  'group_messages',
  'call_rooms',
  'call_participants',
  'call_signals',
];

try {
  const existing = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name),
  );
  const missing = requiredTables.filter(name => !existing.has(name));

  console.log(`Base de datos: ${DB_PATH}`);
  console.log(`Tablas comprobadas: ${requiredTables.length}`);

  if (missing.length) {
    console.error(`Faltan tablas: ${missing.join(', ')}`);
    process.exitCode = 1;
  } else {
    console.log('OK: esquema principal y videollamadas disponibles.');
  }
} catch (error) {
  console.error('No se pudo verificar la base de datos:', error.message);
  process.exitCode = 1;
} finally {
  db.close();
}
