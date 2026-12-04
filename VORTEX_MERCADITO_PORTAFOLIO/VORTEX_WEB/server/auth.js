import { pbkdf2Sync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { db } from './db.js';

// Mismos parámetros que PasswordUtils.java -> los hashes de la app Java funcionan aquí.
const ITER = 310_000, KEYLEN = 32;
export const newSalt = () => randomBytes(16).toString('base64');
export const hashPassword = (pw, salt) =>
  pbkdf2Sync(pw, Buffer.from(salt, 'base64'), ITER, KEYLEN, 'sha256').toString('base64');
export function verifyPassword(pw, hash, salt) {
  const a = Buffer.from(hash, 'base64'), b = Buffer.from(hashPassword(pw, salt), 'base64');
  return a.length === b.length && timingSafeEqual(a, b);
}

const sha = t => createHash('sha256').update(t).digest('hex');
const TTL = 8 * 3600 * 1000;

export function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO web_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)')
    .run(sha(token), userId, Date.now() + TTL);
  return token;
}
export function destroySession(token) {
  if (token) db.prepare('DELETE FROM web_sessions WHERE token_hash=?').run(sha(token));
}
export function userFromToken(token) {
  if (!token) return null;
  const row = db.prepare(`SELECT u.id,u.username,u.role FROM web_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND u.is_active=1`).get(sha(token), Date.now());
  return row || null;
}
export const cookieOpts = `HttpOnly; SameSite=Strict; Path=/; Max-Age=${TTL / 1000}${process.env.COOKIE_SECURE === '1' ? '; Secure' : ''}`;

// Freno simple contra fuerza bruta (por IP+usuario)
const fails = new Map();
export function loginBlocked(key) {
  const f = fails.get(key); return f && f.n >= 5 && Date.now() - f.t < 60_000;
}
export function loginFailed(key) {
  const f = fails.get(key); fails.set(key, { n: (f && Date.now() - f.t < 60_000 ? f.n : 0) + 1, t: Date.now() });
}
export const loginOk = key => fails.delete(key);
