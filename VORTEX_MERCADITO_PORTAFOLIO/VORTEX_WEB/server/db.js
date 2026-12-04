import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Por defecto crea data/vortex.db junto al servidor. Para usar tu base original:
//   VORTEX_DB=/ruta/a/VORTEX_DATA_BASE_STABLE/data/vortex.db npm run server
export const DB_PATH = process.env.VORTEX_DB ? resolve(process.env.VORTEX_DB) : resolve(here, 'data', 'vortex.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

// Usa better-sqlite3 (Node 20+). Si no está instalado, usa node:sqlite (Node 22.13+).
let db;
try {
  const { default: Database } = await import('better-sqlite3');
  db = new Database(DB_PATH);
} catch (e) {
  if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e;
  const { DatabaseSync } = await import('node:sqlite');
  db = new DatabaseSync(DB_PATH);
}
export { db };
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');

// Tabla users idéntica a la de la app Java (no se modifica si ya existe).
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMIN','STANDARD_USER','INVITADO')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Nuevas tablas (solo las usa la web; la app Java las ignora)
CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id INTEGER NOT NULL REFERENCES users(id),
  recipient_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id, read_at);

CREATE TABLE IF NOT EXISTS message_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  stored_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_files_msg ON message_files(message_id);

CREATE TABLE IF NOT EXISTS ai_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stored_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Tablas funcionales de inventario y auditoría. No se eliminan datos existentes.
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
  min_stock INTEGER NOT NULL DEFAULT 0 CHECK(min_stock >= 0),
  unit_price REAL NOT NULL DEFAULT 0 CHECK(unit_price >= 0),
  supplier TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS chat_group_members (
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS group_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_group_messages ON group_messages(group_id, id);
CREATE TABLE IF NOT EXISTS group_message_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES group_messages(id) ON DELETE CASCADE,
  stored_name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(active, name);
CREATE INDEX IF NOT EXISTS idx_suppliers_active ON suppliers(active, name);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_logs(id DESC);
`);


// ---------- Espacios de trabajo (bases privadas y compartidas) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invite_code TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_role TEXT NOT NULL DEFAULT 'MEMBER' CHECK(member_role IN ('OWNER','MEMBER')),
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id,user_id)
);
`);

// Salas privadas de videollamada. Solo participan usuarios autenticados de la misma base.
db.exec(`
CREATE TABLE IF NOT EXISTS call_rooms (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','ENDED')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS call_participants (
  call_id TEXT NOT NULL REFERENCES call_rooms(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  left_at INTEGER,
  PRIMARY KEY(call_id,user_id)
);
CREATE TABLE IF NOT EXISTS call_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES call_rooms(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('offer','answer','ice')),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_call_rooms_workspace ON call_rooms(workspace_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_participants_seen ON call_participants(call_id,left_at,last_seen_at);
CREATE INDEX IF NOT EXISTS idx_call_signals_recipient ON call_signals(call_id,target_id,id);
`);

const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column);
if (!hasColumn('users', 'current_workspace_id')) {
  db.exec('ALTER TABLE users ADD COLUMN current_workspace_id INTEGER REFERENCES workspaces(id)');
}
if (!hasColumn('users', 'legacy_import_disabled')) {
  db.exec('ALTER TABLE users ADD COLUMN legacy_import_disabled INTEGER NOT NULL DEFAULT 0 CHECK(legacy_import_disabled IN (0,1))');
}
for (const table of ['products', 'suppliers', 'activity_logs']) {
  if (!hasColumn(table, 'workspace_id')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN workspace_id INTEGER REFERENCES workspaces(id)`);
  }
}
db.exec(`
CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);
CREATE INDEX IF NOT EXISTS idx_products_workspace ON products(workspace_id,active,name);
CREATE INDEX IF NOT EXISTS idx_suppliers_workspace ON suppliers(workspace_id,active,name);
CREATE INDEX IF NOT EXISTS idx_activity_workspace ON activity_logs(workspace_id,id DESC);
`);

// En una instalación existente, los registros antiguos se conservan en el
// espacio del primer administrador. Los demás usuarios reciben un espacio
// privado vacío hasta que alguien los invite a otro.
const existingUsers = db.prepare('SELECT id,username,role,current_workspace_id FROM users ORDER BY id').all();
const legacyOwner = existingUsers.find(u => u.role === 'ADMIN') || existingUsers[0];
let legacyWorkspaceId = null;
const makeCode = () => `VX-${randomBytes(8).toString('hex').toUpperCase()}`;
const createWorkspace = (owner, name) => {
  let code = makeCode();
  while (db.prepare('SELECT 1 FROM workspaces WHERE invite_code=?').get(code)) code = makeCode();
  const id = Number(db.prepare('INSERT INTO workspaces(name,owner_id,invite_code) VALUES(?,?,?)').run(name, owner.id, code).lastInsertRowid);
  db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,'OWNER')").run(id, owner.id);
  return id;
};
if (legacyOwner) {
  const old = db.prepare('SELECT id FROM workspaces WHERE owner_id=? ORDER BY id LIMIT 1').get(legacyOwner.id);
  legacyWorkspaceId = old?.id || createWorkspace(legacyOwner, 'Vortex Data Base');
}
for (const u of existingUsers) {
  let membership = db.prepare('SELECT w.id FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id WHERE m.user_id=? AND w.owner_id=? ORDER BY w.id LIMIT 1').get(u.id, u.id);
  let ownId = membership?.id;
  if (!ownId) ownId = u.id === legacyOwner?.id ? legacyWorkspaceId : createWorkspace(u, `Base de ${u.username}`);
  db.prepare('INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,?)').run(ownId, u.id, 'OWNER');
  if (!u.current_workspace_id) db.prepare('UPDATE users SET current_workspace_id=? WHERE id=?').run(ownId, u.id);
}
if (legacyWorkspaceId) {
  for (const table of ['products','suppliers','activity_logs']) {
    db.prepare(`UPDATE ${table} SET workspace_id=? WHERE workspace_id IS NULL`).run(legacyWorkspaceId);
  }
}

// El código de producto debe ser único dentro de cada base, no en todo VORTEX.
const productUniqueCode = db.prepare("PRAGMA index_list('products')").all().some(idx => {
  if (!idx.unique) return false;
  const cols = db.prepare(`PRAGMA index_info('${String(idx.name).replace(/'/g, "''")}')`).all().map(c => c.name);
  return cols.length === 1 && cols[0] === 'code';
});
if (productUniqueCode) {
  db.exec(`
    ALTER TABLE products RENAME TO products_before_workspace_unique;
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity >= 0),
      min_stock INTEGER NOT NULL DEFAULT 0 CHECK(min_stock >= 0),
      unit_price REAL NOT NULL DEFAULT 0 CHECK(unit_price >= 0),
      supplier TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
      UNIQUE(workspace_id,code)
    );
    INSERT INTO products(id,code,name,description,quantity,min_stock,unit_price,supplier,active,created_at,updated_at,workspace_id)
      SELECT id,code,name,description,quantity,min_stock,unit_price,supplier,active,created_at,updated_at,workspace_id
      FROM products_before_workspace_unique;
    DROP TABLE products_before_workspace_unique;
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_active ON products(active,name);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_products_workspace ON products(workspace_id,active,name);');
}
