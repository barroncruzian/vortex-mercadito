import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const httpsReady = existsSync(resolve(root, 'certs/vortex-key.pem')) &&
  existsSync(resolve(root, 'certs/vortex-cert.pem'));
const env = { ...process.env, ...(httpsReady ? { COOKIE_SECURE: '1' } : {}) };
const children = [];
let stopping = false;

function launch(label, args) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  children.push(child);
  child.on('error', err => { console.error(`[VORTEX] No se pudo iniciar ${label}:`, err.message); shutdown(1); });
  child.on('exit', (code, signal) => {
    if (!stopping && code !== 0) {
      console.error(`[VORTEX] ${label} terminó (${signal || code}).`);
      shutdown(code || 1);
    }
  });
  return child;
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (!child.killed) child.kill();
  setTimeout(() => process.exit(code), 250).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
launch('API', ['server/index.js']);
launch('Vite', ['node_modules/vite/bin/vite.js', '--host', '0.0.0.0']);
console.log(httpsReady
  ? '[VORTEX] HTTPS local activo. Abre la URL HTTPS mostrada por Vite.'
  : '[VORTEX] HTTP activo. Ejecuta npm run setup:https para habilitar micrófono desde otros dispositivos.');
