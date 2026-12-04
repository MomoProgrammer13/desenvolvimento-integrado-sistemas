// Reconstrução de imagens pelo método CGNR (Conjugate Gradient Normal Residual,
// Saad 2003, p. 266). Os produtos com H são feitos pelo GemvPool.

export const MODELS = {
  1: { id: 1, rows: 50816, cols: 3600, S: 794, N: 64, side: 60 },
  2: { id: 2, rows: 27904, cols: 900, S: 436, N: 64, side: 30 },
};

const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// y = y + a·x
const axpy = (a, x, y) => {
  for (let i = 0; i < y.length; i++) y[i] += a * x[i];
};

const maxAbs = (v) => v.reduce((m, x) => Math.max(m, Math.abs(x)), 0);

// Executa o CGNR até |ε| < tol ou até maxIter iterações.
// ε = ‖r_{i+1}‖₂ − ‖r_i‖₂; λ = max|Hᵀg| · 0,10 é devolvido como informação.
export async function solve(pool, g, maxIter = 10, tol = 1e-4) {
  const { rows, cols } = pool;
  const f = new Float64Array(cols);
  const r = Float64Array.from(g); // r0 = g − H·f0, com f0 = 0
  const z = new Float64Array(cols);
  const w = new Float64Array(rows);

  // Transposta implícita (z0 = Hᵀ·r0): não transpomos nem duplicamos H em memória;
  // pool.mulVecT calcula o produto pela transposta diretamente sobre H nos worker threads.
  await pool.mulVecT(r, z); // z0 = Hᵀ·r0
  const p = Float64Array.from(z);
  let zNorm2 = dot(z, z);
  let rNorm = Math.sqrt(dot(r, r));
  const res = { f, iterations: 0, epsilon: 0, residual: rNorm, lambda: maxAbs(z) * 0.10 };

  for (let i = 0; i < maxIter; i++) {
    await pool.mulVec(p, w); // w = H·p
    const wNorm2 = dot(w, w);
    if (wNorm2 === 0 || zNorm2 === 0) break;
    const alpha = zNorm2 / wNorm2;
    axpy(alpha, p, f); // f = f + α·p
    axpy(-alpha, w, r); // r = r − α·w

    const newNorm = Math.sqrt(dot(r, r));
    res.epsilon = Math.abs(newNorm - rNorm);
    res.residual = newNorm;
    res.iterations = i + 1;
    rNorm = newNorm;
    if (res.epsilon < tol) break;

    // Transposta implícita a cada iteração (z = Hᵀ·r), sem copiar/transpor H em RAM.
    await pool.mulVecT(r, z); // z = Hᵀ·r
    const newZNorm2 = dot(z, z);
    const beta = newZNorm2 / zNorm2;
    zNorm2 = newZNorm2;
    for (let j = 0; j < cols; j++) p[j] = z[j] + beta * p[j]; // p = z + β·p
  }
  return res;
}

// Executa o CGNE (Conjugate Gradient Method Normal Error) até |ε| < tol ou
// até maxIter iterações:
//   f0 = 0, r0 = g − H·f0, p0 = Hᵀ·r0
//   α_i = (r_iᵀ·r_i) / (p_iᵀ·p_i)
//   f_{i+1} = f_i + α_i·p_i
//   r_{i+1} = r_i − α_i·H·p_i
//   β_i = (r_{i+1}ᵀ·r_{i+1}) / (r_iᵀ·r_i)
//   p_{i+1} = Hᵀ·r_{i+1} + β_i·p_i
export async function solveCGNE(pool, g, maxIter = 10, tol = 1e-4) {
  const { rows, cols } = pool;
  const f = new Float64Array(cols);
  const r = Float64Array.from(g); // r0 = g − H·f0, com f0 = 0
  const p = new Float64Array(cols);
  const z = new Float64Array(cols);
  const w = new Float64Array(rows);

  // Transposta implícita (p0 = Hᵀ·r0): calcula o produto por Hᵀ direto sobre H,
  // sem alocar nem transpor a matriz fisicamente em memória.
  await pool.mulVecT(r, p); // p0 = Hᵀ·r0
  let rNorm2 = dot(r, r);
  let rNorm = Math.sqrt(rNorm2);
  const res = { f, iterations: 0, epsilon: 0, residual: rNorm, lambda: maxAbs(p) * 0.10 };

  for (let i = 0; i < maxIter; i++) {
    const pNorm2 = dot(p, p);
    if (pNorm2 === 0 || rNorm2 === 0) break;
    await pool.mulVec(p, w); // w = H·p
    const alpha = rNorm2 / pNorm2;
    axpy(alpha, p, f); // f = f + α·p
    axpy(-alpha, w, r); // r = r − α·H·p

    const newRNorm2 = dot(r, r);
    const newNorm = Math.sqrt(newRNorm2);
    res.epsilon = Math.abs(newNorm - rNorm);
    res.residual = newNorm;
    res.iterations = i + 1;
    rNorm = newNorm;
    if (res.epsilon < tol || newRNorm2 === 0) break;

    const beta = newRNorm2 / rNorm2;
    rNorm2 = newRNorm2;
    // Transposta implícita a cada iteração (z = Hᵀ·r_{i+1}), usando a própria matriz H.
    await pool.mulVecT(r, z); // z = Hᵀ·r_{i+1}
    for (let j = 0; j < cols; j++) p[j] = z[j] + beta * p[j]; // p = Hᵀ·r_{i+1} + β·p
  }
  return res;
}

export function solveByAlgorithm(algoritmo, pool, g, maxIter = 10, tol = 1e-4) {
  if (algoritmo === 'CGNE') return solveCGNE(pool, g, maxIter, tol);
  return solve(pool, g, maxIter, tol);
}

// Devolve uma cópia de g com o ganho γ_l = 100 + (1/20)·l·√l aplicado a cada
// amostra l (1..S) de cada sensor c (1..N). O sinal é o vetor de uma matriz
// S×N em ordem de coluna: g[(c−1)·S + (l−1)].
export function applyGain(g, S, N) {
  const out = new Float64Array(g.length);
  for (let c = 0; c < N; c++) {
    for (let l = 1; l <= S; l++) {
      const k = c * S + l - 1;
      out[k] = g[k] * (100 + (l * Math.sqrt(l)) / 20);
    }
  }
  return out;
}

// Estima c = ‖HᵀH‖₂ (maior autovalor de HᵀH) por iteração de potência,
// sem montar HᵀH explicitamente.
export async function reductionFactor(pool, iters = 30) {
  const v = new Float64Array(pool.cols).fill(1 / Math.sqrt(pool.cols));
  const w = new Float64Array(pool.rows);
  const u = new Float64Array(pool.cols);
  let lambda = 0;
  for (let k = 0; k < iters; k++) {
    await pool.mulVec(v, w); // w = H·v
    await pool.mulVecT(w, u); // u = Hᵀ·H·v
    lambda = Math.sqrt(dot(u, u));
    if (lambda === 0) return 0;
    for (let j = 0; j < v.length; j++) v[j] = u[j] / lambda;
  }
  return lambda;
}
