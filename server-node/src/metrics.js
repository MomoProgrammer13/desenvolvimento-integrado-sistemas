// Amostragem periódica do uso de CPU e memória do próprio processo (inclui as
// worker_threads, que fazem parte do mesmo processo) e, opcionalmente, do
// tamanho da fila de reconstrução.
import fs from 'node:fs';
import os from 'node:os';

export class Sampler {
  constructor(intervalMs = 100, queue = null) {
    this.samples = [];
    this.start = performance.now();
    const ncpu = os.cpus().length;
    let lastCPU = process.cpuUsage();
    let lastT = this.start;
    this.timer = setInterval(() => {
      const now = performance.now();
      const cpu = process.cpuUsage(lastCPU); // delta em µs desde a última amostra
      const pct = ((cpu.user + cpu.system) / 1000 / (now - lastT) / ncpu) * 100;
      lastCPU = process.cpuUsage();
      lastT = now;
      this.samples.push({
        t: (now - this.start) / 1000, cpu: pct, rss: process.memoryUsage.rss() / 2 ** 20, queue: queue ? queue() : 0,
      });
    }, intervalMs);
  }

  latest() {
    return this.samples.at(-1) ?? { t: 0, cpu: 0, rss: 0, queue: 0 };
  }

  // Descarta as amostras e reinicia a contagem de tempo.
  reset() {
    this.samples = [];
    this.start = performance.now();
  }

  stop() {
    clearInterval(this.timer);
    return this.samples;
  }
}

// CPU média (% da máquina inteira) e pico de memória residente (MB).
export function summary(samples) {
  const avgCPU = samples.reduce((s, x) => s + x.cpu, 0) / (samples.length || 1);
  const peakRSS = samples.reduce((m, x) => Math.max(m, x.rss), 0);
  return { avgCPU, peakRSS };
}

// Média e moda do tamanho da fila.
export function queueStats(samples) {
  const counts = new Map();
  let sum = 0;
  for (const x of samples) {
    sum += x.queue;
    counts.set(x.queue, (counts.get(x.queue) ?? 0) + 1);
  }
  let mode = 0;
  let best = -1;
  for (const [q, n] of counts) {
    if (n > best || (n === best && q < mode)) {
      mode = q;
      best = n;
    }
  }
  return { mean: sum / (samples.length || 1), mode };
}

export function saveCSV(path, samples) {
  const lines = ['tempo_s,cpu_pct,rss_mb,fila',
    ...samples.map((x) => `${x.t.toFixed(3)},${x.cpu.toFixed(2)},${x.rss.toFixed(1)},${x.queue}`)];
  fs.writeFileSync(path, lines.join('\n') + '\n');
}
