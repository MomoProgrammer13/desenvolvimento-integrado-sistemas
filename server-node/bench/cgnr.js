// Protótipo da etapa 3: carrega a matriz H de um modelo, reconstrói os sinais
// informados com o CGNR e mede tempo, CPU e memória.
// Uso: node bench/cgnr.js [--model 2] [--gain] [--synthetic] [--norm] [--signals a.csv,b.csv]
//      [--data ../data] [--out ../results/node] [--maxiter 10] [--tol 1e-4] [--scale 4]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadCSV } from '../src/linalg.js';
import { loadMatrix } from '../src/load.js';
import { GemvPool } from '../src/pool.js';
import { MODELS, solve, applyGain, reductionFactor } from '../src/cgnr.js';
import { savePNG } from '../src/png.js';
import { Sampler, summary, saveCSV } from '../src/metrics.js';

const DEFAULT_SIGNALS = {
  1: 'G-1.csv,G-2.csv,A-60x60-1.csv',
  2: 'g-30x30-1.csv,g-30x30-2.csv,A-30x30-1.csv',
};

const { values: args } = parseArgs({
  options: {
    model: { type: 'string', default: '2' },
    data: { type: 'string', default: '../data' },
    signals: { type: 'string' },
    gain: { type: 'boolean', default: false },
    synthetic: { type: 'boolean', default: false },
    norm: { type: 'boolean', default: false },
    out: { type: 'string', default: '../results/node' },
    maxiter: { type: 'string', default: '10' },
    tol: { type: 'string', default: '1e-4' },
    workers: { type: 'string', default: String(os.cpus().length) },
    scale: { type: 'string', default: '4' },
  },
});

const model = MODELS[args.model];
if (!model) throw new Error(`modelo inválido: ${args.model}`);
const out = path.join(args.out, `modelo${model.id}`);
fs.mkdirSync(out, { recursive: true });
const maxIter = Number(args.maxiter);
const tol = Number(args.tol);
const scale = Number(args.scale);

const sampler = new Sampler(100);
const total = performance.now();

let t = performance.now();
const H = await loadMatrix(path.join(args.data, `H-${model.id}.csv`));
if (H.rows !== model.rows || H.cols !== model.cols) {
  throw new Error(`H tem ${H.rows}x${H.cols}, esperado ${model.rows}x${model.cols}`);
}
console.log(`H-${model.id} carregada (${H.rows}x${H.cols}) em ${((performance.now() - t) / 1000).toFixed(3)}s`);
const pool = new GemvPool(H, Number(args.workers));

if (args.norm) {
  t = performance.now();
  const c = await reductionFactor(pool, 30);
  console.log(`fator de redução c = ‖HᵀH‖₂ ≈ ${c.toExponential(6)} (${(performance.now() - t).toFixed(0)} ms)`);
}

const images = [];
async function reconstruct(name, g, truth) {
  if (args.gain) g = applyGain(g, model.S, model.N);
  const inicio = new Date();
  const t0 = performance.now();
  const res = await solve(pool, g, maxIter, tol);
  const duracao = performance.now() - t0;
  const base = name.replace(/\.csv$/, '');
  const img = {
    cliente: 'prototipo-node', sinal: name, algoritmo: 'CGNR', modelo: model.id, ganho: args.gain,
    inicio, fim: new Date(), duracao_ms: Number(duracao.toFixed(3)),
    iteracoes: res.iterations, epsilon: res.epsilon, residuo: res.residual, lambda: res.lambda,
    imagem: `${base}.png`,
  };
  savePNG(path.join(out, img.imagem), res.f, model.side, scale);
  fs.writeFileSync(path.join(out, `${base}-f.csv`), Array.from(res.f, (v) => String(v)).join('\n') + '\n');
  if (truth) Object.assign(img, compare(res.f, truth));
  images.push(img);
  console.log(`${name.padEnd(16)} ${String(img.iteracoes).padStart(2)} iterações  ε=${img.epsilon.toExponential(3)}  ` +
    `${duracao.toFixed(1).padStart(8)} ms  -> ${img.imagem}`);
}

if (args.synthetic) {
  const truth = phantom(model.side);
  const g = new Float64Array(model.rows);
  await pool.mulVec(truth, g);
  savePNG(path.join(out, 'sintetica-original.png'), truth, model.side, scale);
  await reconstruct('sintetica.csv', g, truth);
  const last = images.at(-1);
  console.log(`sintética: erro relativo ${last.erro_relativo.toFixed(3)}, correlação ${last.correlacao.toFixed(4)}`);
} else {
  for (const name of (args.signals ?? DEFAULT_SIGNALS[model.id]).split(',')) {
    const g = await loadCSV(path.join(args.data, name));
    if (g.rows !== model.rows) throw new Error(`${name} tem ${g.rows} linhas, esperado ${model.rows}`);
    await reconstruct(name, g.data);
  }
}

await pool.close();
const elapsed = (performance.now() - total) / 1000;
const samples = sampler.stop();
const { avgCPU, peakRSS } = summary(samples);
saveCSV(path.join(out, 'metricas.csv'), samples);
fs.writeFileSync(path.join(out, 'resultados.json'), JSON.stringify(images, null, 2));
console.log(`tempo total ${elapsed.toFixed(3)}s | CPU média ${avgCPU.toFixed(1)}% | ` +
  `pico de memória ${peakRSS.toFixed(0)} MB | ${samples.length} amostras`);

// Imagem de teste: fundo zero, um quadrado e um disco (a mesma do protótipo em Go).
function phantom(side) {
  const f = new Float64Array(side * side);
  for (let col = 0; col < side; col++) {
    for (let row = 0; row < side; row++) {
      const x = col / side;
      const y = row / side;
      let v = 0;
      if (x > 0.2 && x < 0.45 && y > 0.25 && y < 0.75) v = 1;
      if (Math.hypot(x - 0.68, y - 0.5) < 0.14) v = 0.6;
      f[col * side + row] = v;
    }
  }
  return f;
}

// Erro relativo ‖f − t‖/‖t‖ e correlação de Pearson entre f e t.
function compare(f, t) {
  let d2 = 0;
  let t2 = 0;
  const mf = f.reduce((s, v) => s + v, 0) / f.length;
  const mt = t.reduce((s, v) => s + v, 0) / t.length;
  let sft = 0;
  let sff = 0;
  let stt = 0;
  for (let i = 0; i < f.length; i++) {
    d2 += (f[i] - t[i]) ** 2;
    t2 += t[i] ** 2;
    const a = f[i] - mf;
    const b = t[i] - mt;
    sft += a * b;
    sff += a * a;
    stt += b * b;
  }
  return { erro_relativo: Math.sqrt(d2 / t2), correlacao: sft / Math.sqrt(sff * stt) };
}
