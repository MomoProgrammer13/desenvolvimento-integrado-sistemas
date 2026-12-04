// Servidor HTTP de reconstrução CGNR, com fila de reconstrução e controle de
// admissão para evitar a saturação. Mesma API do servidor Go.
import http from 'node:http';
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { GemvPool } from './pool.js';
import { MODELS, solve, solveByAlgorithm } from './cgnr.js';
import { Sampler, summary, queueStats } from './metrics.js';
import { getMeter, getTracer } from './telemetry.js';

const MATCHED_ROUTES = new Map([
  ['POST /reconstruir', '/reconstruir'],
  ['GET /status', '/status'],
  ['GET /relatorio', '/relatorio'],
  ['POST /reset', '/reset'],
]);

export class ReconstructionServer {
  // models: { [id]: matriz H }, control: { enabled, maxQueue, maxWaitMs, maxMemMB }
  constructor(models, control, workers) {
    this.control = control;
    this.models = {};
    for (const [id, H] of Object.entries(models)) {
      this.models[id] = { ...MODELS[id], pool: new GemvPool(H, workers) };
    }
    this.queue = [];
    this.reserved = 0; // vagas reservadas enquanto o corpo HTTP chega
    this.reservedByModel = {};
    this.running = 0;
    this.estimate = {}; // tempo médio (EWMA) de reconstrução por modelo, em ms
    this.sampler = new Sampler(100, () => this.queue.length);
    this.wake = null;
    this.#resetStats();
    this.#initTelemetry();
    // Uma reconstrução por vez: cada uma já usa todos os núcleos nos produtos
    // matriz-vetor, e o GemvPool de cada modelo não pode ser usado por duas ao mesmo tempo.
    this.#worker();
  }

  #initTelemetry() {
    this.tracer = getTracer('cgnr-server-node');
    const meter = getMeter('cgnr-server-node');
    this.reconCounter = meter.createCounter('cgnr.reconstructions', {
      description: 'Total de reconstruções processadas ou recusadas',
    });
    this.durationHist = meter.createHistogram('cgnr.reconstruction.duration', {
      description: 'Tempo de reconstrução no algoritmo CGNR/CGNE',
      unit: 'ms',
    });
    this.waitHist = meter.createHistogram('cgnr.queue.wait', {
      description: 'Tempo de espera na fila FIFO',
      unit: 'ms',
    });
    this.iterationsHist = meter.createHistogram('cgnr.reconstruction.iterations', {
      description: 'Número de iterações executadas por reconstrução',
    });

    const qDepth = meter.createObservableGauge('cgnr.queue.depth', {
      description: 'Imagens aguardando na fila',
    });
    const qReserved = meter.createObservableGauge('cgnr.queue.reserved', {
      description: 'Vagas reservadas durante upload',
    });
    const wRunning = meter.createObservableGauge('cgnr.workers.running', {
      description: 'Workers em reconstrução',
    });
    const cpuGauge = meter.createObservableGauge('cgnr.process.cpu.utilization', {
      description: 'Uso médio de CPU do processo',
      unit: '%',
    });
    const rssGauge = meter.createObservableGauge('cgnr.process.memory.rss', {
      description: 'Memória residente RSS do processo',
      unit: 'MiBy',
    });

    meter.addBatchObservableCallback(
      (obs) => {
        obs.observe(qDepth, this.queue.length);
        obs.observe(qReserved, this.reserved);
        obs.observe(wRunning, this.running);
        const latest = this.sampler?.latest();
        if (latest) {
          obs.observe(cpuGauge, latest.cpu);
          obs.observe(rssGauge, latest.rss);
        }
      },
      [qDepth, qReserved, wRunning, cpuGauge, rssGauge],
    );
  }

  // Mede quanto custa uma reconstrução completa (10 iterações) de cada modelo,
  // usando o sinal g = H·1. Sem isso, o controle de admissão começaria com
  // estimativa zero e aceitaria qualquer rajada inicial. Também aquece o JIT.
  async calibrate() {
    for (const model of Object.values(this.models)) {
      const g = new Float64Array(model.rows);
      await model.pool.mulVec(new Float64Array(model.cols).fill(1), g);
      const t0 = performance.now();
      await solve(model.pool, g, 10, 0); // tolerância 0: sempre 10 iterações (pior caso)
      this.estimate[model.id] = performance.now() - t0;
    }
    return this.estimate;
  }

  #resetStats() {
    Object.assign(this, { completed: 0, rejected: 0, cancelled: 0, sumDuration: 0, sumWait: 0, first: null, last: null });
  }

  listen(port) {
    const server = http.createServer((req, res) => this.#route(req, res).catch((err) => {
      if (!res.headersSent) sendJSON(res, 500, { erro: err.message });
    }));
    return new Promise((resolve) => server.listen(port, () => resolve(server)));
  }

  async #route(req, res) {
    // CORS liberado para o cliente Nuxt, incluindo cabeçalhos W3C TraceContext.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, traceparent, tracestate, baggage');
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    res.setHeader('Access-Control-Max-Age', '600');
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();

    const parentCtx = propagation.extract(context.active(), req.headers);
    const matchedRoute = MATCHED_ROUTES.get(route);
    const attributes = {
      'http.request.method': req.method,
      'url.path': url.pathname,
    };
    if (matchedRoute) {
      attributes['http.route'] = matchedRoute;
    }
    const span = this.tracer.startSpan(
      matchedRoute ? `${req.method} ${matchedRoute}` : req.method,
      {
        kind: SpanKind.SERVER,
        attributes,
      },
      parentCtx,
    );

    let finished = false;
    let hasError = false;
    const endSpan = () => {
      if (finished) return;
      finished = true;
      const code = res.statusCode || 200;
      span.setAttribute('http.response.status_code', code);
      if (!hasError && code >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    };
    res.once('finish', endSpan);
    res.once('close', endSpan);

    return context.with(trace.setSpan(parentCtx, span), async () => {
      try {
        if (route === 'POST /reconstruir') return await this.#reconstruct(req, res, url.searchParams);
        if (route === 'GET /status') return sendJSON(res, 200, this.#status());
        if (route === 'GET /relatorio') return sendJSON(res, 200, this.#report());
        if (route === 'POST /reset') {
          this.#resetStats();
          this.sampler.reset();
          return sendJSON(res, 200, { status: 'ok' });
        }
        sendJSON(res, 404, { erro: 'rota não encontrada' });
      } catch (err) {
        hasError = true;
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw err;
      }
    });
  }

  // Recebe o sinal g como float64 little-endian no corpo e os metadados na
  // query (?cliente=&sinal=&modelo=&algoritmo=CGNR|CGNE). Responde só quando a
  // imagem fica pronta, ou 503 com Retry-After se o pedido for recusado.
  async #reconstruct(req, res, q) {
    const span = trace.getActiveSpan();
    const model = this.models[q.get('modelo')];
    if (!model) return reject(req, res, 400, `modelo inválido ou não carregado: "${q.get('modelo')}"`);
    const algoritmo = (q.get('algoritmo') || 'CGNR').trim().toUpperCase();
    if (algoritmo !== 'CGNR' && algoritmo !== 'CGNE') {
      return reject(req, res, 400, `algoritmo não suportado: ${algoritmo} (use CGNR ou CGNE)`);
    }
    span?.setAttributes({
      'cgnr.modelo': model.id,
      'cgnr.algoritmo': algoritmo,
      'cgnr.cliente': q.get('cliente') ?? '',
      'cgnr.sinal': q.get('sinal') ?? '',
    });
    const length = Number(req.headers['content-length']);
    if (length !== model.rows * 8) {
      return reject(req, res, 400, `corpo deve ter ${model.rows} float64 (${model.rows * 8} bytes), recebido ${length} bytes`);
    }

    const verdict = this.#admit(model);
    if (!verdict.ok) {
      span?.setAttribute('cgnr.admission.accepted', false);
      span?.addEvent('admission.rejected', { reason: verdict.reason, retry_after: verdict.retryAfter });
      this.reconCounter.add(1, { 'cgnr.algoritmo': algoritmo, 'cgnr.modelo': model.id, 'cgnr.status': 'rejected' });
      res.setHeader('Retry-After', String(verdict.retryAfter));
      return reject(req, res, 503, verdict.reason);
    }
    span?.setAttribute('cgnr.admission.accepted', true);

    let enqueued = false;
    let body;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
    } finally {
      if (!enqueued) {
        this.reserved--;
        this.reservedByModel[model.id] = (this.reservedByModel[model.id] ?? 1) - 1;
        enqueued = true;
      }
    }
    if (req.aborted || res.destroyed) return;
    if (body.length !== model.rows * 8) {
      return sendJSON(res, 400, {
        erro: `corpo truncado: esperado ${model.rows * 8} bytes, recebido ${body.length} bytes`,
      });
    }
    // Copia para um ArrayBuffer próprio: o Buffer pode não estar alinhado em 8 bytes.
    const g = new Float64Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.length));

    const job = {
      img: {
        cliente: q.get('cliente') ?? '', sinal: q.get('sinal') ?? '', algoritmo, modelo: model.id,
        chegada: new Date(), fila_na_chegada: this.queue.length, lado: model.side,
      },
      g,
      traceCtx: context.active(),
      cancelled: false,
    };
    span?.setAttribute('cgnr.queue.depth_on_arrival', job.img.fila_na_chegada);
    this.first ??= job.img.chegada;
    res.on('close', () => { if (!res.writableFinished) job.cancelled = true; });
    const done = new Promise((resolve) => { job.done = resolve; });
    this.queue.push(job);
    this.wake?.();
    sendJSON(res, 200, await done);
  }

  // Decide se um novo pedido pode entrar na fila e já reserva a vaga
  // atomicamente enquanto o corpo HTTP é lido, evitando ultrapassar maxQueue.
  #admit(model) {
    const c = this.control;
    if (!c.enabled) {
      this.reserved++;
      this.reservedByModel[model.id] = (this.reservedByModel[model.id] ?? 0) + 1;
      return { ok: true };
    }
    const effectiveQueue = this.queue.length + this.reserved;
    const avg = this.#avgEstimate();
    let waitMs = (this.estimate[model.id] ?? 0) + (this.running > 0 ? avg : 0);
    for (const job of this.queue) waitMs += this.estimate[job.img.modelo] ?? 0;
    for (const [id, cnt] of Object.entries(this.reservedByModel)) {
      if (cnt > 0) waitMs += cnt * (this.estimate[id] ?? 0);
    }
    const retry = (excessMs) => Math.max(1, Math.ceil(excessMs / 1000));

    if (c.maxQueue > 0 && effectiveQueue >= c.maxQueue) {
      this.rejected++;
      return { ok: false, retryAfter: retry(avg), reason: `fila cheia (${effectiveQueue} imagens)` };
    }
    if (c.maxWaitMs > 0 && waitMs > c.maxWaitMs) {
      this.rejected++;
      return {
        ok: false, retryAfter: retry(waitMs - c.maxWaitMs),
        reason: `espera estimada de ${(waitMs / 1000).toFixed(1)} s acima do limite de ${(c.maxWaitMs / 1000).toFixed(1)} s`,
      };
    }
    if (c.maxMemMB > 0) {
      const rss = this.sampler.latest().rss + (model.rows * 8) / 2 ** 20;
      if (rss > c.maxMemMB) {
        this.rejected++;
        return { ok: false, retryAfter: retry(avg), reason: `memória de ${rss.toFixed(0)} MB acima do limite de ${c.maxMemMB} MB` };
      }
    }
    this.reserved++;
    this.reservedByModel[model.id] = (this.reservedByModel[model.id] ?? 0) + 1;
    return { ok: true };
  }

  // Média das estimativas por modelo (0 enquanto não houver medidas).
  #avgEstimate() {
    const v = Object.values(this.estimate);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
  }

  async #worker() {
    for (;;) {
      if (this.closed) return;
      if (this.queue.length === 0) await new Promise((resolve) => { this.wake = resolve; });
      this.wake = null;
      if (this.closed) return;
      const job = this.queue.shift();
      if (!job) continue;
      if (job.cancelled) {
        this.cancelled++;
        this.reconCounter.add(1, {
          'cgnr.algoritmo': job.img.algoritmo,
          'cgnr.modelo': job.img.modelo,
          'cgnr.status': 'cancelled',
        });
        continue;
      }
      this.running++;
      const model = this.models[job.img.modelo];
      const img = job.img;
      const solveSpan = this.tracer.startSpan(
        'cgnr.solve',
        {
          attributes: {
            'cgnr.algoritmo': img.algoritmo,
            'cgnr.modelo': img.modelo,
            'cgnr.cliente': img.cliente,
            'cgnr.sinal': img.sinal,
          },
        },
        job.traceCtx ?? context.active(),
      );

      img.inicio = new Date();
      const t0 = performance.now();
      const res = await solveByAlgorithm(img.algoritmo, model.pool, job.g, 10, 1e-4);
      img.duracao_ms = performance.now() - t0;
      img.fim = new Date();
      img.espera_ms = img.inicio - img.chegada;
      Object.assign(img, { iteracoes: res.iterations, epsilon: res.epsilon, residuo: res.residual, f: Array.from(res.f) });

      solveSpan.setAttributes({
        'cgnr.iteracoes': img.iteracoes,
        'cgnr.epsilon': img.epsilon,
        'cgnr.residuo': img.residuo,
        'cgnr.queue.wait_ms': img.espera_ms,
        'cgnr.duration_ms': img.duracao_ms,
      });
      solveSpan.setStatus({ code: SpanStatusCode.OK });
      solveSpan.end();

      const metricAttrs = { 'cgnr.algoritmo': img.algoritmo, 'cgnr.modelo': img.modelo };
      this.reconCounter.add(1, { ...metricAttrs, 'cgnr.status': 'ok' });
      this.durationHist.record(img.duracao_ms, metricAttrs);
      this.waitHist.record(img.espera_ms, { 'cgnr.modelo': img.modelo });
      this.iterationsHist.record(img.iteracoes, metricAttrs);

      this.running--;
      this.completed++;
      this.sumDuration += img.duracao_ms;
      this.sumWait += img.espera_ms;
      this.last = img.fim;
      const old = this.estimate[img.modelo];
      this.estimate[img.modelo] = old === undefined ? img.duracao_ms : 0.7 * old + 0.3 * img.duracao_ms;
      job.done(img);
    }
  }

  #status() {
    const latest = this.sampler.latest();
    return {
      servidor: 'node', fila: this.queue.length, executando: this.running,
      concluidas: this.completed, rejeitadas: this.rejected, canceladas: this.cancelled,
      estimativa_ms: this.estimate, cpu_pct: latest.cpu, rss_mb: latest.rss,
      controle: this.#controlJSON(), espera_max_s: this.control.maxWaitMs / 1000,
    };
  }

  // Dados do relatório comparativo desde o último /reset.
  #report() {
    const samples = this.sampler.samples;
    const { avgCPU, peakRSS } = summary(samples);
    const { mean, mode } = queueStats(samples);
    const n = this.completed;
    return {
      servidor: 'node', controle: this.#controlJSON(), espera_max_s: this.control.maxWaitMs / 1000,
      imagens: n, rejeitadas: this.rejected, canceladas: this.cancelled,
      tempo_total_s: n ? (this.last - this.first) / 1000 : 0,
      tempo_medio_reconstrucao_ms: n ? this.sumDuration / n : 0,
      tempo_medio_espera_ms: n ? this.sumWait / n : 0,
      fila_media: mean, fila_moda: mode, cpu_media_pct: avgCPU, memoria_pico_mb: peakRSS,
      amostras_colunas: ['tempo_s', 'cpu_pct', 'rss_mb', 'fila'],
      amostras: samples.map((x) => [round(x.t, 3), round(x.cpu, 2), round(x.rss, 1), x.queue]),
    };
  }

  #controlJSON() {
    const c = this.control;
    return { ativo: c.enabled, fila_max: c.maxQueue, memoria_max_mb: c.maxMemMB };
  }

  async close() {
    this.closed = true;
    this.wake?.();
    this.sampler?.stop();
    await Promise.all(Object.values(this.models).map((m) => m.pool.close()));
  }
}

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

function sendJSON(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Descarta o corpo e só então responde com erro: se a conexão fosse fechada
// com o sinal ainda chegando, o cliente receberia um "connection reset".
function reject(req, res, status, message) {
  req.resume();
  req.on('end', () => sendJSON(res, status, { erro: message }));
}
