import {
  applySignalGain,
  generateLoadPlan,
  MODEL_SPECS,
  type DispatchRecord,
  type LoadPlan,
  type PlanOptions,
  type ReconstructResponse,
  type RunSummary,
  type ServerReport,
} from '~/utils/cgnr';
import {
  flushBrowserSpans,
  formatTraceparent,
  newSpanId,
  newTraceId,
  recordBrowserSpan,
} from '~/utils/otelBrowser';

// Cache em memória dos sinais brutos (Float64Array) baixados da rota Nitro /api/signals/:file
const rawSignalCache = new Map<string, Float64Array>();
const preparedBodyCache = new Map<string, ArrayBuffer>();

export async function fetchRawSignal(file: string): Promise<Float64Array> {
  const cached = rawSignalCache.get(file);
  if (cached) return cached;
  const res = await fetch(`/api/signals/${encodeURIComponent(file)}`);
  if (!res.ok) {
    throw new Error(`Não foi possível carregar o sinal ${file} (HTTP ${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const arr = new Float64Array(buf);
  rawSignalCache.set(file, arr);
  return arr;
}

export async function getPreparedSignalBuffer(file: string, modelo: 1 | 2, applyGainFlag: boolean): Promise<ArrayBuffer> {
  const key = `${file}|${modelo}|${applyGainFlag}`;
  const cached = preparedBodyCache.get(key);
  if (cached) return cached;

  const raw = await fetchRawSignal(file);
  const spec = MODEL_SPECS[modelo];
  const finalArr = applyGainFlag ? applySignalGain(raw, spec.S, spec.N) : raw;
  // Garante um ArrayBuffer exato do tamanho do TypedArray
  const ab = finalArr.buffer.slice(finalArr.byteOffset, finalArr.byteOffset + finalArr.byteLength) as ArrayBuffer;
  preparedBodyCache.set(key, ab);
  return ab;
}

export function useSimulation() {
  const monitor = useServerMonitor();
  const comparison = useComparisonStore();

  const plan = useState<LoadPlan>('sim-plan', () =>
    generateLoadPlan({
      clients: 3,
      signalsPerClient: 15,
      intervalMs: 2000,
      seed: 1,
      models: [1, 2],
    }),
  );
  const planName = useState<string>('sim-plan-name', () => 'Plano gerado (semente 1)');
  const records = useState<DispatchRecord[]>('sim-records', () => []);
  const running = useState<boolean>('sim-running', () => false);
  const preparing = useState<boolean>('sim-preparing', () => false);
  const elapsedS = useState<number>('sim-elapsed-s', () => 0);
  const lastSummary = useState<RunSummary | null>('sim-last-summary', () => null);
  const lastServerReport = useState<ServerReport | null>('sim-last-report', () => null);
  const runError = useState<string | null>('sim-run-error', () => null);

  // Opções de execução
  const algorithm = useState<string>('sim-algorithm', () => 'CGNR');
  const retryEnabled = useState<boolean>('sim-retry', () => true);
  const maxAttempts = useState<number>('sim-max-attempts', () => 100);
  const resetBeforeRun = useState<boolean>('sim-reset-before', () => true);
  const autoSaveComparison = useState<boolean>('sim-autosave-comparison', () => true);

  let activeAbort: AbortController | null = null;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;

  function buildInitialRecords(currentPlan: LoadPlan): DispatchRecord[] {
    return currentPlan.envios.map((e, idx) => ({
      ...e,
      id: `${idx}-${e.cliente}-${e.sinal}`,
      algoritmo: algorithm.value,
      state: 'pending',
      status: 0,
      tentativas: 0,
      respostas503: 0,
      enviado_s: null,
      concluido_s: null,
      latencia_ms: null,
      espera_ms: null,
      duracao_ms: null,
      iteracoes: null,
      epsilon: null,
      residuo: null,
      fila_na_chegada: null,
      chegada: null,
      inicio: null,
      fim: null,
      lado: MODEL_SPECS[e.modelo].side,
      f: null,
      erro: null,
    }));
  }

  function setPlan(newPlan: LoadPlan, name: string) {
    plan.value = newPlan;
    planName.value = name;
    if (!running.value) {
      records.value = [];
    }
  }

  function rebuildPlan(opts: PlanOptions, name?: string) {
    const generated = generateLoadPlan(opts);
    setPlan(generated, name ?? `Gerado (${opts.clients}×${opts.signalsPerClient}, semente ${opts.seed})`);
    return generated;
  }

  function stopSimulation() {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    running.value = false;
    preparing.value = false;
  }

  function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const onAbort = () => {
        clearTimeout(id);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const id = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function startSimulation() {
    if (running.value) return;
    runError.value = null;
    lastSummary.value = null;
    lastServerReport.value = null;

    const currentPlan = plan.value;
    if (!currentPlan.envios.length) {
      runError.value = 'O plano atual não possui nenhum envio.';
      return;
    }

    const base = monitor.cleanUrl();
    if (!base) {
      runError.value = 'Informe a URL do servidor (Go :8081 ou Node :8082).';
      return;
    }

    const ac = new AbortController();
    activeAbort = ac;
    preparing.value = true;
    running.value = true;
    elapsedS.value = 0;

    // Inicializa todos os registros de envio
    records.value = buildInitialRecords(currentPlan);

    try {
      // 1) Pré-carrega todos os sinais únicos e aplica ganho no cliente antes de começar
      const uniqueKeys = new Map<string, { arquivo: string; modelo: 1 | 2; ganho: boolean }>();
      for (const e of currentPlan.envios) {
        uniqueKeys.set(`${e.arquivo}|${e.modelo}|${e.ganho}`, {
          arquivo: e.arquivo,
          modelo: e.modelo,
          ganho: e.ganho,
        });
      }
      await Promise.all(
        Array.from(uniqueKeys.values()).map((u) => getPreparedSignalBuffer(u.arquivo, u.modelo, u.ganho)),
      );

      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      // 2) Reseta estatísticas do servidor antes de iniciar, se marcado
      if (resetBeforeRun.value) {
        await monitor.resetServer(base);
      }

      preparing.value = false;
      const runTraceId = newTraceId();
      const runRootSpanId = newSpanId();
      const runStartEpoch = Date.now();
      const startPerf = performance.now();
      elapsedTimer = setInterval(() => {
        elapsedS.value = (performance.now() - startPerf) / 1000;
      }, 150);

      // 3) Dispara todos os envios conforme atraso_ms (open-loop, igual ao loadtest/run.js)
      await Promise.all(
        records.value.map(async (rec) => {
          try {
            await sleepAbortable(rec.atraso_ms, ac.signal);
          } catch {
            rec.state = 'cancelled';
            return;
          }

          const body = await getPreparedSignalBuffer(rec.arquivo, rec.modelo, rec.ganho);
          const query = new URLSearchParams({
            cliente: rec.cliente,
            sinal: rec.sinal,
            modelo: String(rec.modelo),
            algoritmo: rec.algoritmo,
          });

          const sentEpoch = Date.now();
          const sentPerf = performance.now();
          const dispatchSpanId = newSpanId();
          rec.traceId = runTraceId;
          rec.enviado_s = (sentPerf - startPerf) / 1000;
          rec.state = 'sending';

          for (;;) {
            if (ac.signal.aborted) {
              rec.state = 'cancelled';
              return;
            }
            rec.tentativas++;
            let status = 0;
            let retryAfterHeader: string | null = null;
            let responseJson: any = null;
            let errMsg: string | null = null;

            const attemptSpanId = newSpanId();
            const attemptEpoch = Date.now();
            try {
              const res = await fetch(`${base}/reconstruir?${query.toString()}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  traceparent: formatTraceparent(runTraceId, attemptSpanId),
                },
                body,
                signal: ac.signal,
              });
              status = res.status;
              retryAfterHeader = res.headers.get('Retry-After');
              try {
                responseJson = await res.json();
              } catch {
                responseJson = null;
              }
            } catch (err: any) {
              if (err?.name === 'AbortError' || ac.signal.aborted) {
                rec.state = 'cancelled';
                return;
              }
              status = 0;
              errMsg = err?.message ?? 'Falha de rede';
            }

            recordBrowserSpan({
              traceId: runTraceId,
              spanId: attemptSpanId,
              parentSpanId: dispatchSpanId,
              name: 'POST /reconstruir',
              kind: 3,
              startTimeMs: attemptEpoch,
              endTimeMs: Date.now(),
              statusCode: status === 200 ? 1 : 2,
              attributes: {
                'http.request.method': 'POST',
                'http.response.status_code': status,
                'cgnr.cliente': rec.cliente,
                'cgnr.sinal': rec.sinal,
                'cgnr.modelo': rec.modelo,
                'cgnr.algoritmo': rec.algoritmo,
                'cgnr.attempt': rec.tentativas,
              },
            });

            rec.status = status;
            if (status === 200 && responseJson) {
              const img = responseJson as ReconstructResponse;
              const nowPerf = performance.now();
              rec.concluido_s = (nowPerf - startPerf) / 1000;
              rec.latencia_ms = nowPerf - sentPerf;
              rec.espera_ms = img.espera_ms;
              rec.duracao_ms = img.duracao_ms;
              rec.iteracoes = img.iteracoes;
              rec.epsilon = img.epsilon;
              rec.residuo = img.residuo;
              rec.fila_na_chegada = img.fila_na_chegada;
              rec.chegada = img.chegada;
              rec.inicio = img.inicio;
              rec.fim = img.fim;
              rec.lado = img.lado;
              rec.f = img.f;
              rec.erro = null;
              rec.state = 'done';
              recordBrowserSpan({
                traceId: runTraceId,
                spanId: dispatchSpanId,
                parentSpanId: runRootSpanId,
                name: 'cgnr.client.dispatch',
                kind: 1,
                startTimeMs: sentEpoch,
                endTimeMs: Date.now(),
                statusCode: 1,
                attributes: {
                  'cgnr.cliente': rec.cliente,
                  'cgnr.sinal': rec.sinal,
                  'cgnr.modelo': rec.modelo,
                  'cgnr.algoritmo': rec.algoritmo,
                  'cgnr.ganho': rec.ganho,
                  'cgnr.tentativas': rec.tentativas,
                  'cgnr.respostas_503': rec.respostas503,
                },
              });
              return;
            }

            if (status === 503 || status === 0) {
              rec.respostas503++;
            }

            const retryable = status === 503 || status === 0;
            if (!retryable || !retryEnabled.value || rec.tentativas >= maxAttempts.value) {
              const nowPerf = performance.now();
              rec.concluido_s = (nowPerf - startPerf) / 1000;
              rec.latencia_ms = nowPerf - sentPerf;
              rec.erro = responseJson?.erro ?? errMsg ?? `HTTP ${status}`;
              rec.state = 'error';
              recordBrowserSpan({
                traceId: runTraceId,
                spanId: dispatchSpanId,
                parentSpanId: runRootSpanId,
                name: 'cgnr.client.dispatch',
                kind: 1,
                startTimeMs: sentEpoch,
                endTimeMs: Date.now(),
                statusCode: 2,
                attributes: {
                  'cgnr.cliente': rec.cliente,
                  'cgnr.sinal': rec.sinal,
                  'cgnr.modelo': rec.modelo,
                  'cgnr.algoritmo': rec.algoritmo,
                  'cgnr.ganho': rec.ganho,
                  'cgnr.tentativas': rec.tentativas,
                  'cgnr.respostas_503': rec.respostas503,
                  'error.message': rec.erro ?? 'erro',
                },
              });
              return;
            }

            // Reenvio cooperativo respeitando Retry-After com jitter ±20% (igual ao loadtest/run.js)
            const waitSec = Number(retryAfterHeader ?? 1) || 1;
            rec.lastRetryAfter = waitSec;
            rec.erro = responseJson?.erro ?? `Recusado (${status}), aguardando ${waitSec}s`;
            rec.state = 'retrying';
            const waitMs = waitSec * 1000 * (0.8 + Math.random() * 0.4);
            try {
              await sleepAbortable(waitMs, ac.signal);
              rec.state = 'sending';
            } catch {
              rec.state = 'cancelled';
              return;
            }
          }
        }),
      );

      const wallS = (performance.now() - startPerf) / 1000;
      elapsedS.value = wallS;
      recordBrowserSpan({
        traceId: runTraceId,
        spanId: runRootSpanId,
        name: 'cgnr.simulation.run',
        kind: 1,
        startTimeMs: runStartEpoch,
        endTimeMs: Date.now(),
        statusCode: 1,
        attributes: {
          'cgnr.plan': planName.value,
          'cgnr.algoritmo': algorithm.value,
          'cgnr.clientes': currentPlan.clientes,
          'cgnr.envios': currentPlan.envios.length,
          'cgnr.retry': retryEnabled.value,
        },
      });
      void flushBrowserSpans();

      // 4) Busca relatório final do servidor
      if (!ac.signal.aborted) {
        try {
          const report = await monitor.fetchReport(base);
          lastServerReport.value = report;

          const ok = records.value.filter((r) => r.state === 'done');
          const lats = ok.map((r) => r.latencia_ms ?? 0).sort((a, b) => a - b);
          const pct = (p: number) =>
            lats.length ? lats[Math.min(lats.length - 1, Math.floor(p * lats.length))]! : 0;

          const summary: RunSummary = {
            servidor: report.servidor,
            url: base,
            planName: planName.value,
            executedAt: new Date().toISOString(),
            controle: report.controle.ativo,
            retry: retryEnabled.value,
            envios: records.value.length,
            sucesso: ok.length,
            recusados_finais: records.value.length - ok.length,
            respostas_503: records.value.reduce((acc, r) => acc + r.respostas503, 0),
            tempo_parede_s: wallS,
            imagens_por_s: wallS > 0 ? ok.length / wallS : 0,
            latencia_media_ms: lats.reduce((a, b) => a + b, 0) / (lats.length || 1),
            latencia_p50_ms: pct(0.5),
            latencia_p95_ms: pct(0.95),
            latencia_max_ms: lats.at(-1) ?? 0,
            servidor_tempo_total_s: report.tempo_total_s,
            servidor_reconstrucao_media_ms: report.tempo_medio_reconstrucao_ms,
            servidor_espera_media_ms: report.tempo_medio_espera_ms,
            fila_media: report.fila_media,
            fila_moda: report.fila_moda,
            cpu_media_pct: report.cpu_media_pct,
            memoria_pico_mb: report.memoria_pico_mb,
            rejeicoes_servidor: report.rejeitadas,
          };
          lastSummary.value = summary;

          if (autoSaveComparison.value && ok.length > 0) {
            comparison.saveCapturedRun({
              label: `${report.servidor.toUpperCase()} (${algorithm.value}) — ${planName.value}`,
              report,
              summary,
              planMeta: {
                semente: currentPlan.semente,
                clientes: currentPlan.clientes,
                sinais_por_cliente: currentPlan.sinais_por_cliente,
                intervalo_medio_ms: currentPlan.intervalo_medio_ms,
                envios: currentPlan.envios.length,
              },
            });
          }
        } catch (err: any) {
          runError.value = `Simulação concluída, mas falhou ao obter /relatorio: ${err?.message ?? err}`;
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        runError.value = err?.message ?? String(err);
      }
    } finally {
      if (elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
      activeAbort = null;
      preparing.value = false;
      running.value = false;
      monitor.refreshStatus();
    }
  }

  const nextStepIndex = computed(() => {
    const idx = records.value.findIndex((r) => r.state === 'pending');
    if (idx !== -1) return idx;
    return 0;
  });

  const hasPendingSteps = computed(() => records.value.some((r) => r.state === 'pending'));

  async function runSingleStep() {
    if (running.value) return;
    runError.value = null;

    const currentPlan = plan.value;
    if (!currentPlan.envios.length) {
      runError.value = 'O plano atual não possui nenhum envio.';
      return;
    }

    const base = monitor.cleanUrl();
    if (!base) {
      runError.value = 'Informe a URL do servidor (Go :8081 ou Node :8082).';
      return;
    }

    const isFreshSeries =
      records.value.length !== currentPlan.envios.length ||
      !records.value.some((r) => r.state === 'pending');

    if (isFreshSeries) {
      records.value = buildInitialRecords(currentPlan);
      lastSummary.value = null;
      lastServerReport.value = null;
      elapsedS.value = 0;
    }

    const rec = records.value.find((r) => r.state === 'pending');
    if (!rec) return;

    const ac = new AbortController();
    activeAbort = ac;
    preparing.value = true;
    running.value = true;

    try {
      const body = await getPreparedSignalBuffer(rec.arquivo, rec.modelo, rec.ganho);
      if (ac.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      if (isFreshSeries && resetBeforeRun.value) {
        await monitor.resetServer(base);
      }

      preparing.value = false;
      rec.algoritmo = algorithm.value;

      const traceId = newTraceId();
      const dispatchSpanId = newSpanId();
      const sentEpoch = Date.now();
      const sentPerf = performance.now();
      rec.traceId = traceId;
      rec.enviado_s = 0;
      rec.state = 'sending';

      const query = new URLSearchParams({
        cliente: rec.cliente,
        sinal: rec.sinal,
        modelo: String(rec.modelo),
        algoritmo: rec.algoritmo,
      });

      for (;;) {
        if (ac.signal.aborted) {
          rec.state = 'cancelled';
          return;
        }
        rec.tentativas++;
        let status = 0;
        let retryAfterHeader: string | null = null;
        let responseJson: any = null;
        let errMsg: string | null = null;

        const attemptSpanId = newSpanId();
        const attemptEpoch = Date.now();
        try {
          const res = await fetch(`${base}/reconstruir?${query.toString()}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              traceparent: formatTraceparent(traceId, attemptSpanId),
            },
            body,
            signal: ac.signal,
          });
          status = res.status;
          retryAfterHeader = res.headers.get('Retry-After');
          try {
            responseJson = await res.json();
          } catch {
            responseJson = null;
          }
        } catch (err: any) {
          if (err?.name === 'AbortError' || ac.signal.aborted) {
            rec.state = 'cancelled';
            return;
          }
          status = 0;
          errMsg = err?.message ?? 'Falha de rede';
        }

        recordBrowserSpan({
          traceId,
          spanId: attemptSpanId,
          parentSpanId: dispatchSpanId,
          name: 'POST /reconstruir',
          kind: 3,
          startTimeMs: attemptEpoch,
          endTimeMs: Date.now(),
          statusCode: status === 200 ? 1 : 2,
          attributes: {
            'http.request.method': 'POST',
            'http.response.status_code': status,
            'cgnr.cliente': rec.cliente,
            'cgnr.sinal': rec.sinal,
            'cgnr.modelo': rec.modelo,
            'cgnr.algoritmo': rec.algoritmo,
            'cgnr.attempt': rec.tentativas,
            'cgnr.mode': 'single_step',
          },
        });

        rec.status = status;
        if (status === 200 && responseJson) {
          const img = responseJson as ReconstructResponse;
          const durWallMs = performance.now() - sentPerf;
          rec.concluido_s = durWallMs / 1000;
          rec.latencia_ms = durWallMs;
          rec.espera_ms = img.espera_ms;
          rec.duracao_ms = img.duracao_ms;
          rec.iteracoes = img.iteracoes;
          rec.epsilon = img.epsilon;
          rec.residuo = img.residuo;
          rec.fila_na_chegada = img.fila_na_chegada;
          rec.chegada = img.chegada;
          rec.inicio = img.inicio;
          rec.fim = img.fim;
          rec.lado = img.lado;
          rec.f = img.f;
          rec.erro = null;
          rec.state = 'done';
          recordBrowserSpan({
            traceId,
            spanId: dispatchSpanId,
            name: 'cgnr.client.dispatch',
            kind: 1,
            startTimeMs: sentEpoch,
            endTimeMs: Date.now(),
            statusCode: 1,
            attributes: {
              'cgnr.cliente': rec.cliente,
              'cgnr.sinal': rec.sinal,
              'cgnr.modelo': rec.modelo,
              'cgnr.algoritmo': rec.algoritmo,
              'cgnr.ganho': rec.ganho,
              'cgnr.tentativas': rec.tentativas,
              'cgnr.mode': 'single_step',
            },
          });
          break;
        }

        if (status === 503 || status === 0) {
          rec.respostas503++;
        }

        const retryable = status === 503 || status === 0;
        if (!retryable || !retryEnabled.value || rec.tentativas >= maxAttempts.value) {
          const durWallMs = performance.now() - sentPerf;
          rec.concluido_s = durWallMs / 1000;
          rec.latencia_ms = durWallMs;
          rec.erro = responseJson?.erro ?? errMsg ?? `HTTP ${status}`;
          rec.state = 'error';
          recordBrowserSpan({
            traceId,
            spanId: dispatchSpanId,
            name: 'cgnr.client.dispatch',
            kind: 1,
            startTimeMs: sentEpoch,
            endTimeMs: Date.now(),
            statusCode: 2,
            attributes: {
              'cgnr.cliente': rec.cliente,
              'cgnr.sinal': rec.sinal,
              'cgnr.modelo': rec.modelo,
              'cgnr.algoritmo': rec.algoritmo,
              'cgnr.ganho': rec.ganho,
              'cgnr.tentativas': rec.tentativas,
              'cgnr.mode': 'single_step',
              'error.message': rec.erro ?? 'erro',
            },
          });
          break;
        }

        const waitSec = Number(retryAfterHeader ?? 1) || 1;
        rec.lastRetryAfter = waitSec;
        rec.erro = responseJson?.erro ?? `Recusado (${status}), aguardando ${waitSec}s`;
        rec.state = 'retrying';
        const waitMs = waitSec * 1000 * (0.8 + Math.random() * 0.4);
        try {
          await sleepAbortable(waitMs, ac.signal);
          rec.state = 'sending';
        } catch {
          rec.state = 'cancelled';
          return;
        }
      }

      void flushBrowserSpans();

      if (!ac.signal.aborted) {
        try {
          const report = await monitor.fetchReport(base);
          lastServerReport.value = report;
          const ok = records.value.filter((r) => r.state === 'done');
          const lats = ok.map((r) => r.latencia_ms ?? 0).sort((a, b) => a - b);
          const pct = (p: number) =>
            lats.length ? lats[Math.min(lats.length - 1, Math.floor(p * lats.length))]! : 0;
          const wallS = Math.max(report.tempo_total_s, (rec.latencia_ms ?? 0) / 1000);
          elapsedS.value = wallS;
          lastSummary.value = {
            servidor: report.servidor,
            url: base,
            planName: `${planName.value} (passo a passo)`,
            executedAt: new Date().toISOString(),
            controle: report.controle.ativo,
            retry: retryEnabled.value,
            envios: records.value.filter((r) => r.state !== 'pending').length,
            sucesso: ok.length,
            recusados_finais: records.value.filter((r) => r.state === 'error').length,
            respostas_503: records.value.reduce((acc, r) => acc + r.respostas503, 0),
            tempo_parede_s: wallS,
            imagens_por_s: wallS > 0 ? ok.length / wallS : 0,
            latencia_media_ms: lats.reduce((a, b) => a + b, 0) / (lats.length || 1),
            latencia_p50_ms: pct(0.5),
            latencia_p95_ms: pct(0.95),
            latencia_max_ms: lats.at(-1) ?? 0,
            servidor_tempo_total_s: report.tempo_total_s,
            servidor_reconstrucao_media_ms: report.tempo_medio_reconstrucao_ms,
            servidor_espera_media_ms: report.tempo_medio_espera_ms,
            fila_media: report.fila_media,
            fila_moda: report.fila_moda,
            cpu_media_pct: report.cpu_media_pct,
            memoria_pico_mb: report.memoria_pico_mb,
            rejeicoes_servidor: report.rejeitadas,
          };
        } catch (err: any) {
          runError.value = `Sinal concluído, mas falhou ao obter /relatorio: ${err?.message ?? err}`;
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        runError.value = err?.message ?? String(err);
      }
    } finally {
      activeAbort = null;
      preparing.value = false;
      running.value = false;
      monitor.refreshStatus();
    }
  }

  return {
    plan,
    planName,
    records,
    running,
    preparing,
    elapsedS,
    lastSummary,
    lastServerReport,
    runError,
    algorithm,
    retryEnabled,
    maxAttempts,
    resetBeforeRun,
    autoSaveComparison,
    nextStepIndex,
    hasPendingSteps,
    setPlan,
    rebuildPlan,
    startSimulation,
    runSingleStep,
    stopSimulation,
  };
}
