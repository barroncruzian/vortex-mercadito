// Videollamadas: salas, aislamiento por base y señalización.
import { Client, check, finish, inviteCode } from './lib.mjs';

const ian = new Client(), maria = new Client(), alex = new Client();
await ian.post('/setup', { username: 'IAN', password: 'password123' });
await maria.post('/register', { username: 'maria', password: 'password123' });
await alex.post('/register', { username: 'alex', password: 'password123' });
await maria.post('/workspace/join', { code: inviteCode((await ian.get('/workspace')).data) });

let r = await ian.post('/calls', { name: 'Demo' });
check(r.status === 200 && r.data.code, 'se crea una sala');
const room = r.data;
r = await ian.get('/calls/config');
check(r.status === 200 && r.data.iceServers?.length >= 1, 'entrega la configuración ICE');
check((await alex.post('/calls/join', { code: room.code })).status === 404, 'otra base no puede entrar');
check((await alex.get(`/calls/${room.id}/state`)).status === 404, 'otra base no ve el estado');
check((await maria.post('/calls/join', { code: room.code })).status === 200, 'un miembro de la base sí entra');
r = await ian.get(`/calls/${room.id}/state`);
check(r.status === 200 && r.data.participants.length === 2, 'hay 2 participantes');
const mariaId = r.data.participants.find(p => p.username === 'maria').user_id;
check((await ian.post(`/calls/${room.id}/signals`, { targetId: mariaId, kind: 'offer', payload: { type: 'offer', sdp: 'x' } })).status === 200, 'se envía una señal');
check((await maria.get(`/calls/${room.id}/state`)).data.signals?.length === 1, 'el destinatario la recibe');
check((await maria.post(`/calls/${room.id}/end`)).status === 403, 'un participante no finaliza la sala para todos');
check((await ian.post(`/calls/${room.id}/end`)).status === 200, 'el anfitrión sí');
finish();
