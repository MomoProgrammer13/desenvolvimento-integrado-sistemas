// Carga de matrizes grandes (ex.: H) em formato esparso CSR (Compressed Sparse Row)
// direto em SharedArrayBuffer, com cache binário (<nome>.csr) compatível byte a byte
// com o servidor Go.
//
// Formato do .csr (little-endian):
//   int64 rows, int64 cols, int64 nnz,
//   uint32[rows+1] rowPtr, uint32[nnz] colIdx, float64[nnz] vals.
import fs from 'node:fs';
import readline from 'node:readline';

const CHUNK = 1 << 28; // 256 MB por leitura/escrita

export async function loadCSR(csvPath) {
  const base = csvPath.replace(/\.csv$/, '');
  const csrPath = base + '.csr';
  if (fresh(csrPath, csvPath)) return loadCSRBin(csrPath);

  const binPath = base + '.bin';
  const m = fresh(binPath, csvPath)
    ? binToCSRStreaming(binPath)
    : await loadLargeCSVToCSR(csvPath);
  saveCSRBin(csrPath, m);
  return m;
}

export function denseToCSR(dense) {
  const { rows, cols, data } = dense;
  const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
  let nnz = 0;
  for (let i = 0; i < rows; i++) {
    const off = i * cols;
    for (let j = 0; j < cols; j++) {
      if (data[off + j] !== 0) nnz++;
    }
    rowPtr[i + 1] = nnz;
  }
  const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
  const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));
  let k = 0;
  for (let i = 0; i < rows; i++) {
    const off = i * cols;
    for (let j = 0; j < cols; j++) {
      const v = data[off + j];
      if (v !== 0) {
        colIdx[k] = j;
        vals[k] = v;
        k++;
      }
    }
  }
  return { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };
}

function fresh(cachePath, csvPath) {
  if (!fs.existsSync(cachePath)) return false;
  if (!fs.existsSync(csvPath)) return true;
  return fs.statSync(cachePath).mtimeMs >= fs.statSync(csvPath).mtimeMs;
}

// Converte um cache denso .bin para CSR em duas passagens lendo bloco a bloco,
// evitando alocar 1,4 GB da matriz densa em RAM.
function binToCSRStreaming(binPath) {
  const fd = fs.openSync(binPath, 'r');
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, 16, 0);
    const rows = Number(header.readBigInt64LE(0));
    const cols = Number(header.readBigInt64LE(8));

    const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
    const blockRows = 512;
    const rawBuf = Buffer.alloc(blockRows * cols * 8);

    // Passagem 1: conta não-zeros por linha
    let nnz = 0;
    let fileOff = 16;
    for (let r = 0; r < rows; r += blockRows) {
      const nRows = Math.min(blockRows, rows - r);
      const nBytes = nRows * cols * 8;
      readExact(fd, rawBuf, nBytes, fileOff);
      fileOff += nBytes;
      const f64 = new Float64Array(rawBuf.buffer, rawBuf.byteOffset, nRows * cols);
      for (let i = 0; i < nRows; i++) {
        const off = i * cols;
        for (let j = 0; j < cols; j++) {
          if (f64[off + j] !== 0) nnz++;
        }
        rowPtr[r + i + 1] = nnz;
      }
    }

    // Passagem 2: preenche colIdx e vals direto em SharedArrayBuffer
    const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
    const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));
    let k = 0;
    fileOff = 16;
    for (let r = 0; r < rows; r += blockRows) {
      const nRows = Math.min(blockRows, rows - r);
      const nBytes = nRows * cols * 8;
      readExact(fd, rawBuf, nBytes, fileOff);
      fileOff += nBytes;
      const f64 = new Float64Array(rawBuf.buffer, rawBuf.byteOffset, nRows * cols);
      for (let i = 0; i < nRows; i++) {
        const off = i * cols;
        for (let j = 0; j < cols; j++) {
          const v = f64[off + j];
          if (v !== 0) {
            colIdx[k] = j;
            vals[k] = v;
            k++;
          }
        }
      }
    }

    return { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };
  } finally {
    fs.closeSync(fd);
  }
}

async function loadLargeCSVToCSR(csvPath) {
  const { rows, cols } = await csvDims(csvPath);
  const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
  // Acumula em blocos tipados e depois copia uma única vez para SharedArrayBuffer.
  const BLOCK = 1 << 20; // 1M não-zeros por bloco
  const colChunks = [];
  const valChunks = [];
  let curCols = new Uint32Array(BLOCK);
  let curVals = new Float64Array(BLOCK);
  let curLen = 0;
  let nnz = 0;

  const lines = readline.createInterface({
    input: fs.createReadStream(csvPath, { highWaterMark: 1 << 20 }),
    crlfDelay: Infinity,
  });

  let i = 0;
  for await (const line of lines) {
    if (line === '') continue;
    let j = 0;
    let start = 0;
    for (let k = 0; k <= line.length; k++) {
      if (k === line.length || line.charCodeAt(k) === 44 /* , */) {
        if (j >= cols) throw new Error(`${csvPath}: linha ${i + 1} tem mais de ${cols} colunas`);
        if (!(k - start === 1 && line.charCodeAt(start) === 48 /* '0' */)) {
          const v = Number(line.slice(start, k));
          if (Number.isNaN(v)) throw new Error(`${csvPath}: linha ${i + 1}: valor inválido`);
          if (v !== 0) {
            if (curLen === BLOCK) {
              colChunks.push(curCols);
              valChunks.push(curVals);
              curCols = new Uint32Array(BLOCK);
              curVals = new Float64Array(BLOCK);
              curLen = 0;
            }
            curCols[curLen] = j;
            curVals[curLen] = v;
            curLen++;
            nnz++;
          }
        }
        j++;
        start = k + 1;
      }
    }
    if (j !== cols) throw new Error(`${csvPath}: linha ${i + 1} tem ${j} colunas, esperado ${cols}`);
    i++;
    rowPtr[i] = nnz;
  }
  if (i !== rows) throw new Error(`${csvPath}: ${i} linhas lidas, esperado ${rows}`);

  const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
  const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));
  let pos = 0;
  for (let c = 0; c < colChunks.length; c++) {
    colIdx.set(colChunks[c], pos);
    vals.set(valChunks[c], pos);
    pos += BLOCK;
  }
  if (curLen > 0) {
    colIdx.set(curCols.subarray(0, curLen), pos);
    vals.set(curVals.subarray(0, curLen), pos);
  }
  return { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };
}

async function csvDims(csvPath) {
  let rows = 0;
  let cols = 0;
  let last = 10;
  let firstLine = '';
  for await (const chunk of fs.createReadStream(csvPath, { highWaterMark: 1 << 20 })) {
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

function saveCSRBin(filePath, m) {
  const fd = fs.openSync(filePath, 'w');
  try {
    const header = Buffer.alloc(24);
    header.writeBigInt64LE(BigInt(m.rows), 0);
    header.writeBigInt64LE(BigInt(m.cols), 8);
    header.writeBigInt64LE(BigInt(m.nnz), 16);
    fs.writeSync(fd, header);
    writeBytes(fd, new Uint8Array(m.rowPtr.buffer, m.rowPtr.byteOffset, m.rowPtr.byteLength));
    writeBytes(fd, new Uint8Array(m.colIdx.buffer, m.colIdx.byteOffset, m.colIdx.byteLength));
    writeBytes(fd, new Uint8Array(m.vals.buffer, m.vals.byteOffset, m.vals.byteLength));
  } finally {
    fs.closeSync(fd);
  }
}

function loadCSRBin(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(24);
    readExact(fd, header, 24, 0);
    const rows = Number(header.readBigInt64LE(0));
    const cols = Number(header.readBigInt64LE(8));
    const nnz = Number(header.readBigInt64LE(16));

    const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
    const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
    const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));

    let off = 24;
    const rpBytes = new Uint8Array(rowPtr.buffer);
    readExact(fd, rpBytes, rpBytes.length, off);
    off += rpBytes.length;

    const ciBytes = new Uint8Array(colIdx.buffer);
    readExact(fd, ciBytes, ciBytes.length, off);
    off += ciBytes.length;

    const valBytes = new Uint8Array(vals.buffer);
    readExact(fd, valBytes, valBytes.length, off);

    return { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };
  } finally {
    fs.closeSync(fd);
  }
}

function writeBytes(fd, bytes) {
  for (let off = 0; off < bytes.length; off += CHUNK) {
    fs.writeSync(fd, bytes, off, Math.min(CHUNK, bytes.length - off));
  }
}

function readExact(fd, buf, length, startPos) {
  for (let off = 0; off < length;) {
    const n = fs.readSync(fd, buf, off, Math.min(CHUNK, length - off), startPos + off);
    if (n === 0) throw new Error('arquivo binário truncado');
    off += n;
  }
}

export function csrMemMB(m) {
  return ((m.rows + 1) * 4 + m.nnz * 12) / (1024 * 1024);
}
