// Gerador de carga para os servidores de reconstrução.
//
// 1) Cria um plano de envios (reproduzível pela semente) ou carrega um plano salvo,
//    para que os dois servidores recebam exatamente a mesma sequência de sinais.
// 2) Simula os clientes: cada um envia seus sinais em intervalos aleatórios
//    (chegadas de Poisson), sem esperar a resposta do anterior. O ganho é
//    aplicado aqui, no cliente.
// 3) Ao final, salva as requisições e o relatório do servidor.
//
// Uso:
//   node run.js --plan planos/moderado.json --create --clients 3 --signals 15 --interval 2000 --seed 1
//   node run.js --plan planos/moderado.json --url http://localhost:8081 --out ../results/saturacao/go-moderado [--retry]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { getTracer, initOtel, injectTraceHeaders, shutdownOtel } from './otel.js';

initOtel('cgnr-loadtest');

const SIGNALS = {
  1: { rows: 50816, S: 794, N: 64, files: ['G-1.csv', 'G-2.csv', 'A-60x60-1.csv'] },
  2: { rows: 27904, S: 436, N: 64, files: ['g-30x30-1.csv', 'g-30x30-2.csv', 'A-30x30-1.csv'] },
};

const { values: args } = parseArgs({
  options: {
    plan: { type: 'string' },
    create: { type: 'boolean', default: false },
    clients: { type: 'string', default: '3' },
    signals: { type: 'string', default: '15' },
    interval: { type: 'string', default: '2000' },
    seed: { type: 'string', default: '1' },
    models: { type: 'string', default: '1,2' },
    url: { type: 'string' },
    data: { type: 'string', default: '../data' },
    out: { type: 'string' },
    algorithm: { type: 'string', default: 'CGNR' },
    retry: { type: 'boolean', default: false },
    'max-attempts': { type: 'string', default: '100' },
  },
});

try {
  if (!args.plan) await fail('informe --plan');
  if (args.create) {
    const plan = createPlan();
    fs.mkdirSync(path.dirname(args.plan), { recursive: true });
    fs.writeFileSync(args.plan, JSON.stringify(plan, null, 2));
    const last = Math.max(...plan.envios.map((e) => e.atraso_ms));
    console.log(`plano com ${plan.envios.length} envios (${plan.clientes} clientes), último em ${(last / 1000).toFixed(1)} s -> ${args.plan}`);
  }
  if (args.url) {
    await execute(JSON.parse(fs.readFileSync(args.plan, 'utf8')));
  }
} finally {
  await shutdownOtel();
}

// Gerador pseudoaleatório com semente (mulberry32), para o plano ser reproduzível.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createPlan() {
  const rand = rng(Number(args.seed));
  const models = args.models.split(',').map(Number);
  const mean = Number(args.interval);
  const envios = [];
  for (let c = 1; c <= Number(args.clients); c++) {
    let t = 0;
    for (let k = 1; k <= Number(args.signals); k++) {
      t += -Math.log(1 - rand()) * mean; // intervalo exponencial com média `mean`
      const modelo = models[Math.floor(rand() * models.length)];
      const arquivo = SIGNALS[modelo].files[Math.floor(rand() * 3)];
      envios.push({
        cliente: `cliente-${c}`, sinal: `c${c}-s${String(k).padStart(2, '0')}`,
        arquivo, modelo, ganho: rand() < 0.5, atraso_ms: Math.round(t),
      });
    }
  }
  envios.sort((a, b) => a.atraso_ms - b.atraso_ms);
  return { semente: Number(args.seed), clientes: Number(args.clients), sinais_por_cliente: Number(args.signals), intervalo_medio_ms: mean, envios };
}

// γ_l = 100 + (1/20)·l·√l para cada amostra l de cada sensor (g em ordem de coluna S×N).
function applyGain(g, S, N) {
  const out = new Float64Array(g.length);
  for (let c = 0; c < N; c++) {
    for (let l = 1; l <= S; l++) out[c * S + l - 1] = g[c * S + l - 1] * (100 + (l * Math.sqrt(l)) / 20);
  }
  return out;
}

function loadSignal(file) {
  const values = fs.readFileSync(path.join(args.data, file), 'utf8').split(/\r?\n/).filter((s) => s.trim() !== '');
  return Float64Array.from(values, Number);
}

function post(url, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': body.length,
        ...injectTraceHeaders(extraHeaders),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function execute(plan) {
  if (!args.out) await fail('informe --out');
  fs.mkdirSync(args.out, { recursive: true });
  const base = args.url.replace(/\/$/, '');
  const cache = new Map();
  const signal = (e) => {
    const key = `${e.arquivo}|${e.ganho}`;
    if (!cache.has(key)) {
      const { S, N } = SIGNALS[e.modelo];
      const g = loadSignal(e.arquivo);
      cache.set(key, Buffer.from((e.ganho ? applyGain(g, S, N) : g).buffer));
    }
    return cache.get(key);
  };
  plan.envios.forEach(signal); // lê e prepara todos os sinais antes de começar

  await post(`${base}/reset`, Buffer.alloc(0));
  console.log(`executando ${plan.envios.length} envios contra ${base} (retry: ${args.retry}, alg: ${args.algorithm})`);
  const start = performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const tracer = getTracer();

  const results = await tracer.startActiveSpan(
    'cgnr.loadtest.run',
    {
      attributes: {
        'cgnr.plan.clients': plan.clientes,
        'cgnr.plan.signals_per_client': plan.sinais_por_cliente,
        'cgnr.plan.seed': plan.semente,
        'cgnr.algoritmo': args.algorithm,
        'cgnr.retry': args.retry,
      },
    },
    async (runSpan) => {
      try {
        return await Promise.all(plan.envios.map(async (e) => {
          await sleep(e.atraso_ms);
          const q = new URLSearchParams({ cliente: e.cliente, sinal: e.sinal, modelo: e.modelo, algoritmo: args.algorithm });
          return tracer.startActiveSpan(
            'cgnr.loadtest.dispatch',
            {
              kind: SpanKind.CLIENT,
              attributes: {
                'cgnr.cliente': e.cliente,
                'cgnr.sinal': e.sinal,
                'cgnr.modelo': e.modelo,
                'cgnr.algoritmo': args.algorithm,
                'cgnr.ganho': e.ganho,
              },
            },
            async (dispatchSpan) => {
              try {
                const sent = performance.now();
                let attempts = 0;
                let res;
                for (;;) {
                  attempts++;
                  try {
                    res = await post(`${base}/reconstruir?${q}`, signal(e));
                  } catch (err) {
                    // Falha de rede (ex.: conexão recusada ou resetada): conta como recusa.
                    res = { status: 0, headers: {}, body: JSON.stringify({ erro: err.code ?? err.message }) };
                  }
                  const retryable = res.status === 503 || res.status === 0;
                  if (!retryable || !args.retry || attempts >= Number(args['max-attempts'])) break;
                  const wait = Number(res.headers['retry-after'] ?? 1) * 1000;
                  dispatchSpan.addEvent('retry.503', { attempt: attempts, retry_after_ms: wait });
                  await sleep(wait * (0.8 + Math.random() * 0.4)); // jitter para os clientes não voltarem juntos
                }
                const r = {
                  ...e, status: res.status, tentativas: attempts,
                  enviado_s: (sent - start) / 1000, concluido_s: (performance.now() - start) / 1000,
                };
                r.latencia_ms = (r.concluido_s - r.enviado_s) * 1000;
                if (res.status === 200) {
                  const img = JSON.parse(res.body);
                  Object.assign(r, { espera_ms: img.espera_ms, duracao_ms: img.duracao_ms, iteracoes: img.iteracoes, inicio: img.inicio, fim: img.fim });
                  dispatchSpan.setStatus({ code: SpanStatusCode.OK });
                } else {
                  try {
                    r.erro = JSON.parse(res.body).erro;
                  } catch {
                    r.erro = res.body;
                  }
                  dispatchSpan.setStatus({ code: SpanStatusCode.ERROR, message: r.erro });
                }
                dispatchSpan.setAttributes({ 'http.response.status_code': res.status, 'cgnr.tentativas': attempts });
                process.stdout.write(res.status === 200 ? '.' : 'x');
                return r;
              } catch (err) {
                dispatchSpan.recordException(err);
                dispatchSpan.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
                throw err;
              } finally {
                dispatchSpan.end();
              }
            },
          );
        }));
      } finally {
        runSpan.end();
      }
    },
  );
  const wall = (performance.now() - start) / 1000;
  process.stdout.write('\n');

  const report = await new Promise((resolve, reject) => {
    http.get(`${base}/relatorio`, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => resolve(JSON.parse(s)));
    }).on('error', reject);
  });
  fs.writeFileSync(path.join(args.out, 'relatorio-servidor.json'), JSON.stringify(report));
  const cols = ['cliente', 'sinal', 'arquivo', 'modelo', 'ganho', 'status', 'tentativas', 'enviado_s', 'concluido_s', 'latencia_ms', 'espera_ms', 'duracao_ms', 'iteracoes'];
  fs.writeFileSync(path.join(args.out, 'requisicoes.csv'),
    [cols.join(','), ...results.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n') + '\n');

  const ok = results.filter((r) => r.status === 200);
  const lat = ok.map((r) => r.latencia_ms).sort((a, b) => a - b);
  const pct = (p) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : 0);
  const summary = {
    servidor: report.servidor, controle: report.controle.ativo, retry: args.retry,
    envios: results.length, sucesso: ok.length, recusados_finais: results.length - ok.length,
    // Todas as tentativas antes da última foram 503; a última também, se o envio não teve sucesso.
    respostas_503: results.reduce((s, r) => s + r.tentativas - 1 + (r.status !== 200 ? 1 : 0), 0),
    tempo_parede_s: wall, imagens_por_s: ok.length / wall,
    latencia_media_ms: lat.reduce((a, b) => a + b, 0) / (lat.length || 1),
    latencia_p50_ms: pct(0.5), latencia_p95_ms: pct(0.95), latencia_max_ms: lat.at(-1) ?? 0,
    servidor_tempo_total_s: report.tempo_total_s, servidor_reconstrucao_media_ms: report.tempo_medio_reconstrucao_ms,
    servidor_espera_media_ms: report.tempo_medio_espera_ms, fila_media: report.fila_media, fila_moda: report.fila_moda,
    cpu_media_pct: report.cpu_media_pct, memoria_pico_mb: report.memoria_pico_mb, rejeicoes_servidor: report.rejeitadas,
  };
  fs.writeFileSync(path.join(args.out, 'resumo.json'), JSON.stringify(summary, null, 2));
  console.log(summary);
}

async function fail(msg) {
  console.error(msg);
  await shutdownOtel();
  process.exit(2);
}
