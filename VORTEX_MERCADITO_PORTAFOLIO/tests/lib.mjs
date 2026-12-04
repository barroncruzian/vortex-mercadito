// Utilidades compartidas por las pruebas de integración de la API de Vortex.
export const BASE = process.env.API_BASE || 'http://127.0.0.1:3911/api';

export class Client {
  constructor() { this.cookie = ''; }
  async req(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(BASE + path, {
      method, headers,
      body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body || {}),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = {}; }
    return { status: res.status, data, text };
  }
  get(p) { return this.req('GET', p); }
  post(p, b) { return this.req('POST', p, b); }
  put(p, b) { return this.req('PUT', p, b); }
  del(p) { return this.req('DELETE', p); }
}

let fallos = 0, total = 0;
export function check(cond, etiqueta) {
  total++;
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + etiqueta);
  if (!cond) fallos++;
}
export function finish() {
  console.log(`\n${total - fallos}/${total} verificaciones correctas`);
  process.exit(fallos ? 1 : 0);
}
export const inviteCode = (data) => JSON.stringify(data).match(/VX-[A-F0-9]+/)?.[0];
// Una CLABE válida de ejemplo (18 dígitos con dígito verificador correcto).
export const clabeValida = (b17 = '01218000011234567') => {
  const w = [3, 7, 1]; let s = 0;
  for (let i = 0; i < 17; i++) s += (Number(b17[i]) * w[i % 3]) % 10;
  return b17 + ((10 - (s % 10)) % 10);
};
