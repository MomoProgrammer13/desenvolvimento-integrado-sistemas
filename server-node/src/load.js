// Carga de matrizes grandes (ex.: H) direto num SharedArrayBuffer, com cache binário.
//
// Formato do .bin (o mesmo do servidor Go): int64 linhas, int64 colunas e os
// valores float64, todos little-endian, em ordem row-major.
import fs from 'node:fs';
import readline from 'node:readline';
import { matrix } from './linalg.js';

const CHUNK = 1 << 28; // 256 MB por leitura/escrita

export async function loadMatrix(csvPath) {
  const binPath = csvPath.replace(/\.csv$/, '') + '.bin';
  if (fresh(binPath, csvPath)) return loadBin(binPath);
  const m = await loadLargeCSV(csvPath);
  saveBin(binPath, m);
  return m;
}

function fresh(binPath, csvPath) {
  if (!fs.existsSync(binPath)) return false;
  if (!fs.existsSync(csvPath)) return true;
  return fs.statSync(binPath).mtimeMs >= fs.statSync(csvPath).mtimeMs;
}

const sharedMatrix = (rows, cols) =>
  matrix(rows, cols, new Float64Array(new SharedArrayBuffer(rows * cols * 8)));

// Lê o CSV (separado por vírgula) contando as linhas antes, para alocar a
// matriz uma única vez em memória compartilhada com os workers.
async function loadLargeCSV(path) {
  const { rows, cols } = await csvDims(path);
  const m = sharedMatrix(rows, cols);
  const lines = readline.createInterface({ input: fs.createReadStream(path, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
  let i = 0;
  for await (const line of lines) {
    if (line === '') continue;
    const off = i * cols;
    let j = 0;
    let start = 0;
    for (let k = 0; k <= line.length; k++) {
      if (k === line.length || line.charCodeAt(k) === 44 /* , */) {
        if (j >= cols) throw new Error(`${path}: linha ${i + 1} tem mais de ${cols} colunas`);
        // Atalho para o caso mais comum na H: o valor "0".
        if (!(k - start === 1 && line.charCodeAt(start) === 48)) {
          const v = Number(line.slice(start, k));
          if (Number.isNaN(v)) throw new Error(`${path}: linha ${i + 1}: valor inválido`);
          m.data[off + j] = v;
        }
        j++;
        start = k + 1;
      }
    }
    if (j !== cols) throw new Error(`${path}: linha ${i + 1} tem ${j} colunas, esperado ${cols}`);
    i++;
  }
  if (i !== rows) throw new Error(`${path}: ${i} linhas lidas, esperado ${rows}`);
  return m;
}

async function csvDims(path) {
  let rows = 0;
  let cols = 0;
  let last = 10;
  let firstLine = '';
  for await (const chunk of fs.createReadStream(path, { highWaterMark: 1 << 20 })) {
    if (cols === 0) {
      const nl = chunk.indexOf(10);
      firstLine += chunk.toString('latin1', 0, nl === -1 ? chunk.length : nl);
      if (nl !== -1) cols = firstLine.replace(/\r$/, '').split(',').length;
    }
    for (let k = chunk.indexOf(10); k !== -1; k = chunk.indexOf(10, k + 1)) rows++;
    last = chunk[chunk.length - 1];
  }
  if (last !== 10) rows++;
  if (cols === 0) cols = firstLine.split(',').length;
  return { rows, cols };
}

function saveBin(path, m) {
  const fd = fs.openSync(path, 'w');
  try {
    const header = Buffer.alloc(16);
    header.writeBigInt64LE(BigInt(m.rows), 0);
    header.writeBigInt64LE(BigInt(m.cols), 8);
    fs.writeSync(fd, header);
    const bytes = new Uint8Array(m.data.buffer, m.data.byteOffset, m.data.byteLength);
    for (let off = 0; off < bytes.length; off += CHUNK) {
      fs.writeSync(fd, bytes, off, Math.min(CHUNK, bytes.length - off));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function loadBin(path) {
  const fd = fs.openSync(path, 'r');
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const rows = Number(header.readBigInt64LE(0));
    const cols = Number(header.readBigInt64LE(8));
    const m = sharedMatrix(rows, cols);
    const bytes = new Uint8Array(m.data.buffer);
    for (let off = 0; off < bytes.length;) {
      const n = fs.readSync(fd, bytes, off, Math.min(CHUNK, bytes.length - off), 16 + off);
      if (n === 0) throw new Error(`${path}: arquivo truncado`);
      off += n;
    }
    return m;
  } finally {
    fs.closeSync(fd);
  }
}
