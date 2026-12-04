// Autorización de vendedores por base y publicación de productos.
import { Client, check, finish, inviteCode } from './lib.mjs';

const ian = new Client(), blox = new Client(), culo = new Client();
const producto = (t) => ({ title: t, category: 'general', price: 25, stock: 5, description: 'prueba' });

const ianId = (await ian.post('/setup', { username: 'IAN', password: 'password123' })).data.user.id;
await blox.post('/register', { username: 'blox', password: 'password123' });
await culo.post('/register', { username: 'culo', password: 'password123' });

let r = await blox.get('/marketplace/access');
check(r.data.status === 'APROBADO' && r.data.isAdmin === true, 'el administrador de su base ya es vendedor aprobado');
check((await blox.post('/marketplace/products', producto('Taco'))).status === 200, 'publica sin pasos extra');
check((await blox.get('/marketplace/products')).data.length === 1, 'la publicación aparece');
check((await ian.get('/marketplace/products')).data.length === 0, 'otra base no ve las publicaciones');
check((await culo.get('/marketplace/products')).data.length === 0, 'otro usuario de otra base tampoco');

const code = inviteCode((await blox.get('/workspace')).data);
check((await culo.post('/workspace/join', { code })).status === 200, 'culo se une a la base de blox');
r = await culo.get('/marketplace/access');
check(r.data.status === 'SIN_SOLICITUD' && !r.data.isAdmin, 'un miembro empieza sin autorización');
check((await culo.post('/marketplace/products', producto('X'))).status === 403, 'no publica sin autorización');
check((await culo.get('/marketplace/access/requests')).status === 403, 'no ve las solicitudes');
check((await culo.post('/marketplace/access/request')).data.status === 'PENDIENTE', 'solicita acceso');
r = await blox.get('/marketplace/access/requests');
const solicitud = r.data.find(x => x.username === 'culo');
check(!!solicitud, 'el administrador de la base ve la solicitud');
check((await blox.post('/marketplace/access/' + solicitud.userId, { status: 'APROBADO' })).status === 200, 'la aprueba');
check((await culo.post('/marketplace/products', producto('Refresco'))).status === 200, 'ya puede publicar');

check((await blox.post('/marketplace/access/' + ianId, { status: 'APROBADO' })).status === 404, 'no puede autorizar a usuarios de otra base');
const pid = (await blox.get('/marketplace/products')).data.find(p => p.title === 'Refresco').id;
check((await blox.post(`/marketplace/products/${pid}/deactivate`)).status === 200, 'administra las publicaciones de su base');
check((await ian.post(`/marketplace/products/${pid}/deactivate`)).status === 404, 'no toca publicaciones de otra base');
finish();
