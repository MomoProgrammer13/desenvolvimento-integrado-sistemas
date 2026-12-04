<script setup lang="ts">
import { fmtNum, type ServerReport } from '~/utils/cgnr';

const props = defineProps<{
  report?: ServerReport | null;
}>();

const monitor = useServerMonitor();

const sourceMode = ref<'live' | 'report'>('live');

const hasReportSamples = computed(() => Boolean(props.report?.amostras?.length));

watch(
  () => props.report,
  (rep) => {
    if (rep?.amostras?.length) sourceMode.value = 'report';
  },
);

const activeSamples = computed<[number, number, number, number][]>(() => {
  if (sourceMode.value === 'report' && props.report?.amostras?.length) {
    return props.report.amostras;
  }
  return monitor.liveSamples.value;
});

const serverKind = computed<'go' | 'node'>(() => {
  if (sourceMode.value === 'report' && props.report?.servidor) {
    return props.report.servidor === 'node' ? 'node' : 'go';
  }
  if (monitor.status.value?.servidor === 'node') return 'node';
  if (monitor.serverUrl.value.includes('8082')) return 'node';
  return 'go';
});

const palette = computed(() =>
  serverKind.value === 'node'
    ? {
        primary: '#F59E0B',
        secondary: '#A855F7',
        fillId: 'obs-fill-node',
        label: 'Node.js (Interpretado)',
      }
    : {
        primary: '#22D3EE',
        secondary: '#10B981',
        fillId: 'obs-fill-go',
        label: 'Go (Compilado)',
      },
);

const W = 420;
const H = 136;
const PAD = { l: 42, r: 10, t: 12, b: 22 };

function niceMax(val: number, fallback: number) {
  const safe = Math.max(fallback, val * 1.15);
  const p = 10 ** Math.floor(Math.log10(safe));
  const step = [1, 2, 5, 10].map((m) => m * p).find((m) => m >= safe / 4) ?? safe / 4;
  return step * 4;
}

const maxQueueLimit = computed(() => monitor.status.value?.controle?.fila_max ?? props.report?.controle?.fila_max ?? 20);
const controlActive = computed(() => monitor.status.value?.controle?.ativo ?? props.report?.controle?.ativo ?? true);

interface PanelData {
  id: string;
  title: string;
  unit: string;
  current: string;
  peak: string;
  yMax: number;
  thresholdVal?: number;
  thresholdLabel?: string;
  polyPoints: string;
  areaPath: string;
  yTicks: { y: number; label: string }[];
  tMinLabel: string;
  tMaxLabel: string;
}

function buildPanel(
  id: string,
  title: string,
  unit: string,
  col: 1 | 2 | 3,
  fixedMax?: number,
  thresholdVal?: number,
  thresholdLabel?: string,
  decimals = 0,
): PanelData {
  const pts = activeSamples.value;
  const vals = pts.map((p) => p[col]);
  const rawMax = Math.max(0, ...vals, thresholdVal ?? 0);
  const yMax = fixedMax ?? niceMax(rawMax, col === 3 ? 8 : 500);

  const curVal = pts.length ? pts[pts.length - 1]![col] : null;
  const peakVal = vals.length ? Math.max(...vals) : null;

  const t0 = pts.length ? pts[0]![0] : 0;
  const t1 = pts.length ? pts[pts.length - 1]![0] : 1;
  const tSpan = Math.max(0.5, t1 - t0);

  const xFn = (t: number) => PAD.l + ((t - t0) / tSpan) * (W - PAD.l - PAD.r);
  const yFn = (v: number) => PAD.t + (H - PAD.t - PAD.b) - (Math.min(v, yMax) / yMax) * (H - PAD.t - PAD.b);

  const coords = pts.map((p) => `${xFn(p[0]).toFixed(1)},${yFn(p[col]).toFixed(1)}`);
  const polyPoints = coords.join(' ');
  const baseY = yFn(0).toFixed(1);
  const areaPath =
    pts.length >= 2
      ? `M ${xFn(pts[0]![0]).toFixed(1)},${baseY} L ${coords.join(' L ')} L ${xFn(pts[pts.length - 1]![0]).toFixed(1)},${baseY} Z`
      : '';

  const yTicks = [0, 0.5, 1].map((frac) => {
    const v = yMax * frac;
    return {
      y: yFn(v),
      label: v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)),
    };
  });

  return {
    id,
    title,
    unit,
    current: curVal !== null ? `${fmtNum(curVal, decimals)}${unit}` : '—',
    peak: peakVal !== null ? `${fmtNum(peakVal, decimals)}${unit}` : '—',
    yMax,
    thresholdVal: thresholdVal && thresholdVal <= yMax ? yFn(thresholdVal) : undefined,
    thresholdLabel,
    polyPoints,
    areaPath,
    yTicks,
    tMinLabel: `${t0.toFixed(0)}s`,
    tMaxLabel: `${t1.toFixed(0)}s`,
  };
}

const charts = computed(() => [
  buildPanel('cpu', 'CPU do Processo', '%', 1, 100, undefined, undefined, 1),
  buildPanel('rss', 'Memória RSS', ' MB', 2, undefined, undefined, undefined, 0),
  buildPanel(
    'queue',
    'Tamanho da Fila',
    ' img',
    3,
    undefined,
    controlActive.value ? maxQueueLimit.value : undefined,
    controlActive.value ? `MAX ${maxQueueLimit.value}` : undefined,
    0,
  ),
]);
</script>

<template>
  <section
    class="panel obs-deck"
    :class="serverKind === 'node' ? 'glass-node' : 'glass-go'"
    aria-label="Telemetria em tempo real"
  >
    <div class="panel-header">
      <div>
        <h2 class="panel-title">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
            <path d="M3 12h4l3-7 4 14 3-7h4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          Telemetria do Servidor · {{ palette.label }}
        </h2>
        <p class="panel-subtitle">
          Curvas sincronizadas de CPU, memória residente e fila de reconstrução para observar saturação e admissão.
        </p>
      </div>

      <div class="btn-row no-print">
        <button
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-ghost-active is-context': sourceMode === 'live' }"
          @click="sourceMode = 'live'"
        >
          Stream ao Vivo ({{ monitor.liveSamples.value.length }})
        </button>
        <button
          v-if="hasReportSamples"
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-ghost-active is-context': sourceMode === 'report' }"
          @click="sourceMode = 'report'"
        >
          Relatório 100ms ({{ report?.amostras.length }})
        </button>
        <button
          v-if="sourceMode === 'live' && monitor.liveSamples.value.length > 0"
          type="button"
          class="btn btn-sm"
          title="Limpar histórico do gráfico ao vivo"
          @click="monitor.clearLiveSamples()"
        >
          Limpar Buffer
        </button>
      </div>
    </div>

    <div class="grid-3">
      <div v-for="c in charts" :key="c.id" class="obs-card">
        <div class="obs-card-head">
          <span class="obs-card-title">{{ c.title }}</span>
          <span class="obs-card-peak mono">Pico: {{ c.peak }}</span>
        </div>

        <div class="obs-card-val mono">{{ c.current }}</div>

        <svg :viewBox="`0 0 ${W} ${H}`" class="obs-svg" role="img" :aria-label="`${c.title}: atual ${c.current}, pico ${c.peak}`">
          <defs>
            <linearGradient :id="`${palette.fillId}-${c.id}`" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" :stop-color="palette.primary" stop-opacity="0.32" />
              <stop offset="100%" :stop-color="palette.secondary" stop-opacity="0.02" />
            </linearGradient>
          </defs>

          <rect :width="W" :height="H" fill="#07080C" rx="4" />

          <g v-for="yt in c.yTicks" :key="yt.label">
            <line
              :x1="PAD.l"
              :x2="W - PAD.r"
              :y1="yt.y"
              :y2="yt.y"
              stroke="rgba(148,163,184,0.14)"
              stroke-width="1"
            />
            <text
              :x="PAD.l - 6"
              :y="yt.y + 3.5"
              text-anchor="end"
              font-family="JetBrains Mono, monospace"
              font-size="9.5"
              fill="#94A3B8"
            >
              {{ yt.label }}
            </text>
          </g>

          <!-- Limite do controle de admissão (ex: FILA_MAX) -->
          <g v-if="c.thresholdVal !== undefined">
            <line
              :x1="PAD.l"
              :x2="W - PAD.r"
              :y1="c.thresholdVal"
              :y2="c.thresholdVal"
              stroke="#F43F5E"
              stroke-width="1"
              stroke-dasharray="4 3"
            />
            <text
              :x="W - PAD.r - 2"
              :y="c.thresholdVal - 4"
              text-anchor="end"
              font-family="JetBrains Mono, monospace"
              font-size="9"
              fill="#FB7185"
            >
              {{ c.thresholdLabel }}
            </text>
          </g>

          <path v-if="c.areaPath" :d="c.areaPath" :fill="`url(#${palette.fillId}-${c.id})`" />

          <polyline
            v-if="c.polyPoints"
            :points="c.polyPoints"
            fill="none"
            :stroke="palette.primary"
            stroke-width="2"
            stroke-linejoin="round"
            stroke-linecap="round"
          />

          <text
            v-if="activeSamples.length < 2"
            :x="(W + PAD.l) / 2"
            :y="H / 2"
            text-anchor="middle"
            font-family="JetBrains Mono, monospace"
            font-size="10.5"
            fill="#94A3B8"
          >
            {{ monitor.online.value ? 'Coletando amostras...' : 'Servidor offline' }}
          </text>

          <text
            :x="PAD.l"
            :y="H - 6"
            font-family="JetBrains Mono, monospace"
            font-size="9.5"
            fill="#94A3B8"
          >
            {{ c.tMinLabel }}
          </text>
          <text
            :x="W - PAD.r"
            :y="H - 6"
            text-anchor="end"
            font-family="JetBrains Mono, monospace"
            font-size="9.5"
            fill="#94A3B8"
          >
            {{ c.tMaxLabel }}
          </text>
        </svg>
      </div>
    </div>
  </section>
</template>

<style scoped>
.obs-card {
  background: rgba(9, 9, 11, 0.72);
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.obs-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.obs-card-title {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}

.obs-card-peak {
  font-size: 11px;
  color: var(--text-subtle);
}

.obs-card-val {
  font-size: 20px;
  font-weight: 700;
  color: var(--text);
  line-height: 1.15;
  margin-bottom: 4px;
}

.obs-svg {
  width: 100%;
  height: auto;
  display: block;
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 5px;
}
</style>
