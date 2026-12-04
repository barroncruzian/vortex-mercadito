// Aislamiento entre bases de trabajo: chat, grupos, registro y administración.
import { Client, check, finish, inviteCode } from './lib.mjs';

const ian = new Client(), maria = new Client(), alex = new Client(), sofia = new Client();

let r = await ian.post('/setup', { username: 'IAN', password: 'password123' });
check(r.status === 200, 'se crea el administrador inicial');
const ianId = r.data.user.id;
r = await maria.post('/register', { username: 'maria', password: 'password123' });
check(r.status === 200, 'maria se registra');
const mariaId = r.data.user.id;
await alex.post('/register', { username: 'alex', password: 'password123' });

r = await ian.post('/register', { username: 'intruso', password: 'password123' });
check(r.status === 400, 'registrar una cuenta con sesión abierta se rechaza');

// Bases distintas: sin chat
check((await ian.get('/messages/conversations')).data.length === 0, 'IAN no ve usuarios de otras bases');
check((await maria.get('/messages/conversations')).data.length === 0, 'maria no ve usuarios de otras bases');
check((await maria.post('/messages', { to: ianId, body: 'hola' })).status === 403, 'no se puede escribir a otra base');
check((await maria.get('/messages/with/' + ianId)).status === 404, 'no se puede leer el chat con otra base');
check((await maria.post('/groups', { name: 'g', members: [ianId] })).status === 400, 'no se pueden crear grupos con usuarios de otra base');

// Misma base tras unirse con el código
const code = inviteCode((await ian.get('/workspace')).data);
check((await maria.post('/workspace/join', { code })).status === 200, 'maria se une a la base de IAN');
r = await ian.get('/messages/conversations');
check(r.data.some(u => u.username === 'maria') && !r.data.some(u => u.username === 'alex'), 'IAN ve a maria y no a alex');
check((await maria.post('/messages', { to: ianId, body: 'hola' })).status === 200, 'en la misma base sí se puede escribir');
r = await ian.get('/messages/with/' + mariaId);
check(r.status === 200 && r.data.length === 1, 'el mensaje llega');

// Grupos
r = await ian.post('/groups', { name: 'equipo', members: [mariaId] });
check(r.status === 200, 'grupo dentro de la misma base');
const gid = r.data.id;
check((await alex.get('/groups/' + gid)).status === 404, 'otra base no ve el grupo');
check((await alex.get('/groups')).data.length === 0, 'otra base no lista grupos ajenos');

// Administración acotada a la base
r = await sofia.post('/register', { username: 'sofia', password: 'password123' });
check(r.data.user?.baseAdmin === true && r.data.user.role === 'STANDARD_USER', 'cada cuenta nueva administra SU base, sin ser administrador global');
check((await sofia.get('/activity')).status === 200, 'el administrador de su base ve su registro de actividad');
check((await sofia.get('/users')).status === 403, 'no puede listar usuarios globales');
check((await sofia.put('/users/' + ianId, { password: 'hackeado123' })).status === 403, 'no puede cambiar la contraseña de otro usuario');
r = await sofia.get('/activity');
check(!r.data.some(x => x.username === 'IAN'), 'no ve eventos de otras bases');
check((await maria.get('/activity')).status === 403, 'un miembro que no es dueño no ve el registro');
check((await ian.get('/activity')).status === 200, 'el administrador global ve el suyo');
finish();
