import http from 'node:http';
import { mkdirSync, createWriteStream, createReadStream, existsSync, statSync, unlinkSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { extractText, extOf, AI_EXT } from './extract.js';
import { join, dirname } from 'node:path';
import { randomBytes, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { db, DB_PATH } from './db.js';
import { hashPassword, newSalt, verifyPassword, createSession, destroySession, userFromToken, cookieOpts, loginBlocked, loginFailed, loginOk } from './auth.js';

const PORT = Number(process.env.PORT || 3001);
const OLLAMA = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
const ROLES = ['ADMIN', 'STANDARD_USER', 'INVITADO'];
const UPLOAD_DIR = join(dirname(DB_PATH), 'uploads');
mkdirSync(UPLOAD_DIR, { recursive: true });
db.exec(`CREATE TABLE IF NOT EXISTS ai_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  file_name TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_user ON ai_messages(user_id, id);
CREATE TABLE IF NOT EXISTS web_presence_sessions (
  token_hash TEXT PRIMARY KEY REFERENCES web_sessions(token_hash) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_web_presence_user ON web_presence_sessions(user_id,last_seen_at);`);
// Límites configurables por variables de entorno
const MAX_UPLOAD_MB = Math.max(1, Math.min(Number(process.env.MAX_UPLOAD_MB) || 100, 1024));          // tamaño máximo por archivo (por defecto 100 MB)
const MAX_UPLOAD = Math.max(1, Math.min(MAX_UPLOAD_MB, 1024)) * 1024 * 1024;
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX || 8192);               // memoria de contexto del modelo
const MAX_DOC_CHARS = Number(process.env.AI_DOC_CHARS || 24000);          // texto de documentos que se le da a la IA por consulta
// qwen3 razona antes de contestar por defecto (muy lento en CPU); con think:false responde directo.
const noThink = (model) => (/^qwen3/i.test(model) ? { think: false } : {});

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m), forbidden = (m = 'Sin permiso') => new HttpError(403, m), notFound = (m = 'No encontrado') => new HttpError(404, m);

const routes = [];
const route = (method, path, handler, { auth = true, raw = false } = {}) => {
  const keys = []; const rx = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, rx, keys, handler, auth, raw });
};

const readJson = (req) => new Promise((ok, fail) => {
  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > 1_000_000) { fail(new HttpError(413, 'Cuerpo demasiado grande')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { fail(bad('JSON inválido')); } });
});
const send = (res, status, data, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(JSON.stringify(data)); };
const cookieToken = (req) => /(?:^|;\s*)vortex_sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
const str = (v, max, name) => { if (typeof v !== 'string' || !v.trim()) throw bad(`${name} es obligatorio`); if (v.length > max) throw bad(`${name} demasiado largo`); return v.trim(); };
const number = (v, name, min = 0) => { const n = Number(v); if (!Number.isFinite(n) || n < min) throw bad(`${name} debe ser un número válido mayor o igual a ${min}`); return n; };
const wholeNumber = (v, name) => { const n=number(v,name); if(!Number.isSafeInteger(n)) throw bad(`${name} debe ser un número entero`); return n; };
const logActivity = (user, action, detail = '') => {
  const wid = user?.id ? db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(user.id)?.current_workspace_id ?? null : null;
  return db.prepare('INSERT INTO activity_logs(user_id,username,action,detail,workspace_id) VALUES(?,?,?,?,?)')
    .run(user?.id ?? null, user?.username ?? 'sistema', action, String(detail).slice(0,500), wid);
};
const makeInviteCode = () => `VX-${randomBytes(8).toString('hex').toUpperCase()}`;
function createPersonalWorkspace(userId, username) {
  const exists = db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(userId);
  if (exists?.current_workspace_id) {
    const isMember = db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').get(exists.current_workspace_id, userId);
    if (isMember) return exists.current_workspace_id;
  }
  const own = db.prepare('SELECT id FROM workspaces WHERE owner_id=? ORDER BY id LIMIT 1').get(userId);
  if (own) {
    db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,'OWNER')").run(own.id, userId);
    db.prepare('UPDATE users SET current_workspace_id=? WHERE id=?').run(own.id, userId);
    return own.id;
  }
  let code = makeInviteCode();
  while (db.prepare('SELECT 1 FROM workspaces WHERE invite_code=?').get(code)) code = makeInviteCode();
  const tx = db.transaction ? db.transaction(() => {
    const id = Number(db.prepare('INSERT INTO workspaces(name,owner_id,invite_code) VALUES(?,?,?)').run(`Base de ${username}`, userId, code).lastInsertRowid);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,'OWNER')").run(id, userId);
    db.prepare('UPDATE users SET current_workspace_id=? WHERE id=?').run(id, userId);
    return id;
  }) : null;
  if (tx) return tx();
  const id = Number(db.prepare('INSERT INTO workspaces(name,owner_id,invite_code) VALUES(?,?,?)').run(`Base de ${username}`, userId, code).lastInsertRowid);
  db.prepare("INSERT INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,'OWNER')").run(id, userId);
  db.prepare('UPDATE users SET current_workspace_id=? WHERE id=?').run(id, userId);
  return id;
}
const adminOnly = (ctx) => { if (ctx.user?.role !== 'ADMIN') throw forbidden('Solo un administrador puede realizar esta operación'); };
// Administrador de SU base: dueño (OWNER) del espacio de trabajo activo. No es administrador global:
// solo ve lo que pertenece a su propia base, nunca cuentas ni datos de otras bases.
const baseOwnerOf = (workspaceId, userId) => !!(workspaceId && db.prepare("SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=? AND member_role='OWNER'").get(workspaceId, userId));
const baseAdminOnly = (ctx) => { if (ctx.user?.role !== 'ADMIN' && !baseOwnerOf(ctx.workspaceId, ctx.user?.id)) throw forbidden('Solo el administrador de esta base puede realizar esta operación'); };
// Administrador global o dueño de la base activa: gestiona vendedores y publicaciones de SU base.
const isBaseAdmin = (ctx) => ctx.user?.role === 'ADMIN' || baseOwnerOf(ctx.workspaceId, ctx.user?.id);
const withBase = (u) => {
  if (!u) return u;
  const w = db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(u.id)?.current_workspace_id;
  return { ...u, baseAdmin: baseOwnerOf(w, u.id) };
};
route('GET', '/api/session', (req, res, ctx) => {
  const n = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  return { user: withBase(ctx.user), needsSetup: n === 0 };
}, { auth: false });
route('GET', '/api/workspace', (req, res, ctx) => {
  const currentId = ctx.workspaceId;
  const current = db.prepare(`SELECT w.id,w.name,w.owner_id,w.invite_code,u.username AS owner_name,
    (SELECT COUNT(*) FROM workspace_members m WHERE m.workspace_id=w.id) AS member_count
    FROM workspaces w JOIN users u ON u.id=w.owner_id WHERE w.id=?`).get(currentId);
  if (!current) throw notFound('No se encontró la base de datos activa');
  const workspaces = db.prepare(`SELECT w.id,w.name,w.owner_id,u.username AS owner_name,
    CASE WHEN w.owner_id=? THEN 1 ELSE 0 END AS is_owner
    FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN users u ON u.id=w.owner_id
    WHERE m.user_id=? ORDER BY is_owner DESC,w.name`).all(ctx.user.id, ctx.user.id);
  const importPrefs = db.prepare('SELECT legacy_import_disabled FROM users WHERE id=?').get(ctx.user.id);
  return {
    current: { id: current.id, name: current.name, ownerId: current.owner_id, ownerName: current.owner_name,
      isOwner: current.owner_id === ctx.user.id, inviteCode: current.owner_id === ctx.user.id ? current.invite_code : null,
      memberCount: current.member_count },
    allowLegacyImport: !importPrefs?.legacy_import_disabled,
    workspaces
  };
});

route('POST', '/api/workspace/invite/rotate', (req, res, ctx) => {
  const w = db.prepare('SELECT id,owner_id FROM workspaces WHERE id=?').get(ctx.workspaceId);
  if (!w) throw notFound('Base de datos no encontrada');
  if (w.owner_id !== ctx.user.id) throw forbidden('Solo el propietario puede generar un nuevo código');
  let code = makeInviteCode();
  while (db.prepare('SELECT 1 FROM workspaces WHERE invite_code=?').get(code)) code = makeInviteCode();
  db.prepare('UPDATE workspaces SET invite_code=? WHERE id=?').run(code, w.id);
  logActivity(ctx.user, 'CÓDIGO DE INVITACIÓN RENOVADO', `Base ${w.id}`);
  return { inviteCode: code };
});

route('POST', '/api/workspace/join', (req, res, ctx) => {
  const code = str(ctx.body.code, 40, 'Código').toUpperCase().replace(/\s+/g, '');
  const w = db.prepare('SELECT w.id,w.name,w.owner_id,u.username AS owner_name FROM workspaces w JOIN users u ON u.id=w.owner_id WHERE w.invite_code=?').get(code);
  if (!w) throw notFound('El código no existe o ya fue renovado. Revisa que esté escrito correctamente.');
  if (w.owner_id === ctx.user.id) throw bad('Ese código pertenece a tu propia base de datos.');

  const already = db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').get(w.id, ctx.user.id);
  if (already && ctx.workspaceId === w.id) {
    return { ok: true, workspace: { id: w.id, name: w.name, ownerName: w.owner_name }, alreadyMember: true, removedPersonalWorkspace: false };
  }

  // No se destruye una base propia que ya tenga otros miembros: hacerlo
  // borraría también el trabajo de esas personas.
  const sharedOwned = db.prepare(`SELECT w.name, COUNT(m.user_id) AS member_count
    FROM workspaces w LEFT JOIN workspace_members m ON m.workspace_id=w.id
    WHERE w.owner_id=? GROUP BY w.id HAVING COUNT(m.user_id)>1`).all(ctx.user.id);
  if (sharedOwned.length) {
    throw bad(`No puedes unirte todavía: tu base «${sharedOwned[0].name}» tiene otros miembros. Primero hay que retirar o transferir sus accesos para no borrar el trabajo de otras personas.`);
  }

  const joinTransaction = () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,member_role) VALUES(?,?,'MEMBER')").run(w.id, ctx.user.id);

      // Cambiar primero la base activa evita dejar la cuenta apuntando a una
      // base que se va a eliminar (current_workspace_id tiene una FK).
      db.prepare('UPDATE users SET current_workspace_id=?,legacy_import_disabled=1 WHERE id=?').run(w.id, ctx.user.id);

      const personal = db.prepare('SELECT id FROM workspaces WHERE owner_id=? AND id<>?').all(ctx.user.id, w.id);
      for (const own of personal) {
        db.prepare('DELETE FROM products WHERE workspace_id=?').run(own.id);
        db.prepare('DELETE FROM suppliers WHERE workspace_id=?').run(own.id);
        db.prepare('DELETE FROM activity_logs WHERE workspace_id=?').run(own.id);
        db.prepare('DELETE FROM workspace_members WHERE workspace_id=?').run(own.id);
        db.prepare('DELETE FROM workspaces WHERE id=? AND owner_id=?').run(own.id, ctx.user.id);
      }

      // La cuenta queda vinculada únicamente a la base elegida.
      db.prepare('DELETE FROM workspace_members WHERE user_id=? AND workspace_id<>?').run(ctx.user.id, w.id);
      logActivity(ctx.user, already ? 'CAMBIO A BASE COMPARTIDA' : 'UNIÓN A BASE COMPARTIDA', w.name);
      db.exec('COMMIT');
      return personal.length;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  };

  const removedCount = joinTransaction();
  return { ok: true, workspace: { id: w.id, name: w.name, ownerName: w.owner_name }, alreadyMember: !!already, removedPersonalWorkspace: removedCount > 0 };
});

route('POST', '/api/setup', async (req, res, ctx) => {
  if (db.prepare('SELECT COUNT(*) n FROM users').get().n) throw forbidden('Ya existe un usuario');
  const b = ctx.body, username = str(b.username, 40, 'Usuario');
  if (typeof b.password !== 'string' || b.password.length < 8) throw bad('La contraseña debe tener al menos 8 caracteres');
  const salt = newSalt();
  const id = db.prepare('INSERT INTO users(username,password_hash,password_salt,role) VALUES(?,?,?,?)').run(username, hashPassword(b.password, salt), salt, 'ADMIN').lastInsertRowid;
  createPersonalWorkspace(Number(id), username);
  logActivity({id:Number(id),username}, 'CONFIGURACIÓN INICIAL', 'Se creó el administrador principal');
  const token = createSession(Number(id));
  res.setHeader('Set-Cookie', `vortex_sid=${token}; ${cookieOpts}`);
  return { user: withBase({ id: Number(id), username, role: 'ADMIN' }) };
}, { auth: false });

// Registro público: cada cuenta nueva recibe su propia base de datos privada.
route('POST', '/api/register', async (req, res, ctx) => {
  if (!db.prepare('SELECT COUNT(*) n FROM users').get().n) {
    throw forbidden('Primero debes crear el administrador principal de VORTEX.');
  }

  // Evita que una cuenta nueva reemplace la sesión de quien ya está dentro en este navegador
  // (la cookie de sesión se comparte entre pestañas).
  if (userFromToken(cookieToken(req))) throw bad('Ya hay una sesión abierta en este navegador. Cierra sesión primero, o pide al administrador que cree la cuenta desde Usuarios.');

  const b = ctx.body;
  const username = str(b.username, 40, 'Usuario');
  if (username.length < 3) throw bad('El usuario debe tener al menos 3 caracteres.');
  if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 128) {
    throw bad('La contraseña debe tener entre 8 y 128 caracteres.');
  }

  const registerKey = `${req.socket.remoteAddress || 'unknown'}|register`;
  if (loginBlocked(registerKey)) throw new HttpError(429, 'Demasiados intentos de registro. Espera un minuto.');
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) {
    loginFailed(registerKey);
    throw bad('Ese usuario ya existe. Elige otro nombre.');
  }

  let userId = null;
  try {
    const salt = newSalt();
    userId = Number(db.prepare(
      'INSERT INTO users(username,password_hash,password_salt,role) VALUES(?,?,?,?)'
    ).run(username, hashPassword(b.password, salt), salt, 'STANDARD_USER').lastInsertRowid);

    // Esta función crea una base y un código de invitación propios para el usuario.
    createPersonalWorkspace(userId, username);
    logActivity({ id: userId, username }, 'REGISTRO DE CUENTA', 'Se creó una base de datos personal');

    const token = createSession(userId);
    res.setHeader('Set-Cookie', `vortex_sid=${token}; ${cookieOpts}`);
    loginOk(registerKey);
    return { user: withBase({ id: userId, username, role: 'STANDARD_USER' }) };
  } catch (error) {
    // Si falla la inicialización, no dejamos una cuenta incompleta en la base.
    if (userId !== null) {
      try { db.prepare('DELETE FROM users WHERE id=?').run(userId); } catch {}
    }
    if (String(error.message).includes('UNIQUE') && db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) {
      loginFailed(registerKey);
      throw bad('Ese usuario ya existe. Elige otro nombre.');
    }
    throw error;
  }
}, { auth: false });

route('POST', '/api/login', async (req, res, ctx) => {
  const username = String(ctx.body.username || '').trim(), password = String(ctx.body.password || '');
  const key = `${req.socket.remoteAddress}|${username.toLowerCase()}`;
  if (loginBlocked(key)) throw new HttpError(429, 'Demasiados intentos. Espera un minuto.');
  const u = db.prepare('SELECT * FROM users WHERE username=? AND is_active=1').get(username);
  if (!u || !verifyPassword(password, u.password_hash, u.password_salt)) { loginFailed(key); throw new HttpError(401, 'Usuario o contraseña incorrectos'); }
  loginOk(key);
  createPersonalWorkspace(u.id, u.username);
  logActivity({id:u.id,username:u.username}, 'INICIO DE SESIÓN');
  res.setHeader('Set-Cookie', `vortex_sid=${createSession(u.id)}; ${cookieOpts}`);
  return { user: withBase({ id: u.id, username: u.username, role: u.role }) };
}, { auth: false });

route('POST', '/api/logout', (req, res) => {
  if (userFromToken(cookieToken(req))) logActivity(userFromToken(cookieToken(req)), 'CIERRE DE SESIÓN');
  destroySession(cookieToken(req));
  res.setHeader('Set-Cookie', `vortex_sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`);
  return { ok: true };
}, { auth: false });

// El navegador renueva la presencia cada 15 segundos. Una cuenta se considera
// conectada si alguna sesión autenticada reportó actividad en los últimos 45 s.
route('POST', '/api/presence', (req, res, ctx) => {
  const token = cookieToken(req);
  if (!token) throw new HttpError(401, 'Inicia sesión');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const session = db.prepare('SELECT user_id FROM web_sessions WHERE token_hash=? AND expires_at>?').get(tokenHash, Date.now());
  if (!session || Number(session.user_id) !== Number(ctx.user.id)) throw new HttpError(401, 'Sesión no válida');
  db.prepare(`INSERT INTO web_presence_sessions(token_hash,user_id,last_seen_at) VALUES(?,?,?)
    ON CONFLICT(token_hash) DO UPDATE SET user_id=excluded.user_id,last_seen_at=excluded.last_seen_at`)
    .run(tokenHash, ctx.user.id, Date.now());
  // Limpia registros huérfanos y sesiones antiguas.
  db.prepare(`DELETE FROM web_presence_sessions WHERE last_seen_at<?
    OR token_hash NOT IN (SELECT token_hash FROM web_sessions WHERE expires_at>?)`)
    .run(Date.now() - 30 * 24 * 60 * 60 * 1000, Date.now());
  return { ok: true };
});

route('GET', '/api/users', (req,res,ctx) => {
  adminOnly(ctx);
  const now = Date.now();
  const rows = db.prepare(`SELECT u.id,u.username,u.role,u.is_active,
    EXISTS(SELECT 1 FROM web_presence_sessions p JOIN web_sessions s ON s.token_hash=p.token_hash
      WHERE p.user_id=u.id AND p.last_seen_at>=? AND s.expires_at>? AND u.is_active=1) AS is_online,
    (SELECT MAX(p.last_seen_at) FROM web_presence_sessions p WHERE p.user_id=u.id) AS last_seen_at
    FROM users u ORDER BY u.is_active DESC,u.username`).all(now - 45_000, now);
  return rows.map(u => ({ ...u, active: !!u.is_active, online: !!u.is_online, lastSeenAt: u.last_seen_at == null ? null : Number(u.last_seen_at) }));
});

// Cambiar rol, activar/desactivar o restablecer contraseña (solo administrador)
route('PUT', '/api/users/:id', (req, res, ctx) => {
  adminOnly(ctx);
  const id = number(ctx.params.id, 'ID', 1), b = ctx.body;
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!target) throw notFound('Usuario no encontrado');
  const role = b.role === undefined ? target.role : b.role;
  const active = b.active === undefined ? target.is_active : (b.active ? 1 : 0);
  if (!ROLES.includes(role)) throw bad('Rol inválido');
  const losesAdmin = target.role === 'ADMIN' && target.is_active && (role !== 'ADMIN' || !active);
  if (losesAdmin) {
    const otherAdmins = db.prepare("SELECT COUNT(*) n FROM users WHERE role='ADMIN' AND is_active=1 AND id<>?").get(id).n;
    if (!otherAdmins) throw bad('Debe quedar al menos un administrador activo');
  }
  if (b.password !== undefined && b.password !== '') {
    if (typeof b.password !== 'string' || b.password.length < 8) throw bad('La contraseña debe tener al menos 8 caracteres');
    const salt = newSalt();
    db.prepare('UPDATE users SET password_hash=?,password_salt=? WHERE id=?').run(hashPassword(b.password, salt), salt, id);
    db.prepare('DELETE FROM web_sessions WHERE user_id=?').run(id);
    logActivity(ctx.user, 'CAMBIO DE CONTRASEÑA', target.username);
  }
  db.prepare('UPDATE users SET role=?,is_active=? WHERE id=?').run(role, active, id);
  if (role !== target.role) logActivity(ctx.user, 'CAMBIO DE ROL', `${target.username}: ${target.role} → ${role}`);
  if (active !== target.is_active) logActivity(ctx.user, active ? 'USUARIO ACTIVADO' : 'USUARIO DESACTIVADO', target.username);
  const u = db.prepare('SELECT id,username,role,is_active FROM users WHERE id=?').get(id);
  return { ...u, active: !!u.is_active };
});

route('POST', '/api/users', (req, res, ctx) => {
  adminOnly(ctx);
  const b = ctx.body, username = str(b.username, 40, 'Usuario');
  if (!ROLES.includes(b.role)) throw bad('Rol inválido');
  if (typeof b.password !== 'string' || b.password.length < 8) throw bad('La contraseña debe tener al menos 8 caracteres');
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw bad('Ese usuario ya existe');
  const salt = newSalt();
  const id = db.prepare('INSERT INTO users(username,password_hash,password_salt,role) VALUES(?,?,?,?)').run(username, hashPassword(b.password, salt), salt, b.role).lastInsertRowid;
  createPersonalWorkspace(Number(id), username);
  logActivity(ctx.user, 'CREACIÓN DE USUARIO', `${username} (${b.role})`);
  return { id: Number(id), username, role: b.role };
});
const productShape = (p) => ({ id:p.id, code:p.code, name:p.name, description:p.description, quantity:p.quantity, minStock:p.min_stock, unitPrice:p.unit_price, supplier:p.supplier, active:!!p.active, marketplaceProductId:p.marketplace_product_id ?? null, sellerUserId:p.marketplace_seller_user_id ?? null, source:p.marketplace_product_id ? 'VENDEDOR' : 'INVENTARIO' });
route('GET','/api/products', (req,res,ctx) => { mirrorWorkspaceMarketplaceProducts(ctx.workspaceId); return db.prepare('SELECT * FROM products WHERE workspace_id=? ORDER BY active DESC,name').all(ctx.workspaceId).map(productShape); });
route('POST','/api/products', (req,res,ctx) => {
  const b=ctx.body, code=str(b.code,60,'Código'), name=str(b.name,160,'Nombre');
  const quantity=wholeNumber(b.quantity ?? b.stock ?? 0,'Existencias'), minStock=wholeNumber(b.minStock ?? b.min ?? 0,'Stock mínimo'), unitPrice=number(b.unitPrice ?? b.price ?? 0,'Precio');
  try { const active=b.active===false?0:1; const id=Number(db.prepare('INSERT INTO products(code,name,description,quantity,min_stock,unit_price,supplier,active,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)').run(code,name,String(b.description||'').slice(0,2000),quantity,minStock,unitPrice,String(b.supplier||'').slice(0,160),active,ctx.workspaceId).lastInsertRowid); logActivity(ctx.user,'ALTA DE PRODUCTO',`${code} - ${name}`); return productShape(db.prepare('SELECT * FROM products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId)); }
  catch(e){ if(String(e.message).includes('UNIQUE')) throw bad('Ya existe un producto con ese código'); throw e; }
});
route('PUT','/api/products/:id',(req,res,ctx)=>{
  const id=number(ctx.params.id,'ID',1), b=ctx.body, code=str(b.code,60,'Código'), name=str(b.name,160,'Nombre');
  const existing=db.prepare('SELECT marketplace_product_id FROM products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId);
  if(!existing) throw notFound('Producto no encontrado');
  if(existing.marketplace_product_id) throw bad('Este producto pertenece a un vendedor. Para mantener Mercadito sincronizado, edítalo desde la sección Vendedores.');
  const quantity=wholeNumber(b.quantity,'Existencias'), minStock=wholeNumber(b.minStock,'Stock mínimo'), unitPrice=number(b.unitPrice,'Precio');
  try { const r=db.prepare("UPDATE products SET code=?,name=?,description=?,quantity=?,min_stock=?,unit_price=?,supplier=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?").run(code,name,String(b.description||'').slice(0,2000),quantity,minStock,unitPrice,String(b.supplier||'').slice(0,160),id,ctx.workspaceId); if(!r.changes) throw notFound('Producto no encontrado'); logActivity(ctx.user,'EDICIÓN DE PRODUCTO',`${code} - ${name}`); return productShape(db.prepare('SELECT * FROM products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId)); }
  catch(e){ if(String(e.message).includes('UNIQUE')) throw bad('Ya existe un producto con ese código'); throw e; }
});
route('POST','/api/products/:id/deactivate',(req,res,ctx)=>{ const id=number(ctx.params.id,'ID',1); const existing=db.prepare('SELECT marketplace_product_id FROM products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId); if(!existing) throw notFound('Producto no encontrado'); if(existing.marketplace_product_id) throw bad('Este producto pertenece a un vendedor. Desactívalo desde la sección Vendedores para actualizar también Mercadito.'); const r=db.prepare('UPDATE products SET active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId); if(!r.changes) throw notFound('Producto no encontrado'); logActivity(ctx.user,'BAJA DE PRODUCTO',`ID ${id}`); return {ok:true}; });

route('POST','/api/products/:id/activate',(req,res,ctx)=>{ const id=number(ctx.params.id,'ID',1); const existing=db.prepare('SELECT marketplace_product_id FROM products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId); if(!existing) throw notFound('Producto no encontrado'); if(existing.marketplace_product_id) throw bad('Este producto pertenece a un vendedor. Reactívalo desde la sección Vendedores para actualizar también Mercadito.'); const r=db.prepare('UPDATE products SET active=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId); if(!r.changes) throw notFound('Producto no encontrado'); logActivity(ctx.user,'ALTA DE PRODUCTO',`Reactivado ID ${id}`); return {ok:true}; });
const supplierShape = s => ({id:s.id,name:s.name,contact:s.contact,phone:s.phone,email:s.email,active:!!s.active});
route('GET','/api/suppliers',(req,res,ctx)=>db.prepare('SELECT * FROM suppliers WHERE workspace_id=? ORDER BY active DESC,name').all(ctx.workspaceId).map(supplierShape));
route('POST','/api/suppliers',(req,res,ctx)=>{ const b=ctx.body,name=str(b.name,180,'Empresa'); const contact=String(b.contact||'').slice(0,160),phone=String(b.phone||'').slice(0,50),email=String(b.email||'').slice(0,180); if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Correo electrónico inválido'); const id=Number(db.prepare('INSERT INTO suppliers(name,contact,phone,email,workspace_id) VALUES(?,?,?,?,?)').run(name,contact,phone,email,ctx.workspaceId).lastInsertRowid); logActivity(ctx.user,'ALTA DE PROVEEDOR',name); return supplierShape(db.prepare('SELECT * FROM suppliers WHERE id=?').get(id)); });
route('PUT','/api/suppliers/:id',(req,res,ctx)=>{ const id=number(ctx.params.id,'ID',1),b=ctx.body,name=str(b.name,180,'Empresa'),contact=String(b.contact||'').slice(0,160),phone=String(b.phone||'').slice(0,50),email=String(b.email||'').slice(0,180); if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Correo electrónico inválido'); const r=db.prepare('UPDATE suppliers SET name=?,contact=?,phone=?,email=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(name,contact,phone,email,id,ctx.workspaceId); if(!r.changes) throw notFound('Proveedor no encontrado'); logActivity(ctx.user,'EDICIÓN DE PROVEEDOR',name); return supplierShape(db.prepare('SELECT * FROM suppliers WHERE id=?').get(id)); });
route('POST','/api/suppliers/:id/deactivate',(req,res,ctx)=>{ const id=number(ctx.params.id,'ID',1),r=db.prepare('UPDATE suppliers SET active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId); if(!r.changes) throw notFound('Proveedor no encontrado'); logActivity(ctx.user,'BAJA DE PROVEEDOR',`ID ${id}`); return {ok:true}; });

route('POST','/api/suppliers/:id/activate',(req,res,ctx)=>{ const id=number(ctx.params.id,'ID',1),r=db.prepare('UPDATE suppliers SET active=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId); if(!r.changes) throw notFound('Proveedor no encontrado'); logActivity(ctx.user,'ALTA DE PROVEEDOR',`Reactivado ID ${id}`); return {ok:true}; });
// La clave se configura externamente como VORTEX_DATA_KEY (32 bytes en base64).
// Nunca se genera una clave automática: perderla implica perder el acceso a los datos.
function marketplaceKey() {
  const raw = process.env.VORTEX_DATA_KEY || '';
  let key;
  try { key = Buffer.from(raw, 'base64'); } catch {}
  if (!key || key.length !== 32) throw new HttpError(503, 'Marketplace bloqueado: configura VORTEX_DATA_KEY con una clave aleatoria de 32 bytes en base64.');
  return key;
}
function encryptMarketplace(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', marketplaceKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}
function decryptMarketplace(row) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', marketplaceKey(), Buffer.from(row.payload_iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.payload_tag, 'base64'));
    const clear = Buffer.concat([decipher.update(Buffer.from(row.payload_enc, 'base64')), decipher.final()]);
    return JSON.parse(clear.toString('utf8'));
  } catch {
    throw new HttpError(500, 'No se pudo descifrar el registro. Verifica la clave de cifrado y la integridad de la base de datos.');
  }
}

function mirrorMarketplaceProductToInventory(row) {
  const data = decryptMarketplace(row);
  const existing = db.prepare('SELECT id,code FROM products WHERE workspace_id=? AND marketplace_product_id=?').get(row.workspace_id,row.id);
  let code = existing?.code || `VEND-${String(row.id).padStart(6,'0')}`;
  if (!existing) {
    let suffix = 1;
    while (db.prepare('SELECT 1 FROM products WHERE workspace_id=? AND code=? COLLATE NOCASE').get(row.workspace_id,code)) {
      code = `VEND-${String(row.id).padStart(6,'0')}-${suffix++}`;
    }
  }
  const values = [String(data.title||'Producto de vendedor').slice(0,160),String(data.description||'').slice(0,2000),
    Number(data.stock)||0,Number(data.price)||0,String(row.seller_name||`Vendedor ${row.seller_user_id}`).slice(0,160),
    row.active ? 1 : 0,row.workspace_id,row.id,row.seller_user_id];
  if (existing) {
    db.prepare(`UPDATE products SET name=?,description=?,quantity=?,unit_price=?,supplier=?,active=?,
      marketplace_seller_user_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?`)
      .run(values[0],values[1],values[2],values[3],values[4],values[5],values[8],existing.id,row.workspace_id);
  } else {
    db.prepare(`INSERT INTO products(code,name,description,quantity,min_stock,unit_price,supplier,active,workspace_id,marketplace_product_id,marketplace_seller_user_id)
      VALUES(?,?,?,?,0,?,?,?,?,?,?)`)
      .run(code,values[0],values[1],values[2],values[3],values[4],values[5],values[6],values[7],values[8]);
  }
}

function mirrorWorkspaceMarketplaceProducts(workspaceId) {
  const rows = db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.workspace_id=? ORDER BY p.id`).all(workspaceId);
  for (const row of rows) mirrorMarketplaceProductToInventory(row);
}
db.exec(`
CREATE TABLE IF NOT EXISTS marketplace_seller_access (
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK(status IN ('PENDIENTE','APROBADO','RECHAZADO')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(workspace_id,user_id)
);
CREATE TABLE IF NOT EXISTS marketplace_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seller_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload_enc TEXT NOT NULL,
  payload_iv TEXT NOT NULL,
  payload_tag TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_marketplace_workspace ON marketplace_products(workspace_id,active,id DESC);
CREATE INDEX IF NOT EXISTS idx_marketplace_seller ON marketplace_products(seller_user_id,id DESC);
CREATE TABLE IF NOT EXISTS marketplace_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  seller_user_id INTEGER NOT NULL REFERENCES users(id),
  buyer_user_id INTEGER REFERENCES users(id),
  product_id INTEGER NOT NULL REFERENCES marketplace_products(id),
  status TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK(status IN ('PENDIENTE','CONFIRMADA','CANCELADA')),
  payload_enc TEXT NOT NULL,
  payload_iv TEXT NOT NULL,
  payload_tag TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_marketplace_sales_seller ON marketplace_sales(workspace_id,seller_user_id,id DESC);
CREATE TABLE IF NOT EXISTS marketplace_shop_sync (
  marketplace_product_id INTEGER PRIMARY KEY REFERENCES marketplace_products(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK(status IN ('SINCRONIZADO','PENDIENTE')),
  last_error TEXT NOT NULL DEFAULT '',
  synced_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

// Vincula cada publicación de vendedor con un único registro del inventario general.
const productColumns = db.prepare("PRAGMA table_info(products)").all().map(c => c.name);
if (!productColumns.includes('marketplace_product_id')) db.exec('ALTER TABLE products ADD COLUMN marketplace_product_id INTEGER');
if (!productColumns.includes('marketplace_seller_user_id')) db.exec('ALTER TABLE products ADD COLUMN marketplace_seller_user_id INTEGER');
// Cada grupo de chat pertenece a una base de datos; los grupos antiguos se asignan a la base de quien los creó.
const groupColumns = db.prepare("PRAGMA table_info(chat_groups)").all().map(c => c.name);
if (!groupColumns.includes('workspace_id')) db.exec('ALTER TABLE chat_groups ADD COLUMN workspace_id INTEGER');
db.exec('UPDATE chat_groups SET workspace_id=(SELECT current_workspace_id FROM users WHERE id=chat_groups.created_by) WHERE workspace_id IS NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_marketplace_link ON products(workspace_id,marketplace_product_id) WHERE marketplace_product_id IS NOT NULL');

const requireSeller = ctx => {
  if (isBaseAdmin(ctx)) return;
  const access=db.prepare('SELECT status FROM marketplace_seller_access WHERE workspace_id=? AND user_id=?')
    .get(ctx.workspaceId,ctx.user.id);
  if (access?.status !== 'APROBADO') throw forbidden('Tu acceso de vendedor todavía no está aprobado por el administrador de esta base.');
};
// SSO de un solo uso hacia Tienda Flask. Requiere secreto compartido en ambos procesos.
route('POST','/api/marketplace/shop-ticket',(req,res,ctx)=>{
  requireSeller(ctx);
  const secret=process.env.VORTEX_SHOP_SSO_SECRET;
  const shopUrl=process.env.VORTEX_SHOP_SSO_URL;
  if(!secret || secret.length < 32 || !shopUrl) throw new HttpError(503,'La conexión con Tienda Flask no está configurada.');
  const user=db.prepare('SELECT username FROM users WHERE id=?').get(ctx.user.id);
  const payload={sub:String(ctx.user.id),workspace:String(ctx.workspaceId),username:user.username,
    role:ctx.user.role,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+60,
    jti:randomBytes(24).toString('hex')};
  const enc=Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac=createHmac('sha256',secret).update(enc).digest('base64url');
  logActivity(ctx.user,'ACCESO A TIENDA FLASK','SSO de vendedor');
  return {ticket:`${enc}.${mac}`,shopUrl};
});

route('GET','/api/marketplace/access',(req,res,ctx)=>{
  if(isBaseAdmin(ctx)) return {status:'APROBADO',isAdmin:true};
  const row=db.prepare('SELECT status FROM marketplace_seller_access WHERE workspace_id=? AND user_id=?').get(ctx.workspaceId,ctx.user.id);
  return {status:row?.status||'SIN_SOLICITUD',isAdmin:false};
});
route('POST','/api/marketplace/access/request',(req,res,ctx)=>{
  if(isBaseAdmin(ctx)) return {status:'APROBADO'};
  db.prepare(`INSERT INTO marketplace_seller_access(workspace_id,user_id,status) VALUES(?,?,'PENDIENTE')
    ON CONFLICT(workspace_id,user_id) DO UPDATE SET status='PENDIENTE',updated_at=CURRENT_TIMESTAMP`)
    .run(ctx.workspaceId,ctx.user.id);
  logActivity(ctx.user,'SOLICITUD DE ACCESO VENDEDOR',`Base ${ctx.workspaceId}`);
  return {status:'PENDIENTE'};
});
route('GET','/api/marketplace/access/requests',(req,res,ctx)=>{
  baseAdminOnly(ctx);
  return db.prepare(`SELECT a.user_id AS userId,u.username,a.status,a.updated_at AS updatedAt
    FROM marketplace_seller_access a JOIN users u ON u.id=a.user_id
    WHERE a.workspace_id=? AND a.status='PENDIENTE' ORDER BY a.updated_at`).all(ctx.workspaceId);
});
route('POST','/api/marketplace/access/:userId',(req,res,ctx)=>{
  baseAdminOnly(ctx);
  const id=number(ctx.params.userId,'ID de usuario',1), status=ctx.body.status;
  if(!['APROBADO','RECHAZADO'].includes(status)) throw bad('Estado de autorización inválido');
  if(!db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').get(ctx.workspaceId,id))
    throw notFound('El usuario no pertenece a esta base de trabajo');
  db.prepare(`INSERT INTO marketplace_seller_access(workspace_id,user_id,status) VALUES(?,?,?)
    ON CONFLICT(workspace_id,user_id) DO UPDATE SET status=excluded.status,updated_at=CURRENT_TIMESTAMP`)
    .run(ctx.workspaceId,id,status);
  logActivity(ctx.user,'AUTORIZACIÓN DE VENDEDOR',`Usuario ${id}: ${status}`);
  return {ok:true,status};
});

const marketplaceShape = row => {
  const sync = db.prepare('SELECT status,last_error,synced_at FROM marketplace_shop_sync WHERE marketplace_product_id=?').get(row.id);
  const data = decryptMarketplace(row);
  const hasImage = typeof data.image === 'string' && data.image.startsWith('data:image/');
  delete data.image;
  return {
    id: row.id, sellerId: row.seller_user_id, seller: row.seller_name || '',
    active: !!row.active,
    createdAt: row.created_at, updatedAt: row.updated_at,
    hasImage,
    shopSync: sync ? { status: sync.status, error: sync.last_error, syncedAt: sync.synced_at }
      : { status: 'PENDIENTE', error: 'Aún no se ha enviado a Mercadito', syncedAt: null },
    ...data
  };
};

async function syncMarketplaceProductToShop(row) {
  const secret = process.env.VORTEX_SHOP_SSO_SECRET || '';
  const ssoUrl = process.env.VORTEX_SHOP_SSO_URL || 'http://127.0.0.1:5000/sso/vortex';
  let endpoint = process.env.VORTEX_SHOP_SYNC_URL || '';
  if (!endpoint) {
    try { endpoint = new URL('/api/integrations/vortex/products', ssoUrl).toString(); }
    catch { endpoint = ''; }
  }
  const store = (status, error = '', syncedAt = null) => {
    db.prepare(`INSERT INTO marketplace_shop_sync(marketplace_product_id,status,last_error,synced_at,updated_at)
      VALUES(?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(marketplace_product_id) DO UPDATE SET status=excluded.status,last_error=excluded.last_error,
      synced_at=excluded.synced_at,updated_at=CURRENT_TIMESTAMP`)
      .run(row.id, status, String(error).slice(0, 500), syncedAt);
    return { status, error: String(error).slice(0, 500), syncedAt };
  };
  if (secret.length < 32 || !endpoint) {
    return store('PENDIENTE', 'Configura VORTEX_SHOP_SSO_SECRET y VORTEX_SHOP_SYNC_URL en el servidor.');
  }
  const data = decryptMarketplace(row);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    workspaceId: row.workspace_id,
    vortexUserId: row.seller_user_id,
    username: row.seller_name || 'Vendedor VORTEX',
    productId: row.id,
    active: !!row.active,
    iat: now,
    exp: now + 90,
    nonce: randomBytes(24).toString('hex'),
    product: {
      title: String(data.title || '').slice(0, 160),
      description: String(data.description || '').slice(0, 4000),
      category: String(data.category || '').slice(0, 80),
      price: Number(data.price),
      stock: Number(data.stock),
      image: typeof data.image === 'string' ? data.image : ''
    }
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: encoded, signature }),
      signal: AbortSignal.timeout(8000)
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = text.slice(0, 300);
      try { detail = JSON.parse(text).description || JSON.parse(text).error || detail; } catch {}
      throw new Error(`Mercadito respondió ${response.status}: ${detail}`);
    }
    const result = text ? JSON.parse(text) : {};
    const syncedAt = new Date().toISOString();
    store('SINCRONIZADO', '', syncedAt);
    return { status: 'SINCRONIZADO', error: '', syncedAt, productId: result.productId };
  } catch (error) {
    return store('PENDIENTE', error?.message || 'No se pudo conectar con Mercadito.');
  }
}
// Se pide una CLABE interbancaria (18 dígitos), NO números de tarjeta ni códigos de seguridad.
// El número completo se cifra con AES-256-GCM (clave VORTEX_DATA_KEY) y se guarda en hexadecimal
// (iv:etiqueta:cifrado). La interfaz solo recibe los últimos 4 dígitos.
db.exec(`CREATE TABLE IF NOT EXISTS seller_payout_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  holder TEXT NOT NULL,
  last4 TEXT NOT NULL,
  account_hex TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`);
const encryptHex = (plain) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', marketplaceKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map(b => b.toString('hex')).join(':');
};
const clabeValid = (c) => {
  if (!/^\d{18}$/.test(c)) return false;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (Number(c[i]) * w[i % 3]) % 10;
  return (10 - (sum % 10)) % 10 === Number(c[17]);
};
const payoutShape = (a) => a ? { configured: true, holder: a.holder, last4: a.last4, updatedAt: a.updated_at } : { configured: false };
route('GET','/api/marketplace/payout',(req,res,ctx)=>payoutShape(db.prepare('SELECT holder,last4,updated_at FROM seller_payout_accounts WHERE user_id=?').get(ctx.user.id)));
route('PUT','/api/marketplace/payout',(req,res,ctx)=>{
  const holder = str(ctx.body.holder, 80, 'Titular');
  if (holder.length < 5) throw bad('Escribe el nombre completo del titular de la cuenta.');
  const clabe = String(ctx.body.clabe || '').replace(/[\s-]/g, '');
  if (!clabeValid(clabe)) throw bad('La CLABE no es válida: deben ser 18 dígitos con el dígito verificador correcto.');
  db.prepare(`INSERT INTO seller_payout_accounts(user_id,holder,last4,account_hex,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET holder=excluded.holder,last4=excluded.last4,account_hex=excluded.account_hex,updated_at=CURRENT_TIMESTAMP`)
    .run(ctx.user.id, holder, clabe.slice(-4), encryptHex(clabe));
  logActivity(ctx.user, 'CUENTA DE COBRO REGISTRADA', `terminación ${clabe.slice(-4)}`);
  return payoutShape(db.prepare('SELECT holder,last4,updated_at FROM seller_payout_accounts WHERE user_id=?').get(ctx.user.id));
});
route('DELETE','/api/marketplace/payout',(req,res,ctx)=>{
  db.prepare('DELETE FROM seller_payout_accounts WHERE user_id=?').run(ctx.user.id);
  logActivity(ctx.user, 'CUENTA DE COBRO ELIMINADA');
  return { configured: false };
});
route('GET','/api/marketplace/products',(req,res,ctx)=>{
  const rows=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.workspace_id=? ORDER BY p.active DESC,p.id DESC`).all(ctx.workspaceId);
  return rows.map(marketplaceShape);
});
route('POST','/api/marketplace/products',async (req,res,ctx)=>{
  requireSeller(ctx);
  const b=ctx.body, title=str(b.title,160,'Nombre del producto');
  const description=String(b.description||'').slice(0,4000);
  const category=str(b.category,80,'Categoría');
  const price=number(b.price,'Precio',0), stock=wholeNumber(b.stock,'Existencias');
  if(stock>100000) throw bad('El stock máximo permitido es 100000 unidades');
  const image=String(b.image||'');
  if(image.length>650000 || (image && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))) throw bad('La imagen debe ser PNG, JPG, WEBP o GIF y pesar máximo 450 KB');
  const enc=encryptMarketplace({title,description,category,price,stock,image});
  const id=Number(db.prepare(`INSERT INTO marketplace_products
    (workspace_id,seller_user_id,payload_enc,payload_iv,payload_tag)
    VALUES(?,?,?,?,?)`).run(ctx.workspaceId,ctx.user.id,enc.ciphertext,enc.iv,enc.tag).lastInsertRowid);
  logActivity(ctx.user,'PUBLICACIÓN DE VENDEDOR',title);
  const row=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.id=? AND p.workspace_id=?`).get(id,ctx.workspaceId);
  mirrorMarketplaceProductToInventory(row);
  await syncMarketplaceProductToShop(row);
  return marketplaceShape(row);
});
route('PUT','/api/marketplace/products/:id',async (req,res,ctx)=>{
  requireSeller(ctx);
  const id=number(ctx.params.id,'ID',1), b=ctx.body;
  const old=db.prepare('SELECT * FROM marketplace_products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId);
  if(!old) throw notFound('Producto de vendedor no encontrado');
  if(old.seller_user_id!==ctx.user.id && !isBaseAdmin(ctx)) throw forbidden('Solo el vendedor propietario o un administrador puede editarlo');
  const title=str(b.title,160,'Nombre del producto'), category=str(b.category,80,'Categoría');
  const description=String(b.description||'').slice(0,4000), price=number(b.price,'Precio',0);
  const stock=wholeNumber(b.stock,'Existencias');
  if(stock>100000) throw bad('El stock máximo permitido es 100000 unidades');
  const oldData=decryptMarketplace(old);
  const image=String(b.image||oldData.image||'');
  if(image.length>650000 || (image && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))) throw bad('La imagen debe ser PNG, JPG, WEBP o GIF y pesar máximo 450 KB');
  const enc=encryptMarketplace({title,description,category,price,stock,image});
  db.prepare(`UPDATE marketplace_products SET payload_enc=?,payload_iv=?,payload_tag=?,updated_at=CURRENT_TIMESTAMP
    WHERE id=? AND workspace_id=?`).run(enc.ciphertext,enc.iv,enc.tag,id,ctx.workspaceId);
  logActivity(ctx.user,'EDICIÓN DE PRODUCTO DE VENDEDOR',`ID ${id}`);
  const row=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.id=? AND p.workspace_id=?`).get(id,ctx.workspaceId);
  mirrorMarketplaceProductToInventory(row);
  await syncMarketplaceProductToShop(row);
  return marketplaceShape(row);
});
route('POST','/api/marketplace/products/:id/deactivate',async (req,res,ctx)=>{
  requireSeller(ctx);
  const id=number(ctx.params.id,'ID',1);
  const row=db.prepare('SELECT seller_user_id FROM marketplace_products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId);
  if(!row) throw notFound('Producto de vendedor no encontrado');
  if(row.seller_user_id!==ctx.user.id && !isBaseAdmin(ctx)) throw forbidden('No tienes permiso para desactivar este producto');
  db.prepare('UPDATE marketplace_products SET active=0,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId);
  const full=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.id=? AND p.workspace_id=?`).get(id,ctx.workspaceId);
  mirrorMarketplaceProductToInventory(full);
  const shopSync=await syncMarketplaceProductToShop(full);
  return {ok:true,shopSync};
});
route('POST','/api/marketplace/products/:id/activate',async (req,res,ctx)=>{
  requireSeller(ctx);
  const id=number(ctx.params.id,'ID',1);
  const row=db.prepare('SELECT seller_user_id FROM marketplace_products WHERE id=? AND workspace_id=?').get(id,ctx.workspaceId);
  if(!row) throw notFound('Producto de vendedor no encontrado');
  if(row.seller_user_id!==ctx.user.id && !isBaseAdmin(ctx)) throw forbidden('No tienes permiso para reactivar este producto');
  db.prepare('UPDATE marketplace_products SET active=1,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(id,ctx.workspaceId);
  const full=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.id=? AND p.workspace_id=?`).get(id,ctx.workspaceId);
  mirrorMarketplaceProductToInventory(full);
  const shopSync=await syncMarketplaceProductToShop(full);
  return {ok:true,shopSync};
});
route('POST','/api/marketplace/products/:id/sync',async (req,res,ctx)=>{
  requireSeller(ctx);
  const id=number(ctx.params.id,'ID',1);
  const row=db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p
    JOIN users u ON u.id=p.seller_user_id WHERE p.id=? AND p.workspace_id=?`).get(id,ctx.workspaceId);
  if(!row) throw notFound('Producto de vendedor no encontrado');
  if(row.seller_user_id!==ctx.user.id && !isBaseAdmin(ctx)) throw forbidden('No tienes permiso para sincronizar este producto');
  const shopSync=await syncMarketplaceProductToShop(row);
  return {ok:shopSync.status==='SINCRONIZADO',shopSync};
});
route('POST','/api/marketplace/sync-all',async (req,res,ctx)=>{
  requireSeller(ctx);
  const rows=isBaseAdmin(ctx)
    ? db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p JOIN users u ON u.id=p.seller_user_id WHERE p.workspace_id=? ORDER BY p.id`).all(ctx.workspaceId)
    : db.prepare(`SELECT p.*,u.username AS seller_name FROM marketplace_products p JOIN users u ON u.id=p.seller_user_id WHERE p.workspace_id=? AND p.seller_user_id=? ORDER BY p.id`).all(ctx.workspaceId,ctx.user.id);
  let ok=0, pending=0;
  for(const row of rows){ const result=await syncMarketplaceProductToShop(row); if(result.status==='SINCRONIZADO') ok++; else pending++; }
  return {total:rows.length,synced:ok,pending};
});
route('GET','/api/marketplace/sales',(req,res,ctx)=>{
  const rows=db.prepare(`SELECT s.*,u.username AS buyer_name FROM marketplace_sales s
    LEFT JOIN users u ON u.id=s.buyer_user_id
    WHERE s.workspace_id=? AND (s.seller_user_id=? OR ?='ADMIN') ORDER BY s.id DESC LIMIT 200`)
    .all(ctx.workspaceId,ctx.user.id,ctx.user.role);
  return rows.map(r=>({id:r.id,sellerId:r.seller_user_id,status:r.status,createdAt:r.created_at,
    buyer:r.buyer_name||'Cliente externo',productId:r.product_id,...decryptMarketplace(r)}));
});

route('GET','/api/activity',(req,res,ctx)=>{ baseAdminOnly(ctx); return db.prepare('SELECT id,username,action,detail,created_at FROM activity_logs WHERE workspace_id=? ORDER BY id DESC LIMIT 200').all(ctx.workspaceId); });
const MSG_SQL = `SELECT m.id,m.sender_id,m.recipient_id,m.body,m.created_at,
  f.id AS file_id,f.original_name AS file_name,f.mime AS file_mime,f.size AS file_size
  FROM messages m LEFT JOIN message_files f ON f.message_id=m.id`;

route('GET', '/api/messages/conversations', (req, res, ctx) => {
  const me = ctx.user.id;
  const pair = '((m.sender_id=u.id AND m.recipient_id=?) OR (m.sender_id=? AND m.recipient_id=u.id))';
  return db.prepare(`
    SELECT u.id, u.username,
      (SELECT body FROM messages m WHERE ${pair} ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT created_at FROM messages m WHERE ${pair} ORDER BY m.id DESC LIMIT 1) AS last_at,
      (SELECT COUNT(*) FROM messages m WHERE m.sender_id=u.id AND m.recipient_id=? AND m.read_at IS NULL) AS unread
    FROM users u WHERE u.is_active=1 AND u.id<>? AND u.id IN (SELECT user_id FROM workspace_members WHERE workspace_id=?)
    ORDER BY last_at IS NULL, last_at DESC, u.username`).all(me, me, me, me, me, me, ctx.workspaceId);
});

// Solo se puede chatear con usuarios que pertenecen a la misma base de datos (espacio de trabajo).
const inWorkspace = (wid, uid) => !!db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').get(wid, uid);

route('GET', '/api/messages/with/:id', (req, res, ctx) => {
  const other = Number(ctx.params.id); if (!Number.isInteger(other)) throw bad('ID inválido');
  if (!inWorkspace(ctx.workspaceId, other)) throw notFound('Usuario no encontrado en tu base de datos');
  const after = Number(ctx.query.get('after') || 0) || 0;
  db.prepare("UPDATE messages SET read_at=CURRENT_TIMESTAMP WHERE sender_id=? AND recipient_id=? AND read_at IS NULL").run(other, ctx.user.id);
  return db.prepare(`${MSG_SQL} WHERE m.id>? AND ((m.sender_id=? AND m.recipient_id=?) OR (m.sender_id=? AND m.recipient_id=?)) ORDER BY m.id LIMIT 500`)
    .all(after, ctx.user.id, other, other, ctx.user.id);
});

const recipientOrFail = (ctx, to) => {
  if (!Number.isInteger(to)) throw bad('Destinatario inválido');
  if (to === ctx.user.id) throw bad('No puedes escribirte a ti mismo');
  if (!db.prepare('SELECT 1 FROM users WHERE id=? AND is_active=1').get(to)) throw notFound('Usuario no encontrado');
  if (!inWorkspace(ctx.workspaceId, to)) throw forbidden('Ese usuario pertenece a otra base de datos. Solo puedes escribir a usuarios de tu misma base.');
};

route('POST', '/api/messages', (req, res, ctx) => {
  const to = Number(ctx.body.to), body = str(ctx.body.body, 4000, 'Mensaje');
  recipientOrFail(ctx, to);
  const id = db.prepare('INSERT INTO messages(sender_id,recipient_id,body) VALUES(?,?,?)').run(ctx.user.id, to, body).lastInsertRowid;
  return db.prepare(`${MSG_SQL} WHERE m.id=?`).get(Number(id));
});

// Elimina un mensaje propio y su archivo adjunto del disco, si existe.
route('DELETE', '/api/messages/:id', (req, res, ctx) => {
  const id = Number(ctx.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw bad('ID inválido');
  const msg = db.prepare('SELECT id,sender_id FROM messages WHERE id=?').get(id);
  if (!msg) throw notFound('Mensaje no encontrado');
  if (msg.sender_id !== ctx.user.id && (ctx.user.role !== 'ADMIN' || !inWorkspace(ctx.workspaceId, msg.sender_id))) throw forbidden('Solo puedes borrar tus propios mensajes');
  const files = db.prepare('SELECT stored_name FROM message_files WHERE message_id=?').all(id);
  const tx = db.transaction(() => db.prepare('DELETE FROM messages WHERE id=?').run(id));
  tx();
  for (const f of files) { try { unlinkSync(join(UPLOAD_DIR, f.stored_name)); } catch {} }
  return { ok: true, id };
});

// Borra todos los mensajes de la conversación para ambos participantes.
route('DELETE', '/api/messages/with/:id', (req, res, ctx) => {
  const other = Number(ctx.params.id);
  if (!Number.isSafeInteger(other) || other < 1 || other === ctx.user.id) throw bad('Usuario inválido');
  if (!inWorkspace(ctx.workspaceId, other)) throw notFound('Usuario no encontrado en tu base de datos');
  const files = db.prepare(`SELECT f.stored_name FROM message_files f JOIN messages m ON m.id=f.message_id
    WHERE (m.sender_id=? AND m.recipient_id=?) OR (m.sender_id=? AND m.recipient_id=?)`)
    .all(ctx.user.id, other, other, ctx.user.id);
  const tx = db.transaction(() => db.prepare(`DELETE FROM messages
    WHERE (sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)`)
    .run(ctx.user.id, other, other, ctx.user.id));
  tx();
  for (const f of files) { try { unlinkSync(join(UPLOAD_DIR, f.stored_name)); } catch {} }
  return { ok: true };
});

// Tipos permitidos: fotos, audio y documentos. (Sin SVG/HTML/JS: podrían ejecutar código en el navegador.)
const DOC_MIME = new Set(['application/pdf', 'text/plain', 'text/csv', 'application/json', 'application/rtf', 'text/rtf',
  'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation']);
const classify = (mime) => /^image\/(jpeg|png|gif|webp)$/.test(mime) ? 'image'
  : /^audio\/(webm|ogg|mpeg|mp3|mp4|wav|x-wav|aac|x-m4a|m4a|flac|opus)$/.test(mime) ? 'audio'
  : DOC_MIME.has(mime) ? 'document' : null;

// Guarda el cuerpo de la petición directo a disco (sin cargarlo en memoria). Devuelve los bytes escritos.
const saveStream = async (req, path, max) => {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > max) { req.resume(); throw new HttpError(413, `El archivo supera ${MAX_UPLOAD_MB} MB`); }
  let size = 0;
  const counter = new Transform({ transform(chunk, _e, cb) { size += chunk.length; size > max ? cb(new HttpError(413, `El archivo supera ${MAX_UPLOAD_MB} MB`)) : cb(null, chunk); } });
  try { await pipeline(req, counter, createWriteStream(path)); }
  catch (e) { try { unlinkSync(path); } catch {} throw e instanceof HttpError ? e : bad('No se pudo recibir el archivo'); }
  return size;
};

// El cuerpo es el archivo tal cual; el tipo va en Content-Type y los datos en la URL.
route('POST', '/api/messages/upload', async (req, res, ctx) => {
  const to = Number(ctx.query.get('to')); recipientOrFail(ctx, to);
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!classify(mime)) throw bad('Tipo de archivo no permitido (solo fotos, audio y documentos)');
  const name = (ctx.query.get('name') || 'archivo').slice(0, 120).replace(/[\\/\r\n"]/g, '_') || 'archivo';
  const caption = (ctx.query.get('caption') || '').slice(0, 1000);
  const stored = randomBytes(16).toString('hex'), path = join(UPLOAD_DIR, stored);
  const size = await saveStream(req, path, MAX_UPLOAD);
  if (!size) { unlinkSync(path); throw bad('El archivo está vacío'); }
  const mid = Number(db.prepare('INSERT INTO messages(sender_id,recipient_id,body) VALUES(?,?,?)').run(ctx.user.id, to, caption).lastInsertRowid);
  db.prepare('INSERT INTO message_files(message_id,stored_name,original_name,mime,size) VALUES(?,?,?,?,?)').run(mid, stored, name, mime, size);
  return db.prepare(`${MSG_SQL} WHERE m.id=?`).get(mid);
}, { raw: true });

// Sirve un archivo guardado (con soporte de Range para audio/video).
const serveStored = (req, res, ctx, f) => {
  const path = join(UPLOAD_DIR, f.stored_name);
  if (!existsSync(path)) throw notFound();
  const size = statSync(path).size;
  const inline = /^(image|audio)\//.test(f.mime) || f.mime === 'application/pdf';
  const dl = ctx.query.get('download') === '1' || !inline;
  const headers = {
    'Content-Type': f.mime, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    'Content-Disposition': `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.original_name)}`,
    'Cache-Control': 'private, max-age=3600',
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), size - 1); } else { start = Math.max(0, size - Number(m[2])); }
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return undefined; }
    status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  createReadStream(path, { start, end }).pipe(res);
  return undefined;
};

route('GET', '/api/files/:id', (req, res, ctx) => {
  const f = db.prepare(`SELECT f.*, m.sender_id, m.recipient_id FROM message_files f JOIN messages m ON m.id=f.message_id WHERE f.id=?`).get(Number(ctx.params.id));
  if (!f || (f.sender_id !== ctx.user.id && f.recipient_id !== ctx.user.id)) throw notFound();
  if (!inWorkspace(ctx.workspaceId, f.sender_id === ctx.user.id ? f.recipient_id : f.sender_id)) throw notFound();
  return serveStored(req, res, ctx, f);
});
// Un grupo solo es accesible si la persona es integrante y el grupo pertenece a su base actual.
const isMember = (gid, uid) => !!db.prepare(`SELECT 1 FROM chat_group_members gm JOIN chat_groups g ON g.id=gm.group_id JOIN users u ON u.id=gm.user_id
  WHERE gm.group_id=? AND gm.user_id=? AND g.workspace_id=u.current_workspace_id`).get(gid, uid);
const groupOrFail = (ctx) => {
  const gid = Number(ctx.params.id);
  if (!Number.isSafeInteger(gid) || gid < 1) throw bad('ID inválido');
  const g = db.prepare('SELECT * FROM chat_groups WHERE id=?').get(gid);
  if (!g || !isMember(gid, ctx.user.id)) throw notFound('Grupo no encontrado');
  return g;
};
const canManage = (g, ctx) => g.created_by === ctx.user.id || ctx.user.role === 'ADMIN';
const activeUserIds = (ids, wid) => [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isSafeInteger))]
  .filter(id => db.prepare('SELECT 1 FROM users WHERE id=? AND is_active=1').get(id) && inWorkspace(wid, id));
const GMSG_SQL = `SELECT m.id,m.group_id,m.sender_id,u.username AS sender_name,m.body,m.created_at,
  f.id AS file_id,f.original_name AS file_name,f.mime AS file_mime,f.size AS file_size
  FROM group_messages m JOIN users u ON u.id=m.sender_id LEFT JOIN group_message_files f ON f.message_id=m.id`;
const dropGroupFiles = (rows) => { for (const f of rows) { try { unlinkSync(join(UPLOAD_DIR, f.stored_name)); } catch {} } };
const groupShape = (gid, uid) => {
  const g = db.prepare('SELECT * FROM chat_groups WHERE id=?').get(gid);
  const members = db.prepare('SELECT u.id,u.username FROM chat_group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=? ORDER BY u.username').all(gid);
  return { id: g.id, name: g.name, created_by: g.created_by, members, can_manage: g.created_by === uid || db.prepare('SELECT role FROM users WHERE id=?').get(uid)?.role === 'ADMIN' };
};

route('GET', '/api/groups', (req, res, ctx) => {
  const me = ctx.user.id;
  return db.prepare(`
    SELECT g.id, g.name, g.created_by,
      (SELECT COUNT(*) FROM chat_group_members x WHERE x.group_id=g.id) AS member_count,
      (SELECT body FROM group_messages m WHERE m.group_id=g.id ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT created_at FROM group_messages m WHERE m.group_id=g.id ORDER BY m.id DESC LIMIT 1) AS last_at,
      (SELECT COUNT(*) FROM group_messages m WHERE m.group_id=g.id AND m.sender_id<>? AND m.id>gm.last_read_id) AS unread
    FROM chat_groups g JOIN chat_group_members gm ON gm.group_id=g.id AND gm.user_id=?
    WHERE g.workspace_id=?
    ORDER BY last_at IS NULL, last_at DESC, g.name`).all(me, me, ctx.workspaceId);
});

route('POST', '/api/groups', (req, res, ctx) => {
  const name = str(ctx.body.name, 60, 'Nombre del grupo');
  const members = activeUserIds(ctx.body.members, ctx.workspaceId).filter(id => id !== ctx.user.id);
  if (!members.length) throw bad('Elige al menos un integrante además de ti');
  const tx = db.transaction(() => {
    const gid = Number(db.prepare('INSERT INTO chat_groups(name,created_by,workspace_id) VALUES(?,?,?)').run(name, ctx.user.id, ctx.workspaceId).lastInsertRowid);
    const add = db.prepare('INSERT OR IGNORE INTO chat_group_members(group_id,user_id) VALUES(?,?)');
    add.run(gid, ctx.user.id); for (const id of members) add.run(gid, id);
    return gid;
  });
  const gid = tx();
  logActivity(ctx.user, 'CREACIÓN DE GRUPO', name);
  return groupShape(gid, ctx.user.id);
});

route('GET', '/api/groups/:id', (req, res, ctx) => { const g = groupOrFail(ctx); return groupShape(g.id, ctx.user.id); });

route('PUT', '/api/groups/:id', (req, res, ctx) => {
  const g = groupOrFail(ctx);
  if (!canManage(g, ctx)) throw forbidden('Solo quien creó el grupo o un administrador puede modificarlo');
  const b = ctx.body;
  if (b.name !== undefined) db.prepare('UPDATE chat_groups SET name=? WHERE id=?').run(str(b.name, 60, 'Nombre del grupo'), g.id);
  const add = db.prepare('INSERT OR IGNORE INTO chat_group_members(group_id,user_id,last_read_id) VALUES(?,?,(SELECT COALESCE(MAX(id),0) FROM group_messages WHERE group_id=?))');
  for (const id of activeUserIds(b.add, ctx.workspaceId)) add.run(g.id, id, g.id);
  for (const id of (Array.isArray(b.remove) ? b.remove : []).map(Number)) {
    if (id === g.created_by) continue;           // el creador no se puede expulsar
    db.prepare('DELETE FROM chat_group_members WHERE group_id=? AND user_id=?').run(g.id, id);
  }
  return groupShape(g.id, ctx.user.id);
});

route('POST', '/api/groups/:id/leave', (req, res, ctx) => {
  const g = groupOrFail(ctx);
  db.prepare('DELETE FROM chat_group_members WHERE group_id=? AND user_id=?').run(g.id, ctx.user.id);
  const left = db.prepare('SELECT COUNT(*) n FROM chat_group_members WHERE group_id=?').get(g.id).n;
  if (!left) {
    const files = db.prepare('SELECT f.stored_name FROM group_message_files f JOIN group_messages m ON m.id=f.message_id WHERE m.group_id=?').all(g.id);
    db.prepare('DELETE FROM chat_groups WHERE id=?').run(g.id); dropGroupFiles(files);
  } else if (g.created_by === ctx.user.id) {
    const next = db.prepare('SELECT user_id FROM chat_group_members WHERE group_id=? ORDER BY joined_at, user_id LIMIT 1').get(g.id);
    db.prepare('UPDATE chat_groups SET created_by=? WHERE id=?').run(next.user_id, g.id);
  }
  return { ok: true };
});

route('DELETE', '/api/groups/:id', (req, res, ctx) => {
  const g = groupOrFail(ctx);
  if (!canManage(g, ctx)) throw forbidden('Solo quien creó el grupo o un administrador puede eliminarlo');
  const files = db.prepare('SELECT f.stored_name FROM group_message_files f JOIN group_messages m ON m.id=f.message_id WHERE m.group_id=?').all(g.id);
  db.prepare('DELETE FROM chat_groups WHERE id=?').run(g.id); dropGroupFiles(files);
  logActivity(ctx.user, 'ELIMINACIÓN DE GRUPO', g.name);
  return { ok: true };
});

route('GET', '/api/groups/:id/messages', (req, res, ctx) => {
  const g = groupOrFail(ctx);
  const after = Number(ctx.query.get('after') || 0) || 0;
  const rows = db.prepare(`${GMSG_SQL} WHERE m.group_id=? AND m.id>? ORDER BY m.id LIMIT 500`).all(g.id, after);
  db.prepare('UPDATE chat_group_members SET last_read_id=(SELECT COALESCE(MAX(id),0) FROM group_messages WHERE group_id=?) WHERE group_id=? AND user_id=?').run(g.id, g.id, ctx.user.id);
  return rows;
});

route('POST', '/api/groups/:id/messages', (req, res, ctx) => {
  const g = groupOrFail(ctx), body = str(ctx.body.body, 4000, 'Mensaje');
  const id = Number(db.prepare('INSERT INTO group_messages(group_id,sender_id,body) VALUES(?,?,?)').run(g.id, ctx.user.id, body).lastInsertRowid);
  db.prepare('UPDATE chat_group_members SET last_read_id=? WHERE group_id=? AND user_id=?').run(id, g.id, ctx.user.id);
  return db.prepare(`${GMSG_SQL} WHERE m.id=?`).get(id);
});

route('POST', '/api/groups/:id/upload', async (req, res, ctx) => {
  const g = groupOrFail(ctx);
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!classify(mime)) throw bad('Tipo de archivo no permitido (solo fotos, audio y documentos)');
  const name = (ctx.query.get('name') || 'archivo').slice(0, 120).replace(/[\\/\r\n"]/g, '_') || 'archivo';
  const caption = (ctx.query.get('caption') || '').slice(0, 1000);
  const stored = randomBytes(16).toString('hex'), path = join(UPLOAD_DIR, stored);
  const size = await saveStream(req, path, MAX_UPLOAD);
  if (!size) { unlinkSync(path); throw bad('El archivo está vacío'); }
  const mid = Number(db.prepare('INSERT INTO group_messages(group_id,sender_id,body) VALUES(?,?,?)').run(g.id, ctx.user.id, caption).lastInsertRowid);
  db.prepare('INSERT INTO group_message_files(message_id,stored_name,original_name,mime,size) VALUES(?,?,?,?,?)').run(mid, stored, name, mime, size);
  db.prepare('UPDATE chat_group_members SET last_read_id=? WHERE group_id=? AND user_id=?').run(mid, g.id, ctx.user.id);
  return db.prepare(`${GMSG_SQL} WHERE m.id=?`).get(mid);
}, { raw: true });

route('DELETE', '/api/group-messages/:id', (req, res, ctx) => {
  const id = Number(ctx.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw bad('ID inválido');
  const msg = db.prepare('SELECT id,group_id,sender_id FROM group_messages WHERE id=?').get(id);
  if (!msg || !isMember(msg.group_id, ctx.user.id)) throw notFound('Mensaje no encontrado');
  if (msg.sender_id !== ctx.user.id && ctx.user.role !== 'ADMIN') throw forbidden('Solo puedes borrar tus propios mensajes');
  const files = db.prepare('SELECT stored_name FROM group_message_files WHERE message_id=?').all(id);
  db.prepare('DELETE FROM group_messages WHERE id=?').run(id); dropGroupFiles(files);
  return { ok: true, id };
});

route('GET', '/api/group-files/:id', (req, res, ctx) => {
  const f = db.prepare(`SELECT f.*, m.group_id FROM group_message_files f JOIN group_messages m ON m.id=f.message_id WHERE f.id=?`).get(Number(ctx.params.id));
  if (!f || !isMember(f.group_id, ctx.user.id)) throw notFound();
  return serveStored(req, res, ctx, f);
});

route('GET', '/api/config', () => ({ maxUploadMb: MAX_UPLOAD_MB, aiExtensions: AI_EXT, aiDocChars: MAX_DOC_CHARS }));

route('GET', '/api/notifications', (req, res, ctx) => ({
  unreadMessages: db.prepare('SELECT COUNT(*) n FROM messages WHERE recipient_id=? AND read_at IS NULL AND sender_id IN (SELECT user_id FROM workspace_members WHERE workspace_id=?)').get(ctx.user.id, ctx.workspaceId).n
    + db.prepare('SELECT COUNT(*) n FROM group_messages m JOIN chat_group_members gm ON gm.group_id=m.group_id AND gm.user_id=? JOIN chat_groups g ON g.id=m.group_id AND g.workspace_id=? WHERE m.sender_id<>? AND m.id>gm.last_read_id').get(ctx.user.id, ctx.workspaceId, ctx.user.id).n,
}));
route('GET', '/api/ai/models', async () => {
  try {
    const r = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error();
    return { online: true, models: (await r.json()).models.map(m => m.name) };
  } catch { return { online: false, models: [] }; }
});

// Sube un documento para la IA: se guarda en el servidor y se extrae su texto.
route('POST', '/api/ai/files', async (req, res, ctx) => {
  const name = (ctx.query.get('name') || 'documento').slice(0, 120).replace(/[\\/\r\n"]/g, '_') || 'documento';
  const ext = extOf(name);
  if (!AI_EXT.includes(ext)) throw bad('La IA acepta documentos (PDF, Word, Excel, PowerPoint, TXT, CSV, código…). No acepta fotos ni videos.');
  const stored = randomBytes(16).toString('hex'), path = join(UPLOAD_DIR, stored);
  const size = await saveStream(req, path, MAX_UPLOAD);
  if (!size) { unlinkSync(path); throw bad('El archivo está vacío'); }
  let text;
  try { text = await extractText(path, name); } catch (e) { try { unlinkSync(path); } catch {} throw bad(e.message); }
  const id = Number(db.prepare('INSERT INTO ai_files(user_id,stored_name,original_name,size,text) VALUES(?,?,?,?,?)').run(ctx.user.id, stored, name, size, text).lastInsertRowid);
  return { id, name, size, chars: text.length, truncated: text.length > MAX_DOC_CHARS };
}, { raw: true });

route('DELETE', '/api/ai/files/:id', (req, res, ctx) => {
  const id = Number(ctx.params.id);
  const f = db.prepare('SELECT stored_name FROM ai_files WHERE id=? AND user_id=?').get(id, ctx.user.id);
  if (!f) throw notFound('Documento no encontrado');
  db.prepare('DELETE FROM ai_files WHERE id=? AND user_id=?').run(id, ctx.user.id);
  try { unlinkSync(join(UPLOAD_DIR, f.stored_name)); } catch {}
  return { ok: true };
});

route('GET', '/api/ai/history', (req, res, ctx) =>
  db.prepare('SELECT role,content,file_name FROM ai_messages WHERE user_id=? ORDER BY id DESC LIMIT 100').all(ctx.user.id).reverse());
route('DELETE', '/api/ai/history', (req, res, ctx) => { db.prepare('DELETE FROM ai_messages WHERE user_id=?').run(ctx.user.id); return { ok: true }; });
const saveAi = (uid, role, content, fileName) => {
  if (!content || !content.trim()) return;
  db.prepare('INSERT INTO ai_messages(user_id,role,content,file_name) VALUES(?,?,?,?)').run(uid, role, content.slice(0, 40000), fileName || null);
  db.prepare('DELETE FROM ai_messages WHERE user_id=? AND id NOT IN (SELECT id FROM ai_messages WHERE user_id=? ORDER BY id DESC LIMIT 200)').run(uid, uid);
};
const aiPending = new Map();   // userId -> { action, data, expires }
const aiDraft = new Map();     // userId -> { text, expires }  (petición incompleta a la que el usuario responderá)
const TRIGGER_VERB = /\b(agreg\w*|añad\w*|anad\w*|crea\w*|registr\w*|insert\w*|sum[ae]\w*|increment\w*|alta|dar de alta|da de alta|mete|incorpora\w*|quiero|necesito|puedes|podr[ií]as)\b/i;
const TRIGGER_NOUN = /\b(producto\w*|proveedor\w*|inventario|art[ií]culo\w*|unidades|piezas|existencias|stock)\b/i;
const CONFIRM_RX = /^\s*(s[ií]|confirm\w*|ok|dale|adelante|acepto|hazlo|guarda\w*)\W*$/i;
const CANCEL_RX = /^\s*(no|cancel\w*|descarta\w*|olvida\w*)\W*$/i;
const ACTION_SCHEMA = { type: 'object', required: ['action'], properties: {
  action: { type: 'string', enum: ['none', 'add_product', 'add_supplier', 'add_stock'] },
  name: { type: 'string' }, code: { type: 'string' }, description: { type: 'string' },
  quantity: { type: 'number' }, min_stock: { type: 'number' }, unit_price: { type: 'number' }, supplier: { type: 'string' },
  contact: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' } } };
const ACTION_PROMPT = 'Extrae la acción de inventario que pide el usuario y responde SOLO con JSON.\n'
  + 'add_product = crear un producto NUEVO (name = nombre del producto).\n'
  + 'add_supplier = crear un proveedor nuevo (name = nombre de la empresa; contact = persona de contacto).\n'
  + 'add_stock = sumar unidades a un producto que YA existe (name = nombre o código del producto; quantity = unidades a sumar).\n'
  + 'Si no pide ninguna de esas tres cosas, action = "none". No inventes datos: deja vacío ("") o 0 lo que el usuario no dijo.';

const streamText = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write(JSON.stringify({ message: { role: 'assistant', content: text }, done: false }) + '\n');
  res.end(JSON.stringify({ done: true }) + '\n');
};
const money = (n) => `$${Number(n).toFixed(2)}`;
const cleanStr = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cleanInt = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 ? n : 0; };
const cleanNum = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };

async function extractAction(model, text) {
  // Algunos modelos/versiones de Ollama no aceptan esquemas JSON. Reintenta
  // con el modo JSON básico para que una petición de inventario no se pierda.
  for (const format of [ACTION_SCHEMA, 'json']) {
    try {
      const r = await fetch(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ model, ...noThink(model), stream: false, format, options: { temperature: 0, num_ctx: 2048 },
          messages: [{ role: 'system', content: ACTION_PROMPT }, { role: 'user', content: text.slice(0, 1500) }] }) });
      if (!r.ok) continue;
      const j = JSON.parse((await r.json()).message?.content || '{}');
      if (j && typeof j === 'object' && ['none', 'add_product', 'add_supplier', 'add_stock'].includes(j.action)) return j;
    } catch {}
  }
  return null;
}

function findProducts(term, workspaceId) {
  const t = term.trim(); if (!t) return [];
  let rows = db.prepare('SELECT id,code,name,quantity,marketplace_product_id FROM products WHERE workspace_id=? AND active=1 AND (code=? COLLATE NOCASE OR name=? COLLATE NOCASE)').all(workspaceId, t, t);
  if (!rows.length) rows = db.prepare("SELECT id,code,name,quantity,marketplace_product_id FROM products WHERE workspace_id=? AND active=1 AND name LIKE ? ESCAPE '\\' LIMIT 6").all(workspaceId, `%${t.replace(/[\\%_]/g, '\\$&')}%`);
  return rows;
}

// Devuelve el texto de respuesta si el mensaje era una acción; null si debe seguir al modelo normal.
async function handleAiAction(ctx, model, text) {
  const uid = ctx.user.id, now = Date.now();
  const pend = aiPending.get(uid);
  if (pend && pend.expires > now) {
    if (CONFIRM_RX.test(text)) { aiPending.delete(uid); return runAiAction(ctx, pend); }
    if (CANCEL_RX.test(text)) { aiPending.delete(uid); return 'Listo, cancelé la acción. No se guardó nada.'; }
  } else if (pend) aiPending.delete(uid);

  const draft = aiDraft.get(uid);
  const isTrigger = TRIGGER_VERB.test(text) && TRIGGER_NOUN.test(text);
  let full = text;
  if (draft && draft.expires > now && !isTrigger && !CONFIRM_RX.test(text) && !CANCEL_RX.test(text)) full = `${draft.text}. ${text}`;
  else if (!isTrigger) return null;
  aiDraft.delete(uid);

  if (ctx.user.role === 'INVITADO') return 'Tu rol (Invitado) no permite modificar el inventario. Pídele a un administrador que lo haga.';
  const x = await extractAction(model, full);
  if (!x) return 'Detecté que quieres modificar el inventario, pero no pude interpretar los datos. Inténtalo con: "Agrega el producto Tornillo, 50 unidades, mínimo 10 y precio 1.50".';
  if (!['add_product', 'add_supplier', 'add_stock'].includes(x.action)) return null;

  const missing = (what, example) => { aiDraft.set(uid, { text: full, expires: now + 5 * 60_000 }); return `${what} Por ejemplo: "${example}"`; };
  if (x.action === 'add_product') {
    const name = cleanStr(x.name, 160);
    if (!name) return missing('Para agregar un producto necesito al menos el nombre.', 'agrega el producto Tornillo, 50 unidades, mínimo 10, precio 1.5, proveedor Acme');
    const data = { name, code: cleanStr(x.code, 60), description: cleanStr(x.description, 2000), quantity: cleanInt(x.quantity), minStock: cleanInt(x.min_stock), unitPrice: cleanNum(x.unit_price), supplier: cleanStr(x.supplier, 160) };
    aiPending.set(uid, { action: 'add_product', data, expires: now + 10 * 60_000 });
    return `Voy a agregar este producto al inventario:\n• Nombre: ${data.name}\n• Código: ${data.code || '(se generará automáticamente)'}\n• Descripción: ${data.description || '-'}\n• Existencias: ${data.quantity}\n• Stock mínimo: ${data.minStock}\n• Precio unitario: ${money(data.unitPrice)}\n• Proveedor: ${data.supplier || '-'}\n\nEscribe "confirmar" para guardarlo o "cancelar" para descartarlo.`;
  }
  if (x.action === 'add_supplier') {
    const name = cleanStr(x.name, 180);
    if (!name) return missing('Para agregar un proveedor necesito al menos el nombre de la empresa.', 'agrega el proveedor Acme, contacto Juan Pérez, teléfono 555 123 4567, correo juan@acme.com');
    const data = { name, contact: cleanStr(x.contact, 160), phone: cleanStr(x.phone, 50), email: cleanStr(x.email, 180) };
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return missing(`El correo "${data.email}" no parece válido.`, 'agrega el proveedor Acme, correo juan@acme.com');
    aiPending.set(uid, { action: 'add_supplier', data, expires: now + 10 * 60_000 });
    return `Voy a agregar este proveedor:\n• Empresa: ${data.name}\n• Contacto: ${data.contact || '-'}\n• Teléfono: ${data.phone || '-'}\n• Correo: ${data.email || '-'}\n\nEscribe "confirmar" para guardarlo o "cancelar" para descartarlo.`;
  }
  // add_stock
  const term = cleanStr(x.name, 160) || cleanStr(x.code, 60), qty = cleanInt(x.quantity);
  if (!term || qty < 1) return missing('Para sumar existencias necesito el producto y cuántas unidades agregar.', 'suma 20 unidades al producto Tornillo');
  const found = findProducts(term, ctx.workspaceId);
  if (!found.length) return `No encontré ningún producto activo llamado "${term}". Si es nuevo, pídeme "agrega el producto ${term}" y lo registro.`;
  if (found.length > 1) return `Encontré varios productos parecidos: ${found.map(p => `${p.name} (${p.code})`).join(', ')}. Dime cuál con su nombre completo o su código.`;
  const p = found[0];
  if (p.marketplace_product_id) return `"${p.name}" es una publicación de vendedor. Cambia sus existencias desde el módulo Vendedores para que Mercadito también se actualice.`;
  aiPending.set(uid, { action: 'add_stock', data: { id: p.id, qty, workspaceId: ctx.workspaceId }, expires: now + 10 * 60_000 });
  return `Voy a sumar ${qty} unidades a "${p.name}" (${p.code}): pasará de ${p.quantity} a ${p.quantity + qty}.\n\nEscribe "confirmar" para aplicarlo o "cancelar" para descartarlo.`;
}

function runAiAction(ctx, pend) {
  const d = pend.data;
  try {
    if (pend.action === 'add_product') {
      let code = d.code;
      if (!code) { const n = (db.prepare('SELECT COALESCE(MAX(id),0)+1 AS n FROM products').get().n); code = `PROD-${String(n).padStart(3, '0')}`; while (db.prepare('SELECT 1 FROM products WHERE workspace_id=? AND code=?').get(ctx.workspaceId, code)) code += 'X'; }
      db.prepare('INSERT INTO products(code,name,description,quantity,min_stock,unit_price,supplier,active,workspace_id) VALUES(?,?,?,?,?,?,?,1,?)').run(code, d.name, d.description, d.quantity, d.minStock, d.unitPrice, d.supplier, ctx.workspaceId);
      logActivity(ctx.user, 'ALTA DE PRODUCTO (IA)', `${code} - ${d.name}`);
      return `Listo: agregué el producto "${d.name}" con código ${code}. Ya aparece en Productos e Inventario.`;
    }
    if (pend.action === 'add_supplier') {
      db.prepare('INSERT INTO suppliers(name,contact,phone,email,workspace_id) VALUES(?,?,?,?,?)').run(d.name, d.contact, d.phone, d.email, ctx.workspaceId);
      logActivity(ctx.user, 'ALTA DE PROVEEDOR (IA)', d.name);
      return `Listo: agregué al proveedor "${d.name}". Ya aparece en Proveedores.`;
    }
    const p = db.prepare('SELECT id,code,name,quantity,marketplace_product_id FROM products WHERE id=? AND workspace_id=? AND active=1').get(d.id, ctx.workspaceId);
    if (!p) return 'Ese producto ya no existe o está inactivo, no hice cambios.';
    if (p.marketplace_product_id) return `"${p.name}" es una publicación de vendedor. Cambia sus existencias desde el módulo Vendedores para mantener Mercadito sincronizado.`;
    db.prepare('UPDATE products SET quantity=quantity+?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?').run(d.qty, p.id, ctx.workspaceId);
    logActivity(ctx.user, 'EDICIÓN DE PRODUCTO (IA)', `${p.code}: +${d.qty} unidades`);
    return `Listo: "${p.name}" ahora tiene ${p.quantity + d.qty} unidades.`;
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return 'Ya existe un producto con ese código, no hice cambios.';
    console.error(e); return 'No pude guardarlo por un error interno. No se hicieron cambios.';
  }
}

route('POST', '/api/ai/chat', async (req, res, ctx) => {
  const { model, messages } = ctx.body;
  if (typeof model !== 'string' || !/^[\w.:\/-]{1,100}$/.test(model)) throw bad('Modelo inválido');
  if (!Array.isArray(messages) || !messages.length || messages.length > 60) throw bad('Mensajes inválidos');
  const ids = [...new Set(messages.flatMap(m => Array.isArray(m.fileIds) ? m.fileIds : []).map(Number).filter(Number.isInteger))].slice(0, 5);
  const docs = ids.map(id => db.prepare('SELECT original_name,text FROM ai_files WHERE id=? AND user_id=?').get(id, ctx.user.id)).filter(Boolean);
  const per = docs.length ? Math.floor(MAX_DOC_CHARS / docs.length) : 0;
  const docText = docs.map(d => `\n\n[Documento: ${d.original_name}${d.text.length > per ? ' (recortado)' : ''}]\n${d.text.slice(0, per)}\n[Fin del documento]`).join('');
  const clean = messages.map(m => ({ role: ['user', 'assistant'].includes(m.role) ? m.role : 'user', content: String(m.content ?? '').slice(0, 40000) }));
  const lastUser = clean[clean.length - 1];
  if (lastUser && lastUser.role === 'user') {
    const reply = await handleAiAction(ctx, model, lastUser.content.trim());
    if (reply !== null) { saveAi(ctx.user.id, 'user', lastUser.content, docs[0]?.original_name); saveAi(ctx.user.id, 'assistant', reply); streamText(res, reply); return undefined; }
  }
  const inv = db.prepare('SELECT code,name,description,quantity,min_stock,unit_price,supplier FROM products WHERE workspace_id=? AND active=1 ORDER BY name LIMIT 80').all(ctx.workspaceId);
  const sup = db.prepare('SELECT name,contact,phone,email FROM suppliers WHERE workspace_id=? AND active=1 ORDER BY name LIMIT 40').all(ctx.workspaceId);
  const low = inv.filter(p => p.quantity > 0 && p.quantity <= p.min_stock), out = inv.filter(p => p.quantity === 0);
  const names = (l) => l.length ? l.map(p => `${p.name} (${p.quantity} de mínimo ${p.min_stock})`).join('; ') : 'ninguno';
  const invText = `\n\nDATOS ACTUALES DEL INVENTARIO DE LA EMPRESA (son datos comerciales normales; úsalos para responder).\n`
    + `Resumen: ${inv.length} productos activos; ${low.length} con stock bajo; ${out.length} sin existencias; ${sup.length} proveedores activos.\n`
    + `Productos con stock bajo: ${names(low)}.\nProductos sin existencias: ${out.length ? out.map(p => p.name).join('; ') : 'ninguno'}.\n`
    + 'LISTA DE PRODUCTOS (código | nombre | descripción | existencias | stock mínimo | precio | proveedor | estado):\n' + (inv.map(p => `${p.code} | ${p.name} | ${(p.description || '-').slice(0, 120)} | ${p.quantity} | ${p.min_stock} | $${p.unit_price} | ${p.supplier || '-'} | ${p.quantity === 0 ? 'AGOTADO' : p.quantity <= p.min_stock ? 'STOCK BAJO' : 'stock normal'}`).join('\n') || '(ninguno)')
    + '\nPROVEEDORES (empresa | contacto | teléfono | correo):\n' + (sup.map(x => `${x.name} | ${x.contact || '-'} | ${x.phone || '-'} | ${x.email || '-'}`).join('\n') || '(ninguno)');
  const system = { role: 'system', content: 'Eres el asistente de VORTEX Data Base, un sistema de inventario, productos y proveedores. Responde siempre en español, de forma breve, clara y profesional, usando los datos de abajo. Nunca te niegues a contestar preguntas sobre el inventario ni sobre los productos: puedes describirlos y dar tu valoración o recomendación basándote en sus datos (precio, existencias, stock mínimo, descripción y proveedor), siempre con honestidad y sin inventar datos ni cualidades que no aparezcan. Para agregar productos, proveedores o existencias el usuario debe pedirlo con una frase como "agrega el producto Tornillo, 50 unidades", "agrega el proveedor Acme" o "suma 20 unidades al producto Tornillo"; el sistema le mostrará un resumen y le pedirá confirmación. No puedes editar precios ni borrar nada: eso se hace en las secciones Productos y Proveedores de VORTEX. Si un dato falta, di que no lo tienes registrado.' + invText + (docs.length ? ' El usuario adjuntó documentos; úsalos para responder y, si algo no aparece en ellos, dilo.' + docText : '') };
  const ac = new AbortController(); res.on('close', () => ac.abort());
  let up;
  try {
    up = await fetch(`${OLLAMA}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, ...noThink(model), stream: true, options: { num_ctx: NUM_CTX, temperature: 0.2 }, messages: [system, ...clean] }), signal: ac.signal });
  } catch { throw new HttpError(503, 'No se pudo conectar con Ollama. ¿Está en ejecución? (ollama serve)'); }
  if (!up.ok) throw new HttpError(502, `Ollama respondió ${up.status}: ${(await up.text()).slice(0, 200)}`);
  const lastMsg = messages[messages.length - 1];
  if (lastMsg && lastMsg.role === 'user') saveAi(ctx.user.id, 'user', String(lastMsg.content ?? ''), docs[0]?.original_name);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
  let reply = '', buf = ''; const dec = new TextDecoder();
  const collect = (line) => { try { reply += JSON.parse(line).message?.content || ''; } catch {} };
  try {
    for await (const chunk of up.body) {
      res.write(chunk);
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      lines.forEach(l => l.trim() && collect(l));
    }
  } catch {}
  if (buf.trim()) collect(buf);
  saveAi(ctx.user.id, 'assistant', reply);
  res.end(); return undefined;
});
const CALL_LIMIT = 4;
const CALL_HEARTBEAT_MS = 30_000;
const CALL_LIFETIME_MS = 4 * 60 * 60 * 1000;
const callRoomShape = (room) => ({
  id: room.id, code: room.code, name: room.name, created_by: room.created_by,
  created_at: room.created_at, status: room.status
});
const callParticipantIsActive = (callId, userId, now = Date.now()) => !!db.prepare(
  'SELECT 1 FROM call_participants WHERE call_id=? AND user_id=? AND left_at IS NULL AND last_seen_at>?'
).get(callId, userId, now - CALL_HEARTBEAT_MS);
const callRoomFor = (ctx, id) => db.prepare(
  'SELECT * FROM call_rooms WHERE id=? AND workspace_id=?'
).get(id, ctx.workspaceId);

route('GET', '/api/calls/config', (req, res, ctx) => {
  const urls = String(process.env.VORTEX_TURN_URLS || '').split(',').map(x => x.trim()).filter(Boolean);
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (urls.length && process.env.VORTEX_TURN_USERNAME && process.env.VORTEX_TURN_CREDENTIAL) {
    iceServers.push({ urls, username: process.env.VORTEX_TURN_USERNAME, credential: process.env.VORTEX_TURN_CREDENTIAL });
  }
  return { iceServers, hasTurn: iceServers.length > 1, maxParticipants: CALL_LIMIT };
});

route('GET', '/api/calls', (req, res, ctx) => {
  const now = Date.now();
  db.prepare("UPDATE call_rooms SET status='ENDED' WHERE status='ACTIVE' AND expires_at<=?").run(now);
  db.prepare("DELETE FROM call_signals WHERE call_id IN (SELECT id FROM call_rooms WHERE status='ENDED')").run();
  db.prepare('DELETE FROM call_rooms WHERE expires_at<?').run(now - 7 * 24 * 60 * 60 * 1000);
  return db.prepare(`SELECT r.id,r.code,r.name,r.created_by,u.username AS creator_name,r.created_at,
    (SELECT COUNT(*) FROM call_participants p WHERE p.call_id=r.id AND p.left_at IS NULL AND p.last_seen_at>?) AS participant_count
    FROM call_rooms r JOIN users u ON u.id=r.created_by
    WHERE r.workspace_id=? AND r.status='ACTIVE' AND r.expires_at>?
      AND EXISTS(SELECT 1 FROM call_participants p WHERE p.call_id=r.id AND p.left_at IS NULL AND p.last_seen_at>?)
    ORDER BY r.created_at DESC LIMIT 30`).all(now - CALL_HEARTBEAT_MS, ctx.workspaceId, now, now - CALL_HEARTBEAT_MS);
});

route('POST', '/api/calls', (req, res, ctx) => {
  const now = Date.now();
  const name = ctx.body.name === undefined || !String(ctx.body.name).trim()
    ? `Reunión de ${ctx.user.username}` : str(ctx.body.name, 70, 'Nombre de la reunión');
  let id = randomBytes(16).toString('hex');
  let code = randomBytes(8).toString('hex').toUpperCase();
  while (db.prepare('SELECT 1 FROM call_rooms WHERE id=? OR code=?').get(id, code)) {
    id = randomBytes(16).toString('hex'); code = randomBytes(8).toString('hex').toUpperCase();
  }
  db.prepare('DELETE FROM call_signals WHERE created_at<?').run(now - 24 * 60 * 60 * 1000);
  db.prepare("UPDATE call_rooms SET status='ENDED' WHERE status='ACTIVE' AND expires_at<=?").run(now);
  db.prepare("INSERT INTO call_rooms(id,code,workspace_id,created_by,name,status,created_at,expires_at) VALUES(?,?,?,?,?,'ACTIVE',?,?)")
    .run(id, code, ctx.workspaceId, ctx.user.id, name, now, now + CALL_LIFETIME_MS);
  db.prepare('INSERT INTO call_participants(call_id,user_id,joined_at,last_seen_at) VALUES(?,?,?,?)')
    .run(id, ctx.user.id, now, now);
  logActivity(ctx.user, 'CREACIÓN DE VIDEOLLAMADA', name);
  return { ...callRoomShape({ id, code, name, created_by: ctx.user.id, created_at: now, status: 'ACTIVE' }), participant_count: 1 };
});

route('POST', '/api/calls/join', (req, res, ctx) => {
  const code = str(String(ctx.body.code || '').trim().replace(/[\s-]/g, '').toUpperCase(), 32, 'Código de reunión');
  const now = Date.now();
  const room = db.prepare('SELECT * FROM call_rooms WHERE code=? AND workspace_id=?').get(code, ctx.workspaceId);
  if (!room || room.status !== 'ACTIVE' || room.expires_at <= now) throw notFound('No se encontró una reunión activa con ese código en tu base de trabajo.');
  const existing = db.prepare('SELECT left_at,last_seen_at FROM call_participants WHERE call_id=? AND user_id=?').get(room.id, ctx.user.id);
  const alreadyActive = !!existing && existing.left_at === null && existing.last_seen_at > now - CALL_HEARTBEAT_MS;
  const count = db.prepare('SELECT COUNT(*) n FROM call_participants WHERE call_id=? AND left_at IS NULL AND last_seen_at>?').get(room.id, now - CALL_HEARTBEAT_MS).n;
  if (!alreadyActive && count >= CALL_LIMIT) throw bad(`La reunión ya alcanzó el límite de ${CALL_LIMIT} participantes.`);
  if (existing && !alreadyActive) db.prepare('DELETE FROM call_signals WHERE call_id=? AND (sender_id=? OR target_id=?)').run(room.id, ctx.user.id, ctx.user.id);
  db.prepare(`INSERT INTO call_participants(call_id,user_id,joined_at,last_seen_at,left_at) VALUES(?,?,?,?,NULL)
    ON CONFLICT(call_id,user_id) DO UPDATE SET joined_at=excluded.joined_at,last_seen_at=excluded.last_seen_at,left_at=NULL`)
    .run(room.id, ctx.user.id, now, now);
  return { ...callRoomShape(room), participant_count: Math.min(CALL_LIMIT, count + (alreadyActive ? 0 : 1)) };
});

route('GET', '/api/calls/:id/state', (req, res, ctx) => {
  const room = callRoomFor(ctx, ctx.params.id);
  if (!room) throw notFound('Reunión no encontrada.');
  if (room.status !== 'ACTIVE' || room.expires_at <= Date.now()) {
    db.prepare("UPDATE call_rooms SET status='ENDED' WHERE id=?").run(room.id);
    db.prepare('DELETE FROM call_signals WHERE call_id=?').run(room.id);
    return { status: 'ENDED', participants: [], signals: [] };
  }
  const now = Date.now();
  if (!callParticipantIsActive(room.id, ctx.user.id, now)) throw forbidden('No formas parte de esta reunión. Vuelve a entrar con el código.');
  db.prepare('UPDATE call_participants SET last_seen_at=? WHERE call_id=? AND user_id=? AND left_at IS NULL').run(now, room.id, ctx.user.id);
  const participants = db.prepare(`SELECT p.user_id,u.username,p.joined_at FROM call_participants p
    JOIN users u ON u.id=p.user_id WHERE p.call_id=? AND p.left_at IS NULL AND p.last_seen_at>?
    ORDER BY p.joined_at,p.user_id`).all(room.id, now - CALL_HEARTBEAT_MS);
  const after = Math.max(0, Math.floor(Number(ctx.query.get('after')) || 0));
  const signalRows = db.prepare(`SELECT s.id,s.sender_id,u.username AS sender_name,s.kind,s.payload,s.created_at
    FROM call_signals s JOIN users u ON u.id=s.sender_id
    WHERE s.call_id=? AND s.target_id=? AND s.id>? ORDER BY s.id LIMIT 120`).all(room.id, ctx.user.id, after);
  const signals = signalRows.map(s => ({ ...s, payload: JSON.parse(s.payload) }));
  return { status: 'ACTIVE', room: callRoomShape(room), participants, signals };
});

route('POST', '/api/calls/:id/signals', (req, res, ctx) => {
  const room = callRoomFor(ctx, ctx.params.id);
  if (!room || room.status !== 'ACTIVE' || room.expires_at <= Date.now()) throw notFound('La reunión ya no está activa.');
  const now = Date.now();
  if (!callParticipantIsActive(room.id, ctx.user.id, now)) throw forbidden('No formas parte de esta reunión.');
  const targetId = wholeNumber(ctx.body.targetId, 'Participante de destino');
  if (targetId === ctx.user.id || !callParticipantIsActive(room.id, targetId, now)) throw notFound('El otro participante ya no está en la reunión.');
  const kind = String(ctx.body.kind || '');
  if (!['offer','answer','ice'].includes(kind)) throw bad('Tipo de señal inválido.');
  const payload = ctx.body.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw bad('Señal inválida.');
  const encoded = JSON.stringify(payload);
  if (encoded.length > 30_000) throw bad('La señal supera el tamaño permitido.');
  const result = db.prepare('INSERT INTO call_signals(call_id,sender_id,target_id,kind,payload,created_at) VALUES(?,?,?,?,?,?)')
    .run(room.id, ctx.user.id, targetId, kind, encoded, now);
  return { ok: true, id: Number(result.lastInsertRowid) };
});

route('POST', '/api/calls/:id/leave', (req, res, ctx) => {
  const room = callRoomFor(ctx, ctx.params.id);
  if (!room) return { ok: true };
  const now = Date.now();
  db.prepare('UPDATE call_participants SET left_at=?,last_seen_at=? WHERE call_id=? AND user_id=? AND left_at IS NULL').run(now, now, room.id, ctx.user.id);
  const remaining = db.prepare('SELECT COUNT(*) n FROM call_participants WHERE call_id=? AND left_at IS NULL AND last_seen_at>?').get(room.id, now - CALL_HEARTBEAT_MS).n;
  if (!remaining) {
    db.prepare("UPDATE call_rooms SET status='ENDED' WHERE id=?").run(room.id);
    db.prepare('DELETE FROM call_signals WHERE call_id=?').run(room.id);
  }
  return { ok: true };
});

route('POST', '/api/calls/:id/end', (req, res, ctx) => {
  const room = callRoomFor(ctx, ctx.params.id);
  if (!room) throw notFound('Reunión no encontrada.');
  if (room.created_by !== ctx.user.id && ctx.user.role !== 'ADMIN') throw forbidden('Solo quien creó la reunión o un administrador puede finalizarla para todos.');
  const now = Date.now();
  db.prepare("UPDATE call_rooms SET status='ENDED' WHERE id=?").run(room.id);
  db.prepare('UPDATE call_participants SET left_at=COALESCE(left_at,?),last_seen_at=? WHERE call_id=?').run(now, now, room.id);
  db.prepare('DELETE FROM call_signals WHERE call_id=?').run(room.id);
  logActivity(ctx.user, 'FINALIZACIÓN DE VIDEOLLAMADA', room.name);
  return { ok: true };
});
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const r = routes.find(r => r.method === req.method && r.rx.test(url.pathname));
    if (!r) throw notFound();
    const m = r.rx.exec(url.pathname);
    const ctx = { params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])), query: url.searchParams, body: {}, user: userFromToken(cookieToken(req)) };
    if (r.auth && !ctx.user) throw new HttpError(401, 'Inicia sesión');
    if (r.auth && ctx.user) {
      let active = db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(ctx.user.id);
      if (!active?.current_workspace_id) { createPersonalWorkspace(ctx.user.id, ctx.user.username); active = db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(ctx.user.id); }
      const member = db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?').get(active.current_workspace_id, ctx.user.id);
      if (!member) { createPersonalWorkspace(ctx.user.id, ctx.user.username); active = db.prepare('SELECT current_workspace_id FROM users WHERE id=?').get(ctx.user.id); }
      ctx.workspaceId = active.current_workspace_id;
    }
    if (!r.raw && req.method !== 'GET' && req.method !== 'DELETE') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json') && req.method === 'POST' && r.rx.source !== '^/api/logout$') throw bad('Content-Type debe ser application/json');
      ctx.body = await readJson(req);
    }
    const out = await r.handler(req, res, ctx);
    if (out !== undefined && !res.headersSent) send(res, 200, out, res.getHeader('Set-Cookie') ? { 'Set-Cookie': res.getHeader('Set-Cookie') } : {});
  } catch (e) {
    if (res.headersSent) return res.end();
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'Error interno' });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`VORTEX API en http://127.0.0.1:${PORT}  |  BD: ${DB_PATH}  |  Ollama: ${OLLAMA}`));
