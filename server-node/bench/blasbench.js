// blasbench verifica se o Node.js atende as operações exigidas pelo CGNR
// (H*p e Hᵀ*r) nas dimensões reais dos modelos 1 e 2, usando dados aleatórios.
// Uso: node bench/blasbench.js [modelo] [repetições]
import os from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Matrix } from 'ml-matrix';

const MODELS = {
  1: [50816, 3600], // 60x60 pixels, S=794, N=64
  2: [27904, 900],  // 30x30 pixels, S=436, N=64
};

// y = H*x para as linhas [start, end)
function mulVec(H, cols, x, y, start, end) {
  for (let i = start; i < end; i++) {
    let s = 0;
    const off = i * cols;
    for (let j = 0; j < cols; j++) s += H[off + j] * x[j];
    y[i] = s;
  }
}

// y += Hᵀ*x para as linhas [start, end), percorrendo H por linha (cache-friendly)
function mulVecT(H, cols, x, y, start, end) {
  for (let i = start; i < end; i++) {
    const xi = x[i];
    const off = i * cols;
    for (let j = 0; j < cols; j++) y[j] += H[off + j] * xi;
  }
}

if (!isMainThread) {
  // Worker: recebe H e os vetores em SharedArrayBuffer e executa a operação no seu bloco.
  const { H, cols, start, end } = workerData;
  parentPort.on('message', ({ op, x, y }) => {
    if (op === 'mulVec') {
      mulVec(H, cols, x, y, start, end);
    } else {
      y.fill(0);
      mulVecT(H, cols, x, y, start, end);
    }
    parentPort.postMessage('ok');
  });
} else {
  await main();
}

async function main() {
  const model = Number(process.argv[2] ?? 2);
  const reps = Number(process.argv[3] ?? 5);
  const [rows, cols] = MODELS[model];
  const workers = os.cpus().length;

  console.log(`Node ${process.version} | ${workers} threads | modelo ${model}: H ${rows}x${cols} ` +
    `(${(rows * cols * 8 / 2 ** 20).toFixed(0)} MB float64)`);

  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const shared = (n) => new Float64Array(new SharedArrayBuffer(n * 8));

  const H = shared(rows * cols);
  for (let k = 0; k < H.length; k++) H[k] = rand();
  const p = shared(cols).map(rand);
  const r = shared(rows).map(rand);

  // 1) Laços simples sobre Float64Array (single thread)
  const w1 = new Float64Array(rows);
  const z1 = new Float64Array(cols);
  bench('Float64Array H*p ', reps, () => mulVec(H, cols, p, w1, 0, rows));
  bench('Float64Array Hᵀ*r', reps, () => { z1.fill(0); mulVecT(H, cols, r, z1, 0, rows); });

  // 2) ml-matrix (biblioteca de álgebra linear em JS puro)
  if (model === 2) {
    const Hm = new Matrix(rows, cols);
    for (let i = 0; i < rows; i++) Hm.setRow(i, H.subarray(i * cols, (i + 1) * cols));
    const pm = Matrix.columnVector(Array.from(p));
    const rm = Matrix.rowVector(Array.from(r));
    bench('ml-matrix    H*p ', reps, () => Hm.mmul(pm));
    bench('ml-matrix    Hᵀ*r', reps, () => rm.mmul(Hm));
  } else {
    console.log('ml-matrix: ignorado no modelo 1 (cópia extra de ~1,4 GB)');
  }

  // 3) worker_threads + SharedArrayBuffer (paralelo, sem copiar H)
  const chunk = Math.ceil(rows / workers);
  const pool = [];
  for (let start = 0; start < rows; start += chunk) {
    const end = Math.min(start + chunk, rows);
    pool.push(new Worker(new URL(import.meta.url), { workerData: { H, cols, start, end } }));
  }
  const w2 = shared(rows);
  const partials = pool.map(() => shared(cols));
  const z2 = new Float64Array(cols);
  const run = (op, x, ys) => Promise.all(pool.map((wk, k) => new Promise((resolve) => {
    wk.once('message', resolve);
    wk.postMessage({ op, x, y: ys[k] });
  })));

  await benchAsync('workers      H*p ', reps, () => run('mulVec', p, pool.map(() => w2)));
  await benchAsync('workers      Hᵀ*r', reps, async () => {
    await run('mulVecT', r, partials);
    z2.fill(0);
    for (const part of partials) for (let j = 0; j < cols; j++) z2[j] += part[j];
  });
  await Promise.all(pool.map((wk) => wk.terminate()));

  console.log(`diferença máx H*p : ${maxDiff(w1, w2).toExponential(3)}`);
  console.log(`diferença máx Hᵀ*r: ${maxDiff(z1, z2).toExponential(3)}`);
  const mem = process.memoryUsage();
  console.log(`memória: rss ${(mem.rss / 2 ** 20).toFixed(0)} MB, arrayBuffers ${(mem.arrayBuffers / 2 ** 20).toFixed(0)} MB`);
}

function bench(name, reps, f) {
  f(); // aquecimento
  const t = performance.now();
  for (let i = 0; i < reps; i++) f();
  console.log(`${name}: ${((performance.now() - t) / reps).toFixed(2).padStart(8)} ms/op`);
}

async function benchAsync(name, reps, f) {
  await f();
  const t = performance.now();
  for (let i = 0; i < reps; i++) await f();
  console.log(`${name}: ${((performance.now() - t) / reps).toFixed(2).padStart(8)} ms/op`);
}

function maxDiff(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  return d;
}
