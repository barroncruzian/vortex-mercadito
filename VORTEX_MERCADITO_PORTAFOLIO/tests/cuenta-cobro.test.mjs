// Cifrado en reposo de la cuenta de cobro (CLABE) y validaciones.
import { createDecipheriv } from 'node:crypto';
import { Client, check, finish, clabeValida } from './lib.mjs';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch { console.log('SKIP - requiere node:sqlite (Node 22+) para inspeccionar la base de datos'); process.exit(0); }

const BUENA = clabeValida();
const MALA = BUENA.slice(0, 17) + ((Number(BUENA[17]) + 1) % 10);
const u = new Client(), otro = new Client();
await u.post('/setup', { username: 'IAN', password: 'password123' });
await otro.post('/register', { username: 'otro', password: 'password123' });

check((await u.get('/marketplace/payout')).data.configured === false, 'sin cuenta al inicio');
check((await u.put('/marketplace/payout', { holder: 'Ian', clabe: BUENA })).status === 400, 'titular demasiado corto se rechaza');
check((await u.put('/marketplace/payout', { holder: 'Ian Barron', clabe: MALA })).status === 400, 'dígito verificador incorrecto se rechaza');
check((await u.put('/marketplace/payout', { holder: 'Ian Barron', clabe: '4111111111111111' })).status === 400, 'un número de tarjeta se rechaza');
let r = await u.put('/marketplace/payout', { holder: 'Ian Barron', clabe: BUENA.replace(/^(...)(...)/, '$1 $2 ') });
check(r.status === 200 && !r.text.includes(BUENA), 'CLABE válida aceptada y la respuesta no la incluye completa');
r = await u.get('/marketplace/payout');
check(!r.text.includes(BUENA) && r.data.last4 === BUENA.slice(-4), 'solo se devuelven titular y últimos 4 dígitos');
check((await otro.get('/marketplace/payout')).data.configured === false, 'otro usuario no ve la cuenta');

const db = new DatabaseSync(process.env.VORTEX_DB, { readOnly: true });
const fila = db.prepare('SELECT * FROM seller_payout_accounts').get();
check(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/.test(fila.account_hex), 'se guarda como iv:etiqueta:cifrado en hexadecimal');
check(!JSON.stringify(fila).includes(BUENA), 'la CLABE en claro no aparece en la base de datos');
const [iv, tag, enc] = fila.account_hex.split(':').map(h => Buffer.from(h, 'hex'));
const dec = createDecipheriv('aes-256-gcm', Buffer.from(process.env.VORTEX_DATA_KEY, 'base64'), iv); dec.setAuthTag(tag);
check(Buffer.concat([dec.update(enc), dec.final()]).toString() === BUENA, 'con la clave correcta se descifra (AES-256-GCM)');
const mala = createDecipheriv('aes-256-gcm', Buffer.alloc(32, 1), iv); mala.setAuthTag(tag);
let fallo = false; try { Buffer.concat([mala.update(enc), mala.final()]); } catch { fallo = true; }
check(fallo, 'con otra clave no se puede descifrar');
const log = await u.get('/activity');
check(!log.text.includes(BUENA), 'el registro de actividad no contiene la CLABE');
check((await u.del('/marketplace/payout')).data.configured === false, 'se puede eliminar la cuenta');
finish();
