// Pool de worker_threads para os produtos matriz-vetor H·x e Hᵀ·x.
// Suporta tanto matriz esparsa CSR quanto matriz densa, sempre em SharedArrayBuffer
// (zero cópias da matriz H entre threads).
import os from 'node:os';
import { MessageChannel, Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { time as pprofTime, encode as pprofEncode } from '@datadog/pprof';
import {
  getProfileSampleIntervalUs,
  getProfileUploadRateMs,
  isProfilingEnabled,
  normalizePprofProfile,
  registerWorkerCollector,
  unregisterWorkerCollector,
} from './profiles.js';

const shared = (n) => new Float64Array(new SharedArrayBuffer(n * 8));

function csrMulVec(rowPtr, colIdx, vals, r0, r1, xCols, yRows) {
  for (let i = r0; i < r1; i++) {
    let s = 0;
    const p0 = rowPtr[i];
    const p1 = rowPtr[i + 1];
    for (let k = p0; k < p1; k++) s += vals[k] * xCols[colIdx[k]];
    yRows[i] = s;
  }
}

function csrMulVecT(rowPtr, colIdx, vals, r0, r1, xRows, acc, partials, partOffset) {
  // Produto pela transposta (y = Hᵀ·x) no formato CSR sem transpor H em memória:
  // percorre o bloco de linhas do worker e acumula H[i, col] * x[i] na posição col.
  acc.fill(0);
  for (let i = r0; i < r1; i++) {
    const xi = xRows[i];
    if (xi === 0) continue;
    const p0 = rowPtr[i];
    const p1 = rowPtr[i + 1];
    for (let k = p0; k < p1; k++) acc[colIdx[k]] += vals[k] * xi;
  }
  // Salva o acumulador parcial deste worker em SharedArrayBuffer para soma final.
  partials.set(acc, partOffset);
}

function denseMulVec(H, cols, r0, r1, xCols, yRows) {
  for (let i = r0; i < r1; i++) {
    let s = 0;
    const off = i * cols;
    for (let j = 0; j < cols; j++) s += H[off + j] * xCols[j];
    yRows[i] = s;
  }
}

function denseMulVecT(H, rows, cols, c0, c1, xRows, acc, yCols) {
  // Produto pela transposta (y = Hᵀ·x) no modo denso (--dense) sem transpor H:
  // cada worker fica responsável por uma faixa disjunta de colunas [c0, c1) e
  // acumula H[i, j] * x[i] direto em yCols[c0..c1), sem precisar de redução depois.
  acc.fill(0);
  const width = c1 - c0;
  for (let i = 0; i < rows; i++) {
    const xi = xRows[i];
    if (xi === 0) continue;
    const off = i * cols + c0;
    for (let j = 0; j < width; j++) acc[j] += H[off + j] * xi;
  }
  yCols.set(acc, c0);
}

if (!isMainThread && workerData?.gemvWorker) {
  if (workerData.profilePort) {
    const pPort = workerData.profilePort;
    const sampleIntervalUs = workerData.profileSampleIntervalUs || 10000;
    const uploadRateMs = workerData.profileUploadRateMs || 15000;
    let started = false;
    try {
      pprofTime.start({
        durationMillis: uploadRateMs,
        intervalMicros: sampleIntervalUs,
        withContexts: false,
        workaroundV8Bug: true,
        collectCpuTime: false,
      });
      started = true;
    } catch {
      started = false;
    }

    pPort.on('message', async (msg) => {
      if (msg === 'flush') {
        if (!started || !pprofTime.isStarted()) {
          pPort.postMessage({ buffer: null });
          return;
        }
        try {
          const rawProfile = pprofTime.stop(true);
          if (!rawProfile || !rawProfile.sample?.length) {
            pPort.postMessage({ buffer: null });
            return;
          }
          const encoded = await pprofEncode(normalizePprofProfile(rawProfile));
          const copy = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength).slice();
          pPort.postMessage({ buffer: copy }, [copy.buffer]);
        } catch {
          pPort.postMessage({ buffer: null });
        }
      } else if (msg === 'stop') {
        if (started && pprofTime.isStarted()) {
          try {
            pprofTime.stop(false);
          } catch {
            // ignore
          }
        }
        started = false;
        pPort.close();
      }
    });
  }

  const { format } = workerData;

  if (format === 'csr') {
    const { rowPtr, colIdx, vals, cols, r0, r1, workerIdx, xCols, xRows, yRows, partials } = workerData;
    const acc = new Float64Array(cols);
    const partOffset = workerIdx * cols;

    parentPort.on('message', function onCsrMessage(op) {
      if (op === 'mulVec') {
        csrMulVec(rowPtr, colIdx, vals, r0, r1, xCols, yRows);
      } else {
        csrMulVecT(rowPtr, colIdx, vals, r0, r1, xRows, acc, partials, partOffset);
      }
      parentPort.postMessage(op);
    });
  } else {
    const { H, rows, cols, r0, r1, c0, c1, xCols, xRows, yRows, yCols } = workerData;
    const acc = new Float64Array(c1 - c0);
    parentPort.on('message', function onDenseMessage(op) {
      if (op === 'mulVec') {
        denseMulVec(H, cols, r0, r1, xCols, yRows);
      } else {
        denseMulVecT(H, rows, cols, c0, c1, xRows, acc, yCols);
      }
      parentPort.postMessage(op);
    });
  }
}

// Divide [0, rows) em até `workers` intervalos balanceados por nnz.
function nnzRanges(rowPtr, rows, workers) {
  if (workers <= 1 || rows < workers) return [[0, rows]];
  const totalNNZ = rowPtr[rows];
  if (totalNNZ === 0) return [[0, rows]];
  const ranges = [];
  let prev = 0;
  for (let w = 1; w < workers; w++) {
    const target = Math.round((totalNNZ * w) / workers);
    let lo = prev;
    let hi = rows;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rowPtr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > prev) {
      ranges.push([prev, lo]);
      prev = lo;
    }
  }
  if (prev < rows) ranges.push([prev, rows]);
  return ranges;
}

export class GemvPool {
  constructor(H, workers = os.cpus().length) {
    this.rows = H.rows;
    this.cols = H.cols;
    this.isCSR = H.format === 'csr';
    this.xCols = shared(H.cols);
    this.xRows = shared(H.rows);
    this.yRows = shared(H.rows);
    this.yCols = shared(H.cols);
    this.workers = [];
    this.profilePorts = [];
    this.profileCollector = null;

    const profilingOn = isProfilingEnabled();
    const profileSampleIntervalUs = getProfileSampleIntervalUs();
    const profileUploadRateMs = getProfileUploadRateMs();
    const spawnWorker = (data) => {
      if (!profilingOn) {
        return new Worker(new URL(import.meta.url), { workerData: data });
      }
      const { port1, port2 } = new MessageChannel();
      this.profilePorts.push(port1);
      return new Worker(new URL(import.meta.url), {
        workerData: { ...data, profilePort: port2, profileSampleIntervalUs, profileUploadRateMs },
        transferList: [port2],
      });
    };

    if (this.isCSR) {
      const ranges = nnzRanges(H.rowPtr, H.rows, workers);
      this.workerCount = ranges.length;
      this.partials = shared(this.workerCount * H.cols);
      for (let k = 0; k < ranges.length; k++) {
        const [r0, r1] = ranges[k];
        this.workers.push(spawnWorker({
          gemvWorker: true,
          format: 'csr',
          rowPtr: H.rowPtr,
          colIdx: H.colIdx,
          vals: H.vals,
          cols: H.cols,
          r0,
          r1,
          workerIdx: k,
          xCols: this.xCols,
          xRows: this.xRows,
          yRows: this.yRows,
          partials: this.partials,
        }));
      }
    } else {
      const rowChunk = Math.ceil(H.rows / workers);
      const colChunk = Math.ceil(H.cols / workers);
      for (let k = 0; k < workers; k++) {
        this.workers.push(spawnWorker({
          gemvWorker: true,
          format: 'dense',
          H: H.data,
          rows: H.rows,
          cols: H.cols,
          r0: Math.min(k * rowChunk, H.rows),
          r1: Math.min((k + 1) * rowChunk, H.rows),
          c0: Math.min(k * colChunk, H.cols),
          c1: Math.min((k + 1) * colChunk, H.cols),
          xCols: this.xCols,
          xRows: this.xRows,
          yRows: this.yRows,
          yCols: this.yCols,
        }));
      }
    }

    if (this.profilePorts.length > 0) {
      this.profileCollector = () => this.#collectWorkerProfiles();
      registerWorkerCollector(this.profileCollector);
    }
  }

  async #collectWorkerProfiles() {
    const results = await Promise.all(
      this.profilePorts.map(
        (port) =>
          new Promise((resolve) => {
            const onMsg = (msg) => {
              resolve(msg?.buffer ? { buffer: msg.buffer } : null);
            };
            port.once('message', onMsg);
            try {
              port.postMessage('flush');
            } catch {
              port.off('message', onMsg);
              resolve(null);
            }
          }),
      ),
    );
    return results.filter(Boolean);
  }

  #run(op) {
    return Promise.all(this.workers.map((w) => new Promise((resolve) => {
      w.once('message', resolve);
      w.postMessage(op);
    })));
  }

  // y = H·x
  async mulVec(x, y) {
    this.xCols.set(x);
    await this.#run('mulVec');
    y.set(this.yRows);
  }

  // y = Hᵀ·x (produto pela transposta sem alocar/transpor a matriz H em memória).
  async mulVecT(x, y) {
    this.xRows.set(x);
    await this.#run('mulVecT');
    if (this.isCSR) {
      // No CSR cada worker acumulou um vetor parcial do seu bloco de linhas; somamos tudo aqui.
      y.fill(0);
      const cols = this.cols;
      const partials = this.partials;
      for (let w = 0; w < this.workerCount; w++) {
        const off = w * cols;
        for (let j = 0; j < cols; j++) y[j] += partials[off + j];
      }
    } else {
      // No modo denso cada worker já escreveu sua faixa disjunta de colunas direto em yCols.
      y.set(this.yCols);
    }
  }

  close() {
    if (this.profileCollector) {
      unregisterWorkerCollector(this.profileCollector);
      this.profileCollector = null;
    }
    for (const port of this.profilePorts) {
      try {
        port.postMessage('stop');
        port.close();
      } catch {
        // ignore
      }
    }
    this.profilePorts = [];
    return Promise.all(this.workers.map((w) => w.terminate()));
  }
}
