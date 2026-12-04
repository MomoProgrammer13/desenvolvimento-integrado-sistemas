// basicops executa as operações básicas da etapa 2 (MN = M*N, aM = a*M, Ma = M*a)
// a partir de arquivos CSV e, se informado, compara com os resultados esperados.
// Uso: node bench/basicops.js --M M.csv --N N.csv --a a.csv [--expMN MN.csv]
//      [--expaM aM.csv] [--expMa Ma.csv] [--out out-node] [--tol 1e-9] [--atol 0]
// O resultado é aceito se a diferença máxima for <= atol OU a relativa for <= tol.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadCSV, saveCSV, mul, transpose, maxAbsDiff, norm1 } from '../src/linalg.js';

const { values: args } = parseArgs({
  options: {
    M: { type: 'string' },
    N: { type: 'string' },
    a: { type: 'string' },
    expMN: { type: 'string' },
    expaM: { type: 'string' },
    expMa: { type: 'string' },
    out: { type: 'string', default: 'out-node' },
    tol: { type: 'string', default: '1e-9' },
    atol: { type: 'string', default: '0' },
  },
});

if (!args.M || !args.N || !args.a) {
  console.error('uso: node bench/basicops.js --M M.csv --N N.csv --a a.csv [--expMN ...] [--expaM ...] [--expMa ...]');
  process.exit(2);
}

const dims = (m) => `${m.rows}x${m.cols}`;
const M = await loadCSV(args.M);
const N = await loadCSV(args.N);
const a = await loadCSV(args.a);
console.log(`M: ${dims(M)}  N: ${dims(N)}  a: ${dims(a)}`);
fs.mkdirSync(args.out, { recursive: true });

// Vetores são gravados em CSV como coluna; em a*M usa aᵀ quando a é coluna com rows(M) elementos.
function orientLeft(a, M) {
  if (a.cols === 1 && a.rows === M.rows && a.rows !== 1 && M.rows !== 1) {
    console.log('aM: a é vetor coluna, usando aᵀ (vetor linha) * M');
    return transpose(a);
  }
  return a;
}

// Em M*a usa aᵀ quando a é vetor linha com cols(M) elementos.
function orientRight(a, M) {
  if (a.rows === 1 && a.cols === M.cols && a.cols !== 1 && M.cols !== 1) {
    console.log('Ma: a é vetor linha, usando M * aᵀ (vetor coluna)');
    return transpose(a);
  }
  return a;
}

async function run(name, op, expected) {
  let res;
  const t = performance.now();
  try {
    res = op();
  } catch (err) {
    console.log(`${name}: ERRO ${err.message}`);
    return false;
  }
  const elapsed = (performance.now() - t).toFixed(3);
  const out = path.join(args.out, `${name}.csv`);
  saveCSV(out, res);
  console.log(`${name}: ${dims(res)} em ${elapsed} ms -> ${out}`);

  if (!expected) return true;
  const exp = await loadCSV(expected);
  let diff;
  try {
    diff = maxAbsDiff(res, exp);
  } catch (err) {
    console.log(`${name}: FALHOU ${err.message}`);
    return false;
  }
  const scale = norm1(exp) || 1;
  if (diff > Number(args.atol) && diff / scale > Number(args.tol)) {
    console.log(`${name}: FALHOU diferença máx ${diff.toExponential(3)} (relativa ${(diff / scale).toExponential(3)})`);
    return false;
  }
  console.log(`${name}: OK diferença máx ${diff.toExponential(3)}`);
  return true;
}

let ok = true;
ok = (await run('MN', () => mul(M, N), args.expMN)) && ok;
ok = (await run('aM', () => mul(orientLeft(a, M), M), args.expaM)) && ok;
ok = (await run('Ma', () => mul(M, orientRight(a, M)), args.expMa)) && ok;
process.exit(ok ? 0 : 1);
