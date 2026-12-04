import { randomBytes } from 'node:crypto';
// Ejecuta: node scripts/generate-data-key.js
// Guarda la salida en un gestor de secretos. No la compartas ni la subas al repositorio.
console.log(randomBytes(32).toString('base64'));
