import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_FILES = new Set([
  'G-1.csv',
  'G-2.csv',
  'A-60x60-1.csv',
  'g-30x30-1.csv',
  'g-30x30-2.csv',
  'A-30x30-1.csv',
]);

// Cache em memória no Nitro para evitar reler e parsear o mesmo CSV repetidamente.
const signalCache = new Map<string, Buffer>();

export default defineEventHandler((event) => {
  const file = getRouterParam(event, 'file');
  if (!file || !ALLOWED_FILES.has(file)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      message: `Arquivo de sinal inválido ou não permitido: ${file ?? ''}`,
    });
  }

  let buf = signalCache.get(file);
  if (!buf) {
    const config = useRuntimeConfig();
    const fullPath = path.join(config.dataDir as string, file);
    if (!fs.existsSync(fullPath)) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Not Found',
        message: `Arquivo não encontrado em data/: ${file}`,
      });
    }
    const raw = fs.readFileSync(fullPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((s) => s.trim() !== '');
    const arr = new Float64Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      arr[i] = Number(lines[i]);
    }
    buf = Buffer.from(arr.buffer);
    signalCache.set(file, buf);
  }

  setResponseHeader(event, 'Content-Type', 'application/octet-stream');
  setResponseHeader(event, 'Content-Length', String(buf.byteLength));
  setResponseHeader(event, 'X-Signal-Rows', String(buf.byteLength / 8));
  setResponseHeader(event, 'Cache-Control', 'public, max-age=3600');
  return buf;
});
