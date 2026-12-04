<script setup lang="ts">
import { downloadTextFile } from '~/utils/canvas';
import { fmtFullDateTime, fmtMs, fmtNum, type BenchmarkScenario, type RunSummary, type ServerReport } from '~/utils/cgnr';
import { buildComparativeReportHtml, type ChartSeries } from '~/utils/exportReport';

const comparison = useComparisonStore();
const monitor = useServerMonitor();

const activeTab = ref<'benchmarks' | 'live'>('benchmarks');
const selectedScenarioKey = ref<string>('');
const selectedGoRunId = ref<string>('');
const selectedNodeRunId = ref<string>('');
const captureMsg = ref<string | null>(null);
const captureErr = ref<string | null>(null);

const scenarioLabels: Record<string, string> = {
  'A-moderado-sem-controle': 'Cenário A · Moderado, sem controle',
  'B-saturado-sem-controle': 'Cenário B · Saturado, sem controle',
  'C-saturado-com-controle': 'Cenário C · Saturado, controle s/ retry',
  'D-saturado-controle-retry': 'Cenário D · Saturado, controle + Retry-After',
};

onMounted(async () => {
  comparison.loadFromStorage();
  await comparison.loadDiskBenchmarks();
  if (comparison.benchmarks.value.length) {
    const pref =
      comparison.benchmarks.value.find((s) => s.key.startsWith('D-')) ??
      comparison.benchmarks.value[0]!;
    selectedScenarioKey.value = pref.key;
  } else {
    activeTab.value = 'live';
  }
  syncDefaultLiveSelections();
});

const goRuns = computed(() => comparison.capturedRuns.value.filter((r) => r.servidor === 'go'));
const nodeRuns = computed(() => comparison.capturedRuns.value.filter((r) => r.servidor === 'node'));

function syncDefaultLiveSelections() {
  if (!selectedGoRunId.value && goRuns.value.length) selectedGoRunId.value = goRuns.value[0]!.id;
  if (!selectedNodeRunId.value && nodeRuns.value.length) selectedNodeRunId.value = nodeRuns.value[0]!.id;
}

watch([goRuns, nodeRuns], syncDefaultLiveSelections);

const activeBenchmark = computed<BenchmarkScenario | null>(
  () => comparison.benchmarks.value.find((s) => s.key === selectedScenarioKey.value) ?? null,
);

const activeGo = computed<{ report: ServerReport; summary: RunSummary | null } | null>(() => {
  if (activeTab.value === 'benchmarks') return activeBenchmark.value?.go ?? null;
  const run = goRuns.value.find((r) => r.id === selectedGoRunId.value);
  return run ? { report: run.report, summary: run.summary } : null;
});

const activeNode = computed<{ report: ServerReport; summary: RunSummary | null } | null>(() => {
  if (activeTab.value === 'benchmarks') return activeBenchmark.value?.node ?? null;
  const run = nodeRuns.value.find((r) => r.id === selectedNodeRunId.value);
  return run ? { report: run.report, summary: run.summary } : null;
});

const activeTitle = computed(() => {
  if (activeTab.value === 'benchmarks') {
    return scenarioLabels[selectedScenarioKey.value] ?? selectedScenarioKey.value;
  }
  return 'Execuções ao Vivo Capturadas no Nuxt';
});

const chartSeries = computed<ChartSeries[]>(() => {
  const list: ChartSeries[] = [];
  if (activeGo.value?.report.amostras?.length) {
    list.push({
      label: 'Go (Compilado)',
      color: '#22D3EE',
      dashed: false,
      samples: activeGo.value.report.amostras,
    });
  }
  if (activeNode.value?.report.amostras?.length) {
    list.push({
      label: 'Node.js (Interpretado)',
      color: '#F59E0B',
      dashed: true,
      samples: activeNode.value.report.amostras,
    });
  }
  return list;
});

const speedupReconstrucao = computed(() => {
  const g = activeGo.value?.report.tempo_medio_reconstrucao_ms ?? 0;
  const n = activeNode.value?.report.tempo_medio_reconstrucao_ms ?? 0;
  return g > 0 && n > 0 ? n / g : null;
});

const speedupTotal = computed(() => {
  const g = activeGo.value?.report.tempo_total_s ?? 0;
  const n = activeNode.value?.report.tempo_total_s ?? 0;
  return g > 0 && n > 0 ? n / g : null;
});

async function captureFromRunningServer(url: string) {
  captureMsg.value = null;
  captureErr.value = null;
  try {
    const rep = await monitor.fetchReport(url);
    const saved = comparison.saveCapturedRun({
      label: `${rep.servidor.toUpperCase()} — capturado (${rep.imagens} imagens)`,
      report: rep,
    });
    if (saved.servidor === 'go') selectedGoRunId.value = saved.id;
    if (saved.servidor === 'node') selectedNodeRunId.value = saved.id;
    activeTab.value = 'live';
    captureMsg.value = `Relatório do servidor ${rep.servidor.toUpperCase()} capturado (${rep.imagens} imagens).`;
  } catch (err: any) {
    captureErr.value = `Não foi possível ler ${url}/relatorio: ${err?.message ?? err}`;
  }
}

async function importReportJson(evt: Event) {
  captureMsg.value = null;
  captureErr.value = null;
  const file = (evt.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const rep = JSON.parse(await file.text()) as ServerReport;
    if (!rep.servidor || !Array.isArray(rep.amostras)) {
      throw new Error('JSON inválido: esperado formato de GET /relatorio.');
    }
    const saved = comparison.saveCapturedRun({
      label: `${rep.servidor.toUpperCase()} — ${file.name}`,
      report: rep,
    });
    if (saved.servidor === 'go') selectedGoRunId.value = saved.id;
    if (saved.servidor === 'node') selectedNodeRunId.value = saved.id;
    activeTab.value = 'live';
    captureMsg.value = `Importado ${file.name} (${rep.servidor.toUpperCase()}, ${rep.imagens} imagens).`;
  } catch (err: any) {
    captureErr.value = `Erro ao importar: ${err?.message ?? err}`;
  } finally {
    (evt.target as HTMLInputElement).value = '';
  }
}

function exportComparativeHtml() {
  const html = buildComparativeReportHtml({
    title: activeTitle.value,
    goReport: activeGo.value?.report ?? null,
    nodeReport: activeNode.value?.report ?? null,
    goSummary: activeGo.value?.summary ?? null,
    nodeSummary: activeNode.value?.summary ?? null,
  });
  downloadTextFile(
    html,
    `relatorio-comparativo-${activeTab.value === 'benchmarks' ? selectedScenarioKey.value : 'ao-vivo'}.html`,
    'text/html;charset=utf-8',
  );
}

function printPdf() {
  window.print();
}
</script>

<template>
  <div>
    <div class="print-only" style="margin-bottom: 16px; border-bottom: 2px solid #0f172a; padding-bottom: 10px">
      <h1 style="margin: 0; font-size: 20px">Relatório Comparativo de Servidores — Go × Node.js</h1>
      <p style="margin: 4px 0 0; font-size: 12px; color: #475569">
        {{ activeTitle }} · ICSM31 (UTFPR) · Gerado em {{ fmtFullDateTime(new Date().toISOString()) }}
      </p>
    </div>

    <!-- Barra de Fonte e Exportação -->
    <section class="panel no-print">
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Comparativo de Arquiteturas — Go (Compilado) × Node.js (Interpretado)</h2>
          <p class="panel-subtitle">
            Curvas de CPU, memória RSS e fila de saturação lado a lado com o mesmo plano de envio.
          </p>
        </div>

        <div class="btn-row">
          <button
            type="button"
            class="btn btn-sm"
            :class="{ 'btn-primary': activeTab === 'benchmarks' }"
            @click="activeTab = 'benchmarks'"
          >
            Bateria de Saturação ({{ comparison.benchmarks.value.length }})
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :class="{ 'btn-node': activeTab === 'live' }"
            @click="activeTab = 'live'"
          >
            Execuções ao Vivo ({{ comparison.capturedRuns.value.length }})
          </button>
          <button type="button" class="btn btn-sm" :disabled="!activeGo && !activeNode" @click="exportComparativeHtml">
            Exportar HTML
          </button>
          <button type="button" class="btn btn-sm btn-primary" :disabled="!activeGo && !activeNode" @click="printPdf">
            Salvar PDF
          </button>
        </div>
      </div>

      <div v-if="activeTab === 'benchmarks'" class="btn-row">
        <button
          v-for="sc in comparison.benchmarks.value"
          :key="sc.key"
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-ghost-active': selectedScenarioKey === sc.key }"
          @click="selectedScenarioKey = sc.key"
        >
          {{ scenarioLabels[sc.key] ?? sc.key }}
        </button>
        <span v-if="!comparison.benchmarks.value.length" style="color: var(--text-muted); font-size: 12.5px">
          Nenhum cenário encontrado em <code>results/saturacao/</code>.
        </span>
      </div>

      <div v-else>
        <div class="grid-2" style="margin-bottom: 12px">
          <div class="field">
            <label>Execução Go (Compilado · Ciano)</label>
            <select v-model="selectedGoRunId" class="select">
              <option value="">— Nenhuma selecionada —</option>
              <option v-for="r in goRuns" :key="r.id" :value="r.id">
                {{ r.label }} ({{ r.report.imagens }} img · {{ fmtFullDateTime(r.capturedAt) }})
              </option>
            </select>
          </div>
          <div class="field">
            <label>Execução Node.js (Interpretado · Âmbar)</label>
            <select v-model="selectedNodeRunId" class="select">
              <option value="">— Nenhuma selecionada —</option>
              <option v-for="r in nodeRuns" :key="r.id" :value="r.id">
                {{ r.label }} ({{ r.report.imagens }} img · {{ fmtFullDateTime(r.capturedAt) }})
              </option>
            </select>
          </div>
        </div>

        <div class="btn-row">
          <button type="button" class="btn btn-sm" @click="captureFromRunningServer('http://localhost:8081')">
            Capturar Go (:8081/relatorio)
          </button>
          <button type="button" class="btn btn-sm" @click="captureFromRunningServer('http://localhost:8082')">
            Capturar Node (:8082/relatorio)
          </button>
          <label class="btn btn-sm" style="cursor: pointer">
            Importar relatorio-servidor.json
            <input type="file" accept=".json" style="display: none" @change="importReportJson" />
          </label>
          <button
            v-if="comparison.capturedRuns.value.length"
            type="button"
            class="btn btn-sm"
            @click="comparison.clearCapturedRuns()"
          >
            Limpar capturas
          </button>
        </div>

        <div v-if="captureMsg" class="alert alert-info" style="margin-top: 10px; margin-bottom: 0">{{ captureMsg }}</div>
        <div v-if="captureErr" class="alert alert-danger" style="margin-top: 10px; margin-bottom: 0">{{ captureErr }}</div>
      </div>
    </section>

    <!-- Cards de Identidade Dupla (Go Ciano/Esmeralda vs Node Âmbar/Roxo) -->
    <div v-if="activeGo || activeNode" class="grid-2" style="margin-bottom: 14px">
      <section class="panel glass-go" style="margin-bottom: 0">
        <div class="panel-header" style="margin-bottom: 10px">
          <div>
            <span class="badge badge-go">COMPILADO · TIPADO</span>
            <h3 class="panel-title" style="margin-top: 6px">Servidor Go (:8081 · gonum + goroutines)</h3>
          </div>
          <span v-if="speedupReconstrucao" class="badge badge-ok">
            {{ fmtNum(speedupReconstrucao, 2) }}× mais rápido/img
          </span>
        </div>

        <div v-if="activeGo" class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Imagens</div>
            <div class="kpi-value">{{ activeGo.report.imagens }}</div>
            <div class="kpi-sub">503s: {{ activeGo.summary?.respostas_503 ?? activeGo.report.rejeitadas }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Tempo Total</div>
            <div class="kpi-value">{{ fmtNum(activeGo.report.tempo_total_s, 2) }} s</div>
            <div class="kpi-sub" v-if="speedupTotal">{{ fmtNum(speedupTotal, 2) }}× menor</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Reconstrução Média</div>
            <div class="kpi-value">{{ fmtMs(activeGo.report.tempo_medio_reconstrucao_ms) }}</div>
            <div class="kpi-sub">Espera: {{ fmtMs(activeGo.report.tempo_medio_espera_ms) }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Fila Média / Moda</div>
            <div class="kpi-value">{{ fmtNum(activeGo.report.fila_media, 1) }} / {{ activeGo.report.fila_moda }}</div>
            <div class="kpi-sub">CPU: {{ fmtNum(activeGo.report.cpu_media_pct, 1) }}% · RAM: {{ fmtNum(activeGo.report.memoria_pico_mb, 0) }} MB</div>
          </div>
        </div>
        <p v-else style="color: var(--text-muted); margin: 0">Nenhuma execução Go selecionada.</p>
      </section>

      <section class="panel glass-node" style="margin-bottom: 0">
        <div class="panel-header" style="margin-bottom: 10px">
          <div>
            <span class="badge badge-node">INTERPRETADO · DINÂMICO</span>
            <h3 class="panel-title" style="margin-top: 6px">Servidor Node.js (:8082 · worker_threads + SAB)</h3>
          </div>
          <span v-if="activeNode" class="badge badge-neutral">
            Controle: {{ activeNode.report.controle.ativo ? 'Ativo' : 'Off' }}
          </span>
        </div>

        <div v-if="activeNode" class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Imagens</div>
            <div class="kpi-value">{{ activeNode.report.imagens }}</div>
            <div class="kpi-sub">503s: {{ activeNode.summary?.respostas_503 ?? activeNode.report.rejeitadas }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Tempo Total</div>
            <div class="kpi-value">{{ fmtNum(activeNode.report.tempo_total_s, 2) }} s</div>
            <div class="kpi-sub">Parede servidor</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Reconstrução Média</div>
            <div class="kpi-value">{{ fmtMs(activeNode.report.tempo_medio_reconstrucao_ms) }}</div>
            <div class="kpi-sub">Espera: {{ fmtMs(activeNode.report.tempo_medio_espera_ms) }}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Fila Média / Moda</div>
            <div class="kpi-value">{{ fmtNum(activeNode.report.fila_media, 1) }} / {{ activeNode.report.fila_moda }}</div>
            <div class="kpi-sub">CPU: {{ fmtNum(activeNode.report.cpu_media_pct, 1) }}% · RAM: {{ fmtNum(activeNode.report.memoria_pico_mb, 0) }} MB</div>
          </div>
        </div>
        <p v-else style="color: var(--text-muted); margin: 0">Nenhuma execução Node.js selecionada.</p>
      </section>
    </div>

    <!-- Gráficos Comparativos Interativos -->
    <section v-if="chartSeries.length" class="panel">
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Curvas de Saturação &amp; Recursos (CPU, Memória RSS e Fila)</h2>
          <p class="panel-subtitle">
            Go em linha sólida ciano; Node.js em linha tracejada âmbar. Passe o cursor sobre o gráfico para leitura exata a cada 100 ms.
          </p>
        </div>
      </div>

      <TimeSeriesChart :title="activeTitle" :series="chartSeries" />
    </section>

    <!-- Tabela Completa de Métricas -->
    <section v-if="activeGo || activeNode" class="panel">
      <div class="panel-header">
        <h2 class="panel-title">Matriz Completa de Indicadores</h2>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Métrica do Servidor</th>
              <th style="color: var(--go-cyan)">Go (Compilado)</th>
              <th style="color: var(--node-amber)">Node.js (Interpretado)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Controle de admissão</td>
              <td>{{ activeGo ? (activeGo.report.controle.ativo ? 'Ativo' : 'Desativado') : '—' }}</td>
              <td>{{ activeNode ? (activeNode.report.controle.ativo ? 'Ativo' : 'Desativado') : '—' }}</td>
            </tr>
            <tr>
              <td>Número de imagens reconstruídas</td>
              <td><strong>{{ activeGo ? activeGo.report.imagens : '—' }}</strong></td>
              <td><strong>{{ activeNode ? activeNode.report.imagens : '—' }}</strong></td>
            </tr>
            <tr>
              <td>Requisições recusadas (503)</td>
              <td>{{ activeGo ? (activeGo.summary?.respostas_503 ?? activeGo.report.rejeitadas) : '—' }}</td>
              <td>{{ activeNode ? (activeNode.summary?.respostas_503 ?? activeNode.report.rejeitadas) : '—' }}</td>
            </tr>
            <tr>
              <td>Tempo total de processamento</td>
              <td><strong>{{ activeGo ? `${fmtNum(activeGo.report.tempo_total_s, 2)} s` : '—' }}</strong></td>
              <td><strong>{{ activeNode ? `${fmtNum(activeNode.report.tempo_total_s, 2)} s` : '—' }}</strong></td>
            </tr>
            <tr>
              <td>Tempo médio de reconstrução</td>
              <td><strong>{{ activeGo ? fmtMs(activeGo.report.tempo_medio_reconstrucao_ms) : '—' }}</strong></td>
              <td><strong>{{ activeNode ? fmtMs(activeNode.report.tempo_medio_reconstrucao_ms) : '—' }}</strong></td>
            </tr>
            <tr>
              <td>Tempo médio de espera na fila</td>
              <td>{{ activeGo ? fmtMs(activeGo.report.tempo_medio_espera_ms) : '—' }}</td>
              <td>{{ activeNode ? fmtMs(activeNode.report.tempo_medio_espera_ms) : '—' }}</td>
            </tr>
            <tr v-if="activeGo?.summary || activeNode?.summary">
              <td>Latência p95 no cliente</td>
              <td>{{ activeGo?.summary ? fmtMs(activeGo.summary.latencia_p95_ms) : '—' }}</td>
              <td>{{ activeNode?.summary ? fmtMs(activeNode.summary.latencia_p95_ms) : '—' }}</td>
            </tr>
            <tr>
              <td>Tamanho médio da fila</td>
              <td>{{ activeGo ? fmtNum(activeGo.report.fila_media, 2) : '—' }}</td>
              <td>{{ activeNode ? fmtNum(activeNode.report.fila_media, 2) : '—' }}</td>
            </tr>
            <tr>
              <td>Moda da fila</td>
              <td>{{ activeGo ? activeGo.report.fila_moda : '—' }}</td>
              <td>{{ activeNode ? activeNode.report.fila_moda : '—' }}</td>
            </tr>
            <tr>
              <td>Uso médio de CPU</td>
              <td>{{ activeGo ? `${fmtNum(activeGo.report.cpu_media_pct, 1)}%` : '—' }}</td>
              <td>{{ activeNode ? `${fmtNum(activeNode.report.cpu_media_pct, 1)}%` : '—' }}</td>
            </tr>
            <tr>
              <td>Pico de memória (RSS)</td>
              <td>{{ activeGo ? `${fmtNum(activeGo.report.memoria_pico_mb, 1)} MB` : '—' }}</td>
              <td>{{ activeNode ? `${fmtNum(activeNode.report.memoria_pico_mb, 1)} MB` : '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Quadro Resumo de Todos os Cenários -->
    <section v-if="activeTab === 'benchmarks' && comparison.benchmarks.value.length > 1" class="panel">
      <div class="panel-header">
        <div>
          <h2 class="panel-title">Bateria Completa de Saturação (Cenários A–D)</h2>
          <p class="panel-subtitle">Clique em qualquer linha para carregar as curvas no gráfico acima.</p>
        </div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Cenário</th>
              <th>Servidor</th>
              <th>Imagens</th>
              <th>503</th>
              <th>Tempo total</th>
              <th>Reconstrução</th>
              <th>Espera</th>
              <th>Fila média</th>
              <th>Moda</th>
              <th>CPU</th>
              <th>Pico RAM</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="sc in comparison.benchmarks.value" :key="sc.key">
              <tr
                v-if="sc.go"
                style="cursor: pointer"
                :style="selectedScenarioKey === sc.key ? 'background: rgba(34, 211, 238, 0.1)' : ''"
                @click="selectedScenarioKey = sc.key"
              >
                <td><strong>{{ sc.key }}</strong></td>
                <td><span class="badge badge-go">Go</span></td>
                <td>{{ sc.go.report.imagens }}</td>
                <td>{{ sc.go.summary?.respostas_503 ?? sc.go.report.rejeitadas }}</td>
                <td>{{ fmtNum(sc.go.report.tempo_total_s, 1) }} s</td>
                <td>{{ fmtMs(sc.go.report.tempo_medio_reconstrucao_ms) }}</td>
                <td>{{ fmtMs(sc.go.report.tempo_medio_espera_ms) }}</td>
                <td>{{ fmtNum(sc.go.report.fila_media, 1) }}</td>
                <td>{{ sc.go.report.fila_moda }}</td>
                <td>{{ fmtNum(sc.go.report.cpu_media_pct, 0) }}%</td>
                <td>{{ fmtNum(sc.go.report.memoria_pico_mb, 0) }} MB</td>
              </tr>
              <tr
                v-if="sc.node"
                style="cursor: pointer"
                :style="selectedScenarioKey === sc.key ? 'background: rgba(245, 158, 11, 0.1)' : ''"
                @click="selectedScenarioKey = sc.key"
              >
                <td><strong>{{ sc.key }}</strong></td>
                <td><span class="badge badge-node">Node</span></td>
                <td>{{ sc.node.report.imagens }}</td>
                <td>{{ sc.node.summary?.respostas_503 ?? sc.node.report.rejeitadas }}</td>
                <td>{{ fmtNum(sc.node.report.tempo_total_s, 1) }} s</td>
                <td>{{ fmtMs(sc.node.report.tempo_medio_reconstrucao_ms) }}</td>
                <td>{{ fmtMs(sc.node.report.tempo_medio_espera_ms) }}</td>
                <td>{{ fmtNum(sc.node.report.fila_media, 1) }}</td>
                <td>{{ sc.node.report.fila_moda }}</td>
                <td>{{ fmtNum(sc.node.report.cpu_media_pct, 0) }}%</td>
                <td>{{ fmtNum(sc.node.report.memoria_pico_mb, 0) }} MB</td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
