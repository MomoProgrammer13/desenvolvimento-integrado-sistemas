<script setup lang="ts">
import { downloadDataUrl, downloadTextFile, renderImageToDataUrl, type ColorMap } from '~/utils/canvas';
import {
  fmtFullDateTime,
  fmtMs,
  fmtNum,
  fmtSci,
  fmtTimestamp,
  type DispatchRecord,
  type LoadPlan,
} from '~/utils/cgnr';
import { buildClientReportHtml, buildDispatchesCsv } from '~/utils/exportReport';

const sim = useSimulation();
const monitor = useServerMonitor();
const comparison = useComparisonStore();

interface SavedPlanEntry {
  name: string;
  file: string;
  plan: LoadPlan;
}

const savedPlans = ref<SavedPlanEntry[]>([]);
const selectedPreset = ref<string>('custom');
let suppressAutoRegen = false;

const clients = ref(3);
const signalsPerClient = ref(15);
const intervalMs = ref(2000);
const seed = ref(1);
const useModel1 = ref(true);
const useModel2 = ref(true);
const gainMode = ref<'random' | 'always' | 'never'>('random');

watch([clients, signalsPerClient, intervalMs, seed, useModel1, useModel2, gainMode], () => {
  if (suppressAutoRegen || sim.running.value) return;
  applyGenerator();
});

const filterClient = ref<string>('all');
const filterModel = ref<string>('all');
const filterGain = ref<string>('all');
const sortBy = ref<'done' | 'sent' | 'client' | 'duration' | 'wait'>('done');
const viewMode = ref<'gallery' | 'table'>('gallery');
const colorMap = ref<ColorMap>('grayscale');
const invertColors = ref(false);
const inspectedRecord = ref<DispatchRecord | null>(null);
const showPlanPreview = ref(false);
const importError = ref<string | null>(null);

onMounted(async () => {
  comparison.loadFromStorage();
  try {
    const res = await $fetch<{ plans: SavedPlanEntry[] }>('/api/plans');
    savedPlans.value = res.plans ?? [];
  } catch {
    savedPlans.value = [];
  }
});

function applyGenerator() {
  const models: (1 | 2)[] = [];
  if (useModel1.value) models.push(1);
  if (useModel2.value) models.push(2);
  if (!models.length) {
    useModel1.value = true;
    models.push(1);
  }
  selectedPreset.value = 'custom';
  sim.rebuildPlan(
    {
      clients: Math.max(1, Number(clients.value) || 3),
      signalsPerClient: Math.max(1, Number(signalsPerClient.value) || 15),
      intervalMs: Math.max(50, Number(intervalMs.value) || 2000),
      seed: Number(seed.value) || 1,
      models,
      gainMode: gainMode.value,
    },
    `Gerado (${clients.value}×${signalsPerClient.value}, ${intervalMs.value}ms, seed ${seed.value})`,
  );
}

function loadSavedPlan(name: string) {
  selectedPreset.value = name;
  const found = savedPlans.value.find((p) => p.name === name);
  if (!found) return;
  suppressAutoRegen = true;
  sim.setPlan(found.plan, `Plano: ${found.file}`);
  clients.value = found.plan.clientes;
  signalsPerClient.value = found.plan.sinais_por_cliente;
  intervalMs.value = found.plan.intervalo_medio_ms;
  seed.value = found.plan.semente;
  nextTick(() => {
    suppressAutoRegen = false;
  });
}

function exportPlanJson() {
  downloadTextFile(
    JSON.stringify(sim.plan.value, null, 2),
    `plano-cgnr-seed-${sim.plan.value.semente}.json`,
    'application/json',
  );
}

async function onImportPlan(evt: Event) {
  importError.value = null;
  const file = (evt.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text) as LoadPlan;
    if (!Array.isArray(parsed.envios) || !parsed.envios.length) {
      throw new Error('JSON não contém a lista "envios".');
    }
    suppressAutoRegen = true;
    selectedPreset.value = 'imported';
    sim.setPlan(parsed, `Importado: ${file.name}`);
    clients.value = parsed.clientes ?? 3;
    signalsPerClient.value = parsed.sinais_por_cliente ?? Math.ceil(parsed.envios.length / 3);
    intervalMs.value = parsed.intervalo_medio_ms ?? 2000;
    seed.value = parsed.semente ?? 1;
    nextTick(() => {
      suppressAutoRegen = false;
    });
  } catch (err: any) {
    importError.value = `Falha ao importar plano: ${err?.message ?? err}`;
  } finally {
    (evt.target as HTMLInputElement).value = '';
  }
}

const isNode = computed(() => {
  if (monitor.status.value?.servidor === 'node') return true;
  if (monitor.status.value?.servidor === 'go') return false;
  return monitor.serverUrl.value.includes('8082');
});

const planDurationS = computed(() => {
  const envios = sim.plan.value.envios;
  if (!envios.length) return 0;
  return Math.max(...envios.map((e) => e.atraso_ms)) / 1000;
});

const planModelCounts = computed(() => {
  let m1 = 0;
  let m2 = 0;
  let withGain = 0;
  for (const e of sim.plan.value.envios) {
    if (e.modelo === 1) m1++;
    else m2++;
    if (e.ganho) withGain++;
  }
  return { m1, m2, withGain };
});

const stats = computed(() => {
  const all = sim.records.value;
  let done = 0;
  let sending = 0;
  let retrying = 0;
  let error = 0;
  let cancelled = 0;
  let total503 = 0;
  for (const r of all) {
    if (r.state === 'done') done++;
    else if (r.state === 'sending') sending++;
    else if (r.state === 'retrying') retrying++;
    else if (r.state === 'error') error++;
    else if (r.state === 'cancelled') cancelled++;
    total503 += r.respostas503;
  }
  const finished = done + error + cancelled;
  const pct = all.length ? Math.round((finished / all.length) * 100) : 0;
  return { total: all.length, done, sending, retrying, error, cancelled, total503, finished, pct };
});

const clientNames = computed(() => {
  const names = [...new Set(sim.records.value.map((r) => r.cliente))];
  return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
});

const clientSummaries = computed(() =>
  clientNames.value.map((name) => {
    const list = sim.records.value.filter((r) => r.cliente === name);
    const done = list.filter((r) => r.state === 'done');
    const retries = list.reduce((s, r) => s + r.respostas503, 0);
    const avgLat = done.length
      ? done.reduce((s, r) => s + (r.latencia_ms ?? 0), 0) / done.length
      : null;
    return {
      name,
      total: list.length,
      doneCount: done.length,
      errorCount: list.filter((r) => r.state === 'error').length,
      retries,
      avgLat,
      items: list,
    };
  }),
);

const filteredRecords = computed(() => {
  let list = sim.records.value.filter((r) => r.state === 'done' && r.f);
  if (filterClient.value !== 'all') list = list.filter((r) => r.cliente === filterClient.value);
  if (filterModel.value !== 'all') list = list.filter((r) => String(r.modelo) === filterModel.value);
  if (filterGain.value === 'yes') list = list.filter((r) => r.ganho);
  if (filterGain.value === 'no') list = list.filter((r) => !r.ganho);

  return [...list].sort((a, b) => {
    if (sortBy.value === 'sent') return a.atraso_ms - b.atraso_ms;
    if (sortBy.value === 'client') {
      return a.cliente.localeCompare(b.cliente, undefined, { numeric: true }) || a.sinal.localeCompare(b.sinal);
    }
    if (sortBy.value === 'duration') return (b.duracao_ms ?? 0) - (a.duracao_ms ?? 0);
    if (sortBy.value === 'wait') return (b.espera_ms ?? 0) - (a.espera_ms ?? 0);
    return (a.concluido_s ?? 0) - (b.concluido_s ?? 0);
  });
});

function downloadSinglePng(rec: DispatchRecord) {
  if (!rec.f) return;
  const scale = rec.lado <= 30 ? 8 : 5;
  const url = renderImageToDataUrl(rec.f, rec.lado, {
    colorMap: colorMap.value,
    invert: invertColors.value,
    scale,
  });
  downloadDataUrl(url, `${rec.cliente}-${rec.sinal}-${rec.algoritmo}.png`);
}

function exportHtmlReport() {
  const html = buildClientReportHtml({
    records: sim.records.value,
    summary: sim.lastSummary.value,
    serverReport: sim.lastServerReport.value,
    colorMap: colorMap.value,
    invert: invertColors.value,
  });
  const srv = sim.lastSummary.value?.servidor ?? 'cgnr';
  downloadTextFile(html, `relatorio-cliente-${srv}-${Date.now()}.html`, 'text/html;charset=utf-8');
}

function exportCsvReport() {
  const csv = buildDispatchesCsv(sim.records.value);
  const srv = sim.lastSummary.value?.servidor ?? 'cgnr';
  downloadTextFile(csv, `requisicoes-${srv}-${Date.now()}.csv`, 'text/csv;charset=utf-8');
}

function exportServerJson() {
  if (!sim.lastServerReport.value) return;
  const srv = sim.lastServerReport.value.servidor;
  downloadTextFile(
    JSON.stringify(sim.lastServerReport.value, null, 2),
    `relatorio-servidor-${srv}-${Date.now()}.json`,
    'application/json',
  );
}

function printPdf() {
  window.print();
}

const cellColor = (state: DispatchRecord['state']) => {
  if (state === 'done') return '#10B981';
  if (state === 'sending') return '#22D3EE';
  if (state === 'retrying') return '#F59E0B';
  if (state === 'error') return '#F43F5E';
  if (state === 'cancelled') return '#52525B';
  return 'rgba(255,255,255,0.12)';
};
</script>

<template>
  <div>
    <!-- Cabeçalho exclusivo para impressão / PDF -->
    <div class="print-only" style="margin-bottom: 16px; border-bottom: 2px solid #0f172a; padding-bottom: 10px">
      <h1 style="margin: 0; font-size: 20px">Relatório do Cliente — Reconstrução de Imagens CGNR/CGNE</h1>
      <p style="margin: 4px 0 0; font-size: 12px; color: #475569">
        Disciplina ICSM31 (UTFPR) · Plano: {{ sim.planName.value }} ·
        Servidor: {{ sim.lastSummary.value?.servidor?.toUpperCase() ?? monitor.serverUrl.value }} ·
        Gerado em {{ fmtFullDateTime(new Date().toISOString()) }}
      </p>
    </div>

    <ServerStatusBar :poll-ms="sim.running.value ? 350 : 1200" />

    <!-- Painel de Observabilidade Grafana-style em Tempo Real -->
    <LiveObservabilityDeck :report="sim.lastServerReport.value" />

    <!-- Deck Assimétrico: Controlador de Carga (esquerda) + Matriz de Execução (direita) -->
    <div class="command-deck">
      <!-- Controlador de Plano e Disparo -->
      <section class="panel no-print">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Gerador de Carga &amp; Plano</h2>
            <p class="panel-subtitle">
              Mesma sequência determinística (PRNG mulberry32 + Poisson) entre Go e Node.js.
            </p>
          </div>
          <div class="btn-row">
            <button
              v-for="p in savedPlans"
              :key="p.name"
              type="button"
              class="btn btn-sm"
              :class="{ 'btn-ghost-active is-context': selectedPreset === p.name }"
              :disabled="sim.running.value"
              @click="loadSavedPlan(p.name)"
            >
              {{ p.name }} ({{ p.plan.envios.length }})
            </button>
          </div>
        </div>

        <div class="form-grid" style="margin-bottom: 12px">
          <div class="field">
            <label for="f-clients">Clientes (≥ 3)</label>
            <input id="f-clients" v-model.number="clients" type="number" min="1" max="20" class="input mono" :disabled="sim.running.value" />
          </div>
          <div class="field">
            <label for="f-signals">Sinais / Cliente (≥ 15)</label>
            <input id="f-signals" v-model.number="signalsPerClient" type="number" min="1" max="100" class="input mono" :disabled="sim.running.value" />
          </div>
          <div class="field">
            <label for="f-interval">Intervalo médio (ms)</label>
            <input id="f-interval" v-model.number="intervalMs" type="number" min="50" step="100" class="input mono" :disabled="sim.running.value" />
          </div>
          <div class="field">
            <label for="f-seed">Semente</label>
            <input id="f-seed" v-model.number="seed" type="number" class="input mono" :disabled="sim.running.value" />
          </div>
          <div class="field">
            <label for="f-gain">Ganho (cliente)</label>
            <select id="f-gain" v-model="gainMode" class="select" :disabled="sim.running.value">
              <option value="random">Aleatório (50%)</option>
              <option value="always">Sempre aplicar</option>
              <option value="never">Sem ganho</option>
            </select>
          </div>
          <div class="field">
            <label for="f-alg">Algoritmo</label>
            <select id="f-alg" v-model="sim.algorithm.value" class="select" :disabled="sim.running.value">
              <option value="CGNR">CGNR (Normal Residual)</option>
              <option value="CGNE">CGNE (Normal Error)</option>
            </select>
          </div>
        </div>

        <div class="options-stack">
          <div class="checkbox-group">
            <label class="checkbox-row">
              <input v-model="useModel1" type="checkbox" :disabled="sim.running.value" />
              Modelo 1 (60×60)
            </label>
            <label class="checkbox-row">
              <input v-model="useModel2" type="checkbox" :disabled="sim.running.value" />
              Modelo 2 (30×30)
            </label>
            <label class="checkbox-row">
              <input v-model="sim.retryEnabled.value" type="checkbox" :disabled="sim.running.value" />
              Retry 503 (Retry-After ±20%)
            </label>
            <label class="checkbox-row">
              <input v-model="sim.resetBeforeRun.value" type="checkbox" :disabled="sim.running.value" />
              POST /reset ao iniciar
            </label>
            <label class="checkbox-row">
              <input v-model="sim.autoSaveComparison.value" type="checkbox" :disabled="sim.running.value" />
              Salvar no Comparativo
            </label>
          </div>

          <div class="btn-row">
            <button type="button" class="btn btn-sm" @click="showPlanPreview = !showPlanPreview">
              {{ showPlanPreview ? 'Ocultar sequência' : 'Ver sequência' }}
            </button>
            <button type="button" class="btn btn-sm" @click="exportPlanJson">Exportar JSON</button>
            <label class="btn btn-sm" style="cursor: pointer">
              Importar JSON
              <input type="file" accept=".json" style="display: none" :disabled="sim.running.value" @change="onImportPlan" />
            </label>
          </div>
        </div>

        <div v-if="importError" class="alert alert-danger" style="margin-top: 10px">{{ importError }}</div>

        <div v-if="clients < 3 || signalsPerClient < 15" class="alert alert-warn" style="margin-top: 10px">
          Enunciado exige pelo menos <strong>3 clientes</strong> × <strong>15 sinais</strong> (≥ 45 envios).
        </div>

        <div class="plan-footer">
          <div class="plan-meta-pills">
            <span class="badge" :class="isNode ? 'badge-node' : 'badge-go'">{{ sim.algorithm.value }}</span>
            <span class="badge badge-neutral">{{ sim.plan.value.envios.length }} envios</span>
            <span class="badge badge-neutral">M1 {{ planModelCounts.m1 }} · M2 {{ planModelCounts.m2 }}</span>
            <span class="badge badge-neutral">Ganho {{ planModelCounts.withGain }}/{{ sim.plan.value.envios.length }}</span>
            <span class="badge badge-neutral">{{ fmtNum(planDurationS, 1) }}s janela</span>
          </div>

          <div class="btn-row">
            <template v-if="!sim.running.value">
              <button
                type="button"
                class="btn"
                :disabled="!monitor.online.value || !sim.plan.value.envios.length"
                :title="`Envia somente o sinal #${sim.nextStepIndex.value + 1} (${sim.plan.value.envios[sim.nextStepIndex.value]?.sinal ?? ''}) para demonstração passo a passo`"
                @click="sim.runSingleStep()"
              >
                {{
                  sim.hasPendingSteps.value
                    ? `Executar próximo (${sim.nextStepIndex.value + 1}/${sim.plan.value.envios.length})`
                    : `Executar 1 sinal (1/${sim.plan.value.envios.length})`
                }}
              </button>
              <button
                type="button"
                class="btn"
                :class="isNode ? 'btn-node' : 'btn-primary'"
                :disabled="!monitor.online.value"
                @click="sim.startSimulation()"
              >
                Iniciar Simulação ({{ sim.plan.value.envios.length }} sinais)
              </button>
            </template>
            <button v-else type="button" class="btn btn-danger" @click="sim.stopSimulation()">
              Interromper
            </button>
          </div>
        </div>

        <div v-if="showPlanPreview" class="table-wrap" style="margin-top: 12px; max-height: 220px; overflow-y: auto">
          <table class="data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Atraso</th>
                <th>Cliente</th>
                <th>Sinal</th>
                <th>Arquivo</th>
                <th>Modelo</th>
                <th>Ganho</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(e, idx) in sim.plan.value.envios" :key="`${idx}-${e.sinal}`">
                <td>{{ idx + 1 }}</td>
                <td>{{ fmtMs(e.atraso_ms) }}</td>
                <td>{{ e.cliente }}</td>
                <td class="mono">{{ e.sinal }}</td>
                <td class="mono">{{ e.arquivo }}</td>
                <td>M{{ e.modelo }}</td>
                <td>{{ e.ganho ? 'Sim' : 'Não' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Matriz de Execução em Tempo Real -->
      <section class="panel" :class="isNode ? 'glass-node' : 'glass-go'">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">
              Execução Simultânea dos Clientes
              <span v-if="sim.preparing.value" class="badge badge-warn">Preparando sinais</span>
              <span v-else-if="sim.running.value" class="badge" :class="isNode ? 'badge-node' : 'badge-go'">
                ATIVO · {{ fmtNum(sim.elapsedS.value, 1) }}s
              </span>
              <span v-else-if="sim.records.value.length" class="badge badge-ok">
                CONCLUÍDO · {{ fmtNum(sim.elapsedS.value, 2) }}s
              </span>
              <span v-else class="badge badge-neutral">AGUARDANDO DISPARO</span>
            </h2>
            <p class="panel-subtitle">{{ sim.planName.value }}</p>
          </div>

          <div v-if="sim.records.value.length" class="btn-row no-print">
            <button type="button" class="btn btn-sm" :disabled="stats.done === 0" @click="exportHtmlReport">
              Exportar HTML
            </button>
            <button type="button" class="btn btn-sm btn-primary" :disabled="stats.done === 0" @click="printPdf">
              Salvar PDF
            </button>
            <button type="button" class="btn btn-sm" @click="exportCsvReport">CSV</button>
            <button v-if="sim.lastServerReport.value" type="button" class="btn btn-sm" @click="exportServerJson">
              JSON
            </button>
          </div>
        </div>

        <div v-if="sim.runError.value" class="alert alert-danger no-print">{{ sim.runError.value }}</div>

        <template v-if="sim.records.value.length > 0">
          <div class="progress-track" style="margin-bottom: 12px">
            <div
              class="progress-fill"
              :class="{ 'is-node': isNode }"
              :style="{ width: `${stats.pct}%` }"
            />
          </div>

          <div class="kpi-grid" style="margin-bottom: 12px">
            <div class="kpi-card">
              <div class="kpi-label">Entregues</div>
              <div class="kpi-value">{{ stats.done }} / {{ stats.total }}</div>
              <div class="kpi-sub">{{ stats.pct }}% concluído</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Em voo / 503</div>
              <div class="kpi-value">{{ stats.sending }} / {{ stats.total503 }}</div>
              <div class="kpi-sub">Retry ativo: {{ stats.retrying }}</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Vazão</div>
              <div class="kpi-value">{{ sim.lastSummary.value ? fmtNum(sim.lastSummary.value.imagens_por_s, 2) : '—' }}</div>
              <div class="kpi-sub">imagens/s</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Latência p95</div>
              <div class="kpi-value">{{ sim.lastSummary.value ? fmtMs(sim.lastSummary.value.latencia_p95_ms) : '—' }}</div>
              <div class="kpi-sub">Média: {{ sim.lastSummary.value ? fmtMs(sim.lastSummary.value.latencia_media_ms) : '—' }}</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Reconstrução</div>
              <div class="kpi-value">{{ sim.lastServerReport.value ? fmtMs(sim.lastServerReport.value.tempo_medio_reconstrucao_ms) : '—' }}</div>
              <div class="kpi-sub">Espera: {{ sim.lastServerReport.value ? fmtMs(sim.lastServerReport.value.tempo_medio_espera_ms) : '—' }}</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">Fila média / moda</div>
              <div class="kpi-value">
                {{ sim.lastServerReport.value ? `${fmtNum(sim.lastServerReport.value.fila_media, 1)} / ${sim.lastServerReport.value.fila_moda}` : '—' }}
              </div>
              <div class="kpi-sub">
                Pico RAM: {{ sim.lastServerReport.value ? `${fmtNum(sim.lastServerReport.value.memoria_pico_mb, 0)} MB` : '—' }}
              </div>
            </div>
          </div>

          <!-- Lanes dos clientes simultâneos -->
          <div class="client-lanes">
            <div v-for="c in clientSummaries" :key="c.name" class="client-lane">
              <div class="client-lane-head">
                <strong class="mono">{{ c.name }}</strong>
                <span class="mono" style="color: var(--text-muted)">
                  {{ c.doneCount }}/{{ c.total }} · lat {{ fmtMs(c.avgLat) }} · 503: {{ c.retries }}
                </span>
              </div>
              <div class="client-cells">
                <span
                  v-for="item in c.items"
                  :key="item.id"
                  class="sig-cell"
                  :style="{ background: cellColor(item.state) }"
                  :title="`${item.sinal} (${item.arquivo}) · ${item.state}${item.respostas503 ? ` · ${item.respostas503}× 503` : ''}`"
                />
              </div>
            </div>
          </div>

          <div class="legend-strip mono">
            <span><i style="background: rgba(255,255,255,0.12)" /> Pendente</span>
            <span><i style="background: #22D3EE" /> Enviando</span>
            <span><i style="background: #F59E0B" /> Retry 503</span>
            <span><i style="background: #10B981" /> Reconstruída</span>
            <span><i style="background: #F43F5E" /> Erro</span>
          </div>
        </template>

        <div v-else class="idle-state">
          <p class="mono" style="margin: 0 0 6px; color: var(--text)">
            Pronto para disparar {{ sim.plan.value.envios.length }} requisições em {{ sim.plan.value.clientes }} clientes simultâneos.
          </p>
          <p style="margin: 0; font-size: 12.5px; color: var(--text-muted)">
            Clique em <strong>Iniciar Simulação</strong> ao lado para observar as curvas de CPU, memória RSS e fila de admissão no painel acima e preencher a galeria de imagens reconstruídas abaixo.
          </p>
        </div>
      </section>
    </div>

    <!-- Galeria / Relatório de Imagens Reconstruídas -->
    <section v-if="stats.done > 0" class="panel">
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Relatório do Cliente — Imagens Reconstruídas ({{ filteredRecords.length }})</h2>
          <p class="panel-subtitle">
            Renderização direta do vetor <code>f</code> em ordem de coluna. Clique em uma imagem para inspeção ampliada ou download PNG.
          </p>
        </div>

        <div class="btn-row no-print">
          <select v-model="filterClient" class="select" style="width: auto; height: 32px" aria-label="Filtrar cliente">
            <option value="all">Todos os clientes</option>
            <option v-for="name in clientNames" :key="name" :value="name">{{ name }}</option>
          </select>
          <select v-model="filterModel" class="select" style="width: auto; height: 32px" aria-label="Filtrar modelo">
            <option value="all">Todos modelos</option>
            <option value="1">Modelo 1 (60×60)</option>
            <option value="2">Modelo 2 (30×30)</option>
          </select>
          <select v-model="filterGain" class="select" style="width: auto; height: 32px" aria-label="Filtrar ganho">
            <option value="all">Ganho: todos</option>
            <option value="yes">Com ganho</option>
            <option value="no">Sem ganho</option>
          </select>
          <select v-model="sortBy" class="select" style="width: auto; height: 32px" aria-label="Ordenar imagens">
            <option value="done">Ordem: conclusão</option>
            <option value="sent">Ordem: envio</option>
            <option value="client">Ordem: cliente</option>
            <option value="duration">Maior reconstrução</option>
            <option value="wait">Maior espera</option>
          </select>
          <select v-model="colorMap" class="select" style="width: auto; height: 32px" aria-label="Paleta de cores">
            <option value="grayscale">Tons de cinza</option>
            <option value="ultrasound">Ultrassom (Ciano)</option>
            <option value="inferno">Inferno</option>
          </select>
          <label class="checkbox-row">
            <input v-model="invertColors" type="checkbox" />
            Inverter
          </label>
          <button
            type="button"
            class="btn btn-sm"
            :class="{ 'btn-ghost-active': viewMode === 'gallery' }"
            @click="viewMode = 'gallery'"
          >
            Galeria
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :class="{ 'btn-ghost-active': viewMode === 'table' }"
            @click="viewMode = 'table'"
          >
            Tabela
          </button>
        </div>
      </div>

      <div v-if="viewMode === 'gallery'" class="gallery-grid">
        <article v-for="rec in filteredRecords" :key="rec.id" class="img-card">
          <div class="img-viewport" @click="inspectedRecord = rec">
            <div class="img-viewport-badges">
              <span class="vp-tag">{{ rec.algoritmo }} · M{{ rec.modelo }}</span>
              <span class="vp-tag">{{ rec.lado }}×{{ rec.lado }}</span>
            </div>
            <ImageCanvas
              :f="rec.f!"
              :side="rec.lado"
              :size="184"
              :color-map="colorMap"
              :invert="invertColors"
            />
          </div>

          <div class="img-meta">
            <div class="img-meta-head">
              <strong>{{ rec.cliente }} · <span class="mono">{{ rec.sinal }}</span></strong>
              <span class="badge" :class="rec.ganho ? 'badge-go' : 'badge-neutral'">
                {{ rec.ganho ? 'Ganho' : 'Bruto' }}
              </span>
            </div>

            <dl class="meta-list">
              <div class="meta-row"><dt>Arquivo</dt><dd>{{ rec.arquivo }}</dd></div>
              <div class="meta-row"><dt>Algoritmo</dt><dd>{{ rec.algoritmo }}</dd></div>
              <div class="meta-row"><dt>Início</dt><dd>{{ fmtTimestamp(rec.inicio) }}</dd></div>
              <div class="meta-row"><dt>Término</dt><dd>{{ fmtTimestamp(rec.fim) }}</dd></div>
              <div class="meta-row"><dt>Iterações</dt><dd>{{ rec.iteracoes }} (ε={{ fmtSci(rec.epsilon) }})</dd></div>
              <div class="meta-row"><dt>Reconstrução</dt><dd>{{ fmtMs(rec.duracao_ms) }}</dd></div>
              <div class="meta-row"><dt>Espera / Tent.</dt><dd>{{ fmtMs(rec.espera_ms) }} · {{ rec.tentativas }}×</dd></div>
            </dl>

            <div class="btn-row no-print" style="margin-top: auto; padding-top: 6px; justify-content: space-between">
              <button type="button" class="btn btn-sm" @click="inspectedRecord = rec">Inspecionar</button>
              <button type="button" class="btn btn-sm" @click="downloadSinglePng(rec)">PNG</button>
            </div>
          </div>
        </article>
      </div>

      <div v-else class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Cliente</th>
              <th>Sinal</th>
              <th>Arquivo</th>
              <th>Modelo</th>
              <th>Ganho</th>
              <th>Algoritmo</th>
              <th>Início</th>
              <th>Fim</th>
              <th>Iter.</th>
              <th>Reconstrução</th>
              <th>Espera</th>
              <th>Tent. (503)</th>
              <th class="no-print">Imagem</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="rec in filteredRecords" :key="rec.id">
              <td><strong>{{ rec.cliente }}</strong></td>
              <td class="mono">{{ rec.sinal }}</td>
              <td class="mono">{{ rec.arquivo }}</td>
              <td>M{{ rec.modelo }} ({{ rec.lado }}×{{ rec.lado }})</td>
              <td>{{ rec.ganho ? 'Sim' : 'Não' }}</td>
              <td>{{ rec.algoritmo }}</td>
              <td class="mono">{{ fmtTimestamp(rec.inicio) }}</td>
              <td class="mono">{{ fmtTimestamp(rec.fim) }}</td>
              <td class="mono">{{ rec.iteracoes }}</td>
              <td class="mono">{{ fmtMs(rec.duracao_ms) }}</td>
              <td class="mono">{{ fmtMs(rec.espera_ms) }}</td>
              <td class="mono">{{ rec.tentativas }} ({{ rec.respostas503 }})</td>
              <td class="no-print">
                <button type="button" class="btn btn-sm" @click="inspectedRecord = rec">Ver</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <ImageModal
      :record="inspectedRecord"
      :color-map="colorMap"
      :invert="invertColors"
      @close="inspectedRecord = null"
      @update:color-map="colorMap = $event"
      @update:invert="invertColors = $event"
    />
  </div>
</template>

<style scoped>
.options-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--glass-border);
}

.checkbox-group {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.plan-footer {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--glass-border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.plan-meta-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.client-lanes {
  display: grid;
  gap: 8px;
}

.client-lane {
  background: rgba(9, 9, 11, 0.56);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: var(--radius-sm);
  padding: 8px 11px;
}

.client-lane-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  margin-bottom: 6px;
}

.client-cells {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.sig-cell {
  width: 14px;
  height: 10px;
  border-radius: 2px;
  display: inline-block;
  transition: background 0.15s;
}

.legend-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

.legend-strip span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.legend-strip i {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  display: inline-block;
}

.idle-state {
  background: rgba(9, 9, 11, 0.55);
  border: 1px dashed var(--glass-border-strong);
  border-radius: var(--radius-sm);
  padding: 24px 18px;
}
</style>
