// Convierte archivos a texto para dárselos a la IA (Ollama solo entiende texto).
import { inflateRawSync } from 'node:zlib';
import { readFileSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

export const TEXT_EXT = ['txt','md','csv','tsv','json','log','xml','html','htm','css','js','jsx','ts','tsx','py','java','sql','yml','yaml','ini','sh','c','h','cpp','cs','php','rb','go','rs'];
export const ZIP_EXT = ['docx','xlsx','pptx','odt','ods','odp'];
export const AI_EXT = [...TEXT_EXT, ...ZIP_EXT, 'pdf'];
const MAX_READ = 150 * 1024 * 1024;   // archivos más grandes se guardan pero no se leen
const MAX_TEXT = 2_000_000;           // caracteres máximos que se guardan por documento

const ent = s => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch { return ''; } }
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
});
const strip = s => ent(s.replace(/<[^>]+>/g, ''));

// Lector mínimo de ZIP (docx/xlsx/pptx/odt son ZIP con XML dentro)
function readZip(buf) {
  let i = buf.length - 22; const min = Math.max(0, buf.length - 65557);
  for (; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) break;
  if (i < min) throw new Error('No es un ZIP válido');
  const count = buf.readUInt16LE(i + 10); let off = buf.readUInt32LE(i + 16); const entries = {};
  for (let k = 0; k < count && buf.readUInt32LE(off) === 0x02014b50; k++) {
    const nlen = buf.readUInt16LE(off + 28), elen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
    entries[buf.toString('utf8', off + 46, off + 46 + nlen)] = { method: buf.readUInt16LE(off + 10), csize: buf.readUInt32LE(off + 20), lho: buf.readUInt32LE(off + 42) };
    off += 46 + nlen + elen + clen;
  }
  const get = name => {
    const e = entries[name]; if (!e) return null;
    const start = e.lho + 30 + buf.readUInt16LE(e.lho + 26) + buf.readUInt16LE(e.lho + 28);
    const data = buf.subarray(start, start + e.csize);
    return (e.method === 0 ? data : inflateRawSync(data, { maxOutputLength: 200 * 1024 * 1024 })).toString('utf8');
  };
  return { names: Object.keys(entries), get };
}
const num = n => Number(/(\d+)\.xml$/.exec(n)?.[1] || 0);

function docx(z) {
  return strip((z.get('word/document.xml') || '').replace(/<w:tab\/>/g, '\t').replace(/<w:(br|cr)\/>/g, '\n').replace(/<\/w:p>/g, '\n'));
}
function pptx(z) {
  return z.names.filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b))
    .map((n, i) => `--- Diapositiva ${i + 1} ---\n` + strip(z.get(n).replace(/<\/a:p>/g, '\n'))).join('\n');
}
function xlsx(z) {
  const shared = [...(z.get('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => strip(m[1]));
  const sheets = z.names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
  let out = '';
  for (const [i, n] of sheets.entries()) {
    out += `--- Hoja ${i + 1} ---\n`;
    for (const row of z.get(n).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [...row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map(c => {
        const t = /\bt="(\w+)"/.exec(c[1])?.[1], body = c[2] || '';
        if (t === 's') return shared[Number(/<v>(\d+)<\/v>/.exec(body)?.[1])] ?? '';
        if (t === 'inlineStr') return strip(body);
        return ent(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      });
      out += cells.join('\t') + '\n';
      if (out.length > MAX_TEXT) return out;
    }
  }
  return out;
}
function odf(z) {
  return strip((z.get('content.xml') || '').replace(/<\/text:(p|h)>/g, '\n').replace(/<\/table:table-cell>/g, '\t').replace(/<\/table:table-row>/g, '\n'));
}

async function pdf(path, buf) {
  try { // 1) pdftotext (poppler), si está instalado
    const { stdout } = await run('pdftotext', ['-layout', path, '-'], { maxBuffer: 100 * 1024 * 1024, timeout: 60_000 });
    return stdout;
  } catch {}
  try { // 2) librería pdf-parse
    const mod = await import('pdf-parse/lib/pdf-parse.js');
    return (await (mod.default || mod)(buf)).text;
  } catch { throw new Error('No se pudo leer el PDF. Instala poppler (sudo apt install poppler-utils) o revisa que no esté protegido.'); }
}

export const extOf = name => (name.split('.').pop() || '').toLowerCase();

// Devuelve el texto del archivo guardado en `path`.
export async function extractText(path, name) {
  const ext = extOf(name);
  if (statSync(path).size > MAX_READ) throw new Error('El archivo es demasiado grande para que la IA lo lea (máx. 150 MB).');
  const buf = readFileSync(path);
  let text;
  if (TEXT_EXT.includes(ext)) text = buf.toString('utf8');
  else if (ext === 'pdf') text = await pdf(path, buf);
  else if (ZIP_EXT.includes(ext)) {
    let z; try { z = readZip(buf); } catch { throw new Error('El archivo está dañado o no es un documento válido.'); }
    text = ext === 'docx' ? docx(z) : ext === 'pptx' ? pptx(z) : ext === 'xlsx' ? xlsx(z) : odf(z);
  } else throw new Error('Tipo de documento no compatible con la IA.');
  text = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new Error('No se encontró texto en el archivo (¿PDF escaneado o vacío?).');
  return text.slice(0, MAX_TEXT);
}
