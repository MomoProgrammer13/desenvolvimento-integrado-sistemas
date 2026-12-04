// Matrizes densas em Float64Array (row-major), leitura de CSV e as operações
// básicas (produto matricial e produto por escalar).
import fs from 'node:fs';
import readline from 'node:readline';

const SEPARATOR = /[,;\s]+/;

export function matrix(rows, cols, data = new Float64Array(rows * cols)) {
  return { rows, cols, data };
}

// Lê uma matriz de um arquivo texto linha a linha (aceita arquivos grandes).
// Separadores aceitos: vírgula, ponto e vírgula, tabulação ou espaços.
export async function loadCSV(path) {
  const lines = readline.createInterface({ input: fs.createReadStream(path), crlfDelay: Infinity });
  const chunks = [];
  let rows = 0;
  let cols = -1;
  for await (const line of lines) {
    const fields = line.trim().split(SEPARATOR).filter((s) => s !== '');
    if (fields.length === 0) continue;
    if (cols === -1) cols = fields.length;
    else if (fields.length !== cols) {
      throw new Error(`${path}: linha ${rows + 1} tem ${fields.length} colunas, esperado ${cols}`);
    }
    const row = new Float64Array(cols);
    for (let j = 0; j < cols; j++) {
      const v = Number(fields[j]);
      if (Number.isNaN(v)) throw new Error(`${path}: linha ${rows + 1}: valor inválido "${fields[j]}"`);
      row[j] = v;
    }
    chunks.push(row);
    rows++;
  }
  if (rows === 0) throw new Error(`${path}: arquivo vazio`);
  const m = matrix(rows, cols);
  chunks.forEach((row, i) => m.data.set(row, i * cols));
  return m;
}

export function saveCSV(path, m) {
  const lines = [];
  for (let i = 0; i < m.rows; i++) {
    lines.push(Array.from(m.data.subarray(i * m.cols, (i + 1) * m.cols)).join(','));
  }
  fs.writeFileSync(path, lines.join('\n') + '\n');
}

export const isScalar = (m) => m.rows === 1 && m.cols === 1;

export function transpose(m) {
  const t = matrix(m.cols, m.rows);
  for (let i = 0; i < m.rows; i++) {
    for (let j = 0; j < m.cols; j++) t.data[j * m.rows + i] = m.data[i * m.cols + j];
  }
  return t;
}

export function scale(s, m) {
  const out = matrix(m.rows, m.cols);
  for (let k = 0; k < m.data.length; k++) out.data[k] = s * m.data[k];
  return out;
}

// A*B seguindo as regras da álgebra linear: operando 1x1 é tratado como
// escalar; caso contrário exige cols(A) == rows(B).
export function mul(a, b) {
  if (isScalar(a)) return scale(a.data[0], b);
  if (isScalar(b)) return scale(b.data[0], a);
  if (a.cols !== b.rows) {
    throw new Error(`dimensões incompatíveis: (${a.rows}x${a.cols}) * (${b.rows}x${b.cols})`);
  }
  const out = matrix(a.rows, b.cols);
  const n = a.cols;
  const p = b.cols;
  // Ordem i-k-j: percorre B e o resultado por linha, aproveitando a cache.
  for (let i = 0; i < a.rows; i++) {
    const outOff = i * p;
    for (let k = 0; k < n; k++) {
      const aik = a.data[i * n + k];
      if (aik === 0) continue;
      const bOff = k * p;
      for (let j = 0; j < p; j++) out.data[outOff + j] += aik * b.data[bOff + j];
    }
  }
  return out;
}

export function maxAbsDiff(a, b) {
  if (a.rows !== b.rows || a.cols !== b.cols) {
    throw new Error(`dimensões diferentes: ${a.rows}x${a.cols} e ${b.rows}x${b.cols}`);
  }
  let d = 0;
  for (let k = 0; k < a.data.length; k++) d = Math.max(d, Math.abs(a.data[k] - b.data[k]));
  return d;
}

// Norma 1 (maior soma absoluta de coluna), usada como escala na comparação.
export function norm1(m) {
  let best = 0;
  for (let j = 0; j < m.cols; j++) {
    let s = 0;
    for (let i = 0; i < m.rows; i++) s += Math.abs(m.data[i * m.cols + j]);
    best = Math.max(best, s);
  }
  return best;
}
