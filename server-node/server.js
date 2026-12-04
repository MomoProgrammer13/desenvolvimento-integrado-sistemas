// Servidor de reconstrução de imagens em Node.js.
// Uso: node server.js [--port 8082] [--data ../data] [--models 1,2] [--dense]
//      [--no-control] [--max-queue 20] [--max-wait 30] [--max-mem 3000] [--workers 4]
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { initTelemetry, shutdownTelemetry } from './src/telemetry.js';
import { loadMatrix } from './src/load.js';
import { loadCSR, csrMemMB } from './src/csr.js';
import { ReconstructionServer } from './src/server.js';

initTelemetry('cgnr-server-node');

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8082' },
    data: { type: 'string', default: '../data' },
    models: { type: 'string', default: '1,2' },
    dense: { type: 'boolean', default: false },
    'no-control': { type: 'boolean', default: false },
    'max-queue': { type: 'string', default: '20' },
    'max-wait': { type: 'string', default: '30' },
    'max-mem': { type: 'string', default: '3000' },
    workers: { type: 'string', default: String(os.cpus().length) },
  },
});

const models = {};
for (const id of args.models.split(',').map((s) => s.trim())) {
  const t = performance.now();
  const csvPath = path.join(args.data, `H-${id}.csv`);
  if (args.dense) {
    models[id] = await loadMatrix(csvPath);
    console.log(`H-${id} carregada densa (${models[id].rows}x${models[id].cols}) em ${((performance.now() - t) / 1000).toFixed(3)}s`);
  } else {
    const m = await loadCSR(csvPath);
    models[id] = m;
    const dens = ((m.nnz / (m.rows * m.cols)) * 100).toFixed(1);
    console.log(`H-${id} carregada CSR (${m.rows}x${m.cols}, ${dens}% nnz, ${csrMemMB(m).toFixed(1)} MB) em ${((performance.now() - t) / 1000).toFixed(3)}s`);
  }
}

const control = {
  enabled: !args['no-control'],
  maxQueue: Number(args['max-queue']),
  maxWaitMs: Number(args['max-wait']) * 1000,
  maxMemMB: Number(args['max-mem']),
};
const server = new ReconstructionServer(models, control, Number(args.workers));
const estimates = await server.calibrate();
console.log('calibração (10 iterações, ms):', Object.fromEntries(Object.entries(estimates).map(([k, v]) => [k, Math.round(v)])));
const httpServer = await server.listen(Number(args.port));
console.log(`servidor Node ouvindo em :${args.port} (controle de admissão: ${control.enabled})`);

const shutdown = async () => {
  httpServer.close();
  await shutdownTelemetry();
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
