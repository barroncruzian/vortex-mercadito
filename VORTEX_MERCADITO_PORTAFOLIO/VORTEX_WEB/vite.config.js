import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Para grabar audio desde otros dispositivos de la LAN, Vite debe servirse
// por HTTPS con un certificado local confiable (generado con mkcert).
const certDir = resolve(process.cwd(), 'certs');
const keyPath = resolve(certDir, 'vortex-key.pem');
const certPath = resolve(certDir, 'vortex-cert.pem');
const hasHttpsCert = existsSync(keyPath) && existsSync(certPath);
const https = hasHttpsCert
  ? { key: readFileSync(keyPath), cert: readFileSync(certPath) }
  : undefined;

if (!hasHttpsCert) {
  console.warn('[VORTEX] No se encontró certificado local. Se iniciará por HTTP; el micrófono solo estará disponible en localhost. Ejecuta scripts/setup-https.ps1 para habilitar HTTPS en la LAN.');
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    https,
    proxy: { '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false } },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    allowedHosts: ['.trycloudflare.com'],
    https: undefined,
    proxy: { '/api': { target: 'http://127.0.0.1:3001' } },
  },
});
