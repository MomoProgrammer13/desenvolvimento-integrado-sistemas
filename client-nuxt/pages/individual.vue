<script setup lang="ts">
import { downloadDataUrl, renderImageToDataUrl, type ColorMap } from '~/utils/canvas';
import {
  applySignalGain,
  fmtFullDateTime,
  fmtMs,
  fmtSci,
  MODEL_SPECS,
  parseSignalCsv,
  type ReconstructResponse,
} from '~/utils/cgnr';
import { fetchRawSignal } from '~/composables/useSimulation';
import { flushBrowserSpans, formatTraceparent, newSpanId, newTraceId, recordBrowserSpan } from '~/utils/otelBrowser';

interface SignalInfo {
  file: string;
  modelo: 1 | 2;
  rows: number;
  S: number;
  N: number;
  side: number;
  available: boolean;
}

const monitor = useServerMonitor();

const signals = ref<SignalInfo[]>([]);
const sourceMode = ref<'server' | 'upload'>('server');
const selectedFile = ref('G-1.csv');
const uploadedFileName = ref<string | null>(null);
const uploadedData = ref<Float64Array | null>(null);
const modelo = ref<1 | 2>(1);
const applyGainFlag = ref(false);
const clienteName = ref('cliente-manual');
const sinalName = ref('teste-01');
const algoritmo = ref('CGNR');

const colorMap = ref<ColorMap>('grayscale');
const invert = ref(false);
const pixelated = ref(true);

const loading = ref(false);
const errorMsg = ref<string | null>(null);

interface SingleResult {
  label: string;
  ganho: boolean;
  arquivo: string;
  latenciaMs: number;
  img: ReconstructResponse;
}

const results = ref<SingleResult[]>([]);

onMounted(async () => {
  try {
    const res = await $fetch<{ signals: SignalInfo[] }>('/api/signals');
    signals.value = res.signals ?? [];
    const first = signals.value.find((s) => s.available);
    if (first) {
      selectedFile.value = first.file;
      modelo.value = first.modelo;
    }
  } catch {
    signals.value = [];
  }
});

watch(selectedFile, (file) => {
  const found = signals.value.find((s) => s.file === file);
  if (found) modelo.value = found.modelo;
});

const isNode = computed(() => {
  if (monitor.status.value?.servidor === 'node') return true;
  if (monitor.status.value?.servidor === 'go') return false;
  return monitor.serverUrl.value.includes('8082');
});

async function onUploadCsv(evt: Event) {
  errorMsg.value = null;
  const file = (evt.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = parseSignalCsv(text);
    if (parsed.length === MODEL_SPECS[1].rows) {
      modelo.value = 1;
    } else if (parsed.length === MODEL_SPECS[2].rows) {
      modelo.value = 2;
    } else {
      throw new Error(
        `Tamanho inesperado (${parsed.length} valores). Esperado 50816 (Modelo 1) ou 27904 (Modelo 2).`,
      );
    }
    uploadedData.value = parsed;
    uploadedFileName.value = file.name;
    sourceMode.value = 'upload';
  } catch (err: any) {
    errorMsg.value = err?.message ?? String(err);
  }
}

async function getRawArray(): Promise<{ data: Float64Array; arquivo: string }> {
  if (sourceMode.value === 'upload') {
    if (!uploadedData.value) throw new Error('Selecione um arquivo CSV local primeiro.');
    return { data: uploadedData.value, arquivo: uploadedFileName.value ?? 'upload.csv' };
  }
  const data = await fetchRawSignal(selectedFile.value);
  return { data, arquivo: selectedFile.value };
}

async function sendOnce(useGain: boolean, suffix = '', algOverride?: string): Promise<SingleResult> {
  const { data, arquivo } = await getRawArray();
  const spec = MODEL_SPECS[modelo.value];
  const finalArr = useGain ? applySignalGain(data, spec.S, spec.N) : data;
  const body = finalArr.buffer.slice(finalArr.byteOffset, finalArr.byteOffset + finalArr.byteLength) as ArrayBuffer;
  const alg = algOverride ?? algoritmo.value;

  const query = new URLSearchParams({
    cliente: clienteName.value || 'cliente-manual',
    sinal: `${sinalName.value || 'sinal'}${suffix}`,
    modelo: String(modelo.value),
    algoritmo: alg,
  });

  const traceId = newTraceId();
  const spanId = newSpanId();
  const startEpoch = Date.now();
  const t0 = performance.now();
  const res = await fetch(`${monitor.cleanUrl()}/reconstruir?${query.toString()}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      traceparent: formatTraceparent(traceId, spanId),
    },
    body,
  });
  const payload = await res.json();
  recordBrowserSpan({
    traceId,
    spanId,
    name: 'cgnr.client.individual',
    kind: 3,
    startTimeMs: startEpoch,
    endTimeMs: Date.now(),
    statusCode: res.ok ? 1 : 2,
    attributes: {
      'http.request.method': 'POST',
      'http.response.status_code': res.status,
      'cgnr.algoritmo': alg,
      'cgnr.modelo': modelo.value,
      'cgnr.ganho': useGain,
      'cgnr.arquivo': arquivo,
    },
  });
  void flushBrowserSpans();
  if (!res.ok) {
    throw new Error(payload?.erro ?? `HTTP ${res.status}`);
  }
  return {
    label: `${alg} · ${useGain ? 'Com ganho (γ_l aplicado no cliente)' : 'Sem ganho (sinal original)'}`,
    ganho: useGain,
    arquivo,
    latenciaMs: performance.now() - t0,
    img: payload as ReconstructResponse,
  };
}

async function runSingle() {
  errorMsg.value = null;
  loading.value = true;
  try {
    const r = await sendOnce(applyGainFlag.value);
    results.value = [r];
  } catch (err: any) {
    errorMsg.value = err?.message ?? String(err);
  } finally {
    loading.value = false;
    monitor.refreshStatus();
  }
}

async function runCompareGain() {
  errorMsg.value = null;
  loading.value = true;
  try {
    const sem = await sendOnce(false, '-sem-ganho');
    const com = await sendOnce(true, '-com-ganho');
    results.value = [sem, com];
  } catch (err: any) {
    errorMsg.value = err?.message ?? String(err);
  } finally {
    loading.value = false;
    monitor.refreshStatus();
  }
}

async function runCompareAlgorithms() {
  errorMsg.value = null;
  loading.value = true;
  try {
    const nr = await sendOnce(applyGainFlag.value, '-cgnr', 'CGNR');
    const ne = await sendOnce(applyGainFlag.value, '-cgne', 'CGNE');
    results.value = [nr, ne];
  } catch (err: any) {
    errorMsg.value = err?.message ?? String(err);
  } finally {
    loading.value = false;
    monitor.refreshStatus();
  }
}

function downloadPng(item: SingleResult) {
  const scale = item.img.lado <= 30 ? 8 : 5;
  const url = renderImageToDataUrl(item.img.f, item.img.lado, {
    colorMap: colorMap.value,
    invert: invert.value,
    scale,
  });
  downloadDataUrl(
    url,
    `${item.arquivo.replace(/\.csv$/i, '')}-${item.ganho ? 'ganho' : 'sem-ganho'}-${item.img.algoritmo}.png`,
  );
}
</script>

<template>
  <div>
    <ServerStatusBar :poll-ms="1800" />

    <div class="workbench-grid">
      <!-- Painel de Configuração do Sinal -->
      <section class="panel" :class="isNode ? 'glass-node' : 'glass-go'">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Bancada de Sinal Individual</h2>
            <p class="panel-subtitle">
              Envio único em binário <code>float64</code> com controle direto do ganho <code>γ_l</code> e algoritmo.
            </p>
          </div>
        </div>

        <div class="workbench-form">
          <div class="field">
            <label for="s-source">Origem do sinal</label>
            <select id="s-source" v-model="sourceMode" class="select">
              <option value="server">Pasta data/ (via Nitro API)</option>
              <option value="upload">Upload CSV local no navegador</option>
            </select>
          </div>

          <div v-if="sourceMode === 'server'" class="field">
            <label for="s-file">Arquivo de sinal</label>
            <select id="s-file" v-model="selectedFile" class="select">
              <option
                v-for="s in signals"
                :key="s.file"
                :value="s.file"
                :disabled="!s.available"
              >
                {{ s.file }} — M{{ s.modelo }} ({{ s.side }}×{{ s.side }}){{ s.available ? '' : ' [ausente]' }}
              </option>
            </select>
          </div>

          <div v-else class="field">
            <label for="s-upload">Arquivo CSV</label>
            <input id="s-upload" type="file" accept=".csv,.txt" class="input" style="padding-top: 6px" @change="onUploadCsv" />
          </div>

          <div class="grid-2">
            <div class="field">
              <label for="s-modelo">Modelo</label>
              <select id="s-modelo" v-model.number="modelo" class="select" :disabled="sourceMode === 'server'">
                <option :value="1">M1 (60×60)</option>
                <option :value="2">M2 (30×30)</option>
              </select>
            </div>
            <div class="field">
              <label for="s-alg">Algoritmo</label>
              <select id="s-alg" v-model="algoritmo" class="select">
                <option value="CGNR">CGNR</option>
                <option value="CGNE">CGNE</option>
              </select>
            </div>
          </div>

          <div class="grid-2">
            <div class="field">
              <label for="s-cliente">ID do cliente</label>
              <input id="s-cliente" v-model="clienteName" type="text" class="input mono" />
            </div>
            <div class="field">
              <label for="s-sinal">ID do sinal</label>
              <input id="s-sinal" v-model="sinalName" type="text" class="input mono" />
            </div>
          </div>

          <label class="checkbox-row" style="margin-top: 4px">
            <input v-model="applyGainFlag" type="checkbox" />
            Aplicar ganho γ_l = 100 + (1/20)·l·√l no cliente
          </label>

          <div class="action-stack">
            <button
              type="button"
              class="btn"
              :class="isNode ? 'btn-node' : 'btn-primary'"
              :disabled="loading || !monitor.online.value"
              @click="runSingle"
            >
              {{ loading ? 'Reconstruindo...' : 'Reconstruir Sinal' }}
            </button>
            <button
              type="button"
              class="btn"
              :disabled="loading || !monitor.online.value"
              @click="runCompareGain"
            >
              Comparar Sem Ganho × Com Ganho
            </button>
            <button
              type="button"
              class="btn"
              :disabled="loading || !monitor.online.value"
              @click="runCompareAlgorithms"
            >
              Comparar CGNR × CGNE
            </button>
          </div>
        </div>

        <div v-if="errorMsg" class="alert alert-danger" style="margin-top: 12px; margin-bottom: 0">
          {{ errorMsg }}
        </div>
      </section>

      <!-- Visualizador Clínico -->
      <section class="panel">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Inspeção da Imagem Reconstruída</h2>
            <p class="panel-subtitle">Visualizador em tons calibrados direto do vetor retornado pelo servidor.</p>
          </div>

          <div class="btn-row">
            <select v-model="colorMap" class="select" style="width: auto; height: 32px" aria-label="Paleta de cores">
              <option value="grayscale">Tons de cinza</option>
              <option value="ultrasound">Ultrassom (Ciano)</option>
              <option value="inferno">Inferno</option>
            </select>
            <label class="checkbox-row">
              <input v-model="invert" type="checkbox" />
              Inverter
            </label>
            <label class="checkbox-row">
              <input v-model="pixelated" type="checkbox" />
              Pixelado
            </label>
          </div>
        </div>

        <div v-if="results.length" :class="results.length > 1 ? 'grid-2' : ''">
          <div v-for="(item, idx) in results" :key="idx" class="single-card">
            <div class="single-head">
              <div>
                <strong style="color: var(--text)">{{ item.label }}</strong>
                <div class="mono" style="font-size: 11.5px; color: var(--text-muted)">
                  {{ item.arquivo }} · {{ item.img.algoritmo }} · {{ item.img.lado }}×{{ item.img.lado }}
                </div>
              </div>
              <button type="button" class="btn btn-sm" @click="downloadPng(item)">PNG</button>
            </div>

            <div class="single-viewport">
              <ImageCanvas
                :f="item.img.f"
                :side="item.img.lado"
                :size="290"
                :color-map="colorMap"
                :invert="invert"
                :pixelated="pixelated"
              />
            </div>

            <dl class="meta-list" style="margin-top: 12px">
              <div class="meta-row"><dt>Cliente / Sinal</dt><dd>{{ item.img.cliente }} · {{ item.img.sinal }}</dd></div>
              <div class="meta-row"><dt>Início</dt><dd>{{ fmtFullDateTime(item.img.inicio) }}</dd></div>
              <div class="meta-row"><dt>Término</dt><dd>{{ fmtFullDateTime(item.img.fim) }}</dd></div>
              <div class="meta-row"><dt>Iterações / ε</dt><dd>{{ item.img.iteracoes }} · {{ fmtSci(item.img.epsilon) }}</dd></div>
              <div class="meta-row"><dt>Duração</dt><dd>{{ fmtMs(item.img.duracao_ms) }}</dd></div>
              <div class="meta-row"><dt>Espera / Latência</dt><dd>{{ fmtMs(item.img.espera_ms) }} / {{ fmtMs(item.latenciaMs) }}</dd></div>
            </dl>
          </div>
        </div>

        <div v-else class="empty-viewport">
          <p class="mono" style="margin: 0 0 6px; color: var(--text)">Nenhuma reconstrução exibida</p>
          <p style="margin: 0; font-size: 12.5px; color: var(--text-muted)">
            Selecione um sinal à esquerda e clique em <strong>Reconstruir Sinal</strong> ou use uma das comparações rápidas lado a lado.
          </p>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.workbench-grid {
  display: grid;
  grid-template-columns: minmax(310px, 390px) minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

.workbench-form {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.action-stack {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 10px;
  border-top: 1px solid var(--glass-border);
}

.single-card {
  border: 1px solid var(--glass-border);
  border-radius: 9px;
  padding: 14px;
  background: rgba(9, 9, 11, 0.62);
}

.single-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.single-viewport {
  background: var(--viewport-bg);
  border: 1px solid var(--glass-border);
  border-radius: 7px;
  padding: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.empty-viewport {
  background: var(--viewport-bg);
  border: 1px dashed var(--glass-border-strong);
  border-radius: 8px;
  padding: 56px 20px;
  text-align: center;
}

@media (max-width: 980px) {
  .workbench-grid {
    grid-template-columns: 1fr;
  }
}
</style>
