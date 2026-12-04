<script setup lang="ts">
import type { ChartSeries } from '~/utils/exportReport';
import { fmtNum } from '~/utils/cgnr';

const props = defineProps<{
  title: string;
  series: ChartSeries[];
}>();

const panels = [
  { col: 1 as const, title: 'CPU (% da máquina)', unit: '%', fixedMax: 100 },
  { col: 2 as const, title: 'Memória RSS (MB)', unit: ' MB', fixedMax: undefined },
  { col: 3 as const, title: 'Imagens na fila', unit: '', fixedMax: undefined },
];

const W = 800;
const PH = 152;
const M = { l: 60, r: 18, t: 40, gap: 40 };
const H = M.t + panels.length * (PH + M.gap) + 22;

function niceStep(v: number): number {
  const safe = Math.max(1e-6, v);
  const p = 10 ** Math.floor(Math.log10(safe));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= safe) ?? safe;
}

function fmtAxis(v: number): string {
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
}

const tMax = computed(() => {
  const allT = props.series.flatMap((s) => s.samples.map((x) => x[0]));
  return Math.max(1, ...allT);
});

const xPos = (t: number) => M.l + (t / tMax.value) * (W - M.l - M.r);

const computedPanels = computed(() =>
  panels.map((p, k) => {
    const top = M.t + k * (PH + M.gap) + 24;
    const rawMax =
      p.fixedMax ??
      Math.max(1, ...props.series.flatMap((s) => s.samples.map((v) => v[p.col])));
    const step = niceStep(rawMax / 5);
    const yMax = step * 5;
    const yPos = (v: number) => top + PH - (Math.min(v, yMax) / yMax) * PH;

    const yTicks = Array.from({ length: 6 }, (_, g) => {
      const val = step * g;
      return { val, y: yPos(val), label: fmtAxis(val) };
    });

    const xTicks = Array.from({ length: 6 }, (_, g) => {
      const t = (tMax.value * g) / 5;
      return { t, x: xPos(t), label: `${t.toFixed(0)}s` };
    });

    const baseY = yPos(0).toFixed(1);
    const lines = props.series.map((s, sIdx) => {
      const pts = s.samples.map((v) => `${xPos(v[0]).toFixed(1)},${yPos(v[p.col]).toFixed(1)}`);
      const area =
        s.samples.length >= 2
          ? `M ${xPos(s.samples[0]![0]).toFixed(1)},${baseY} L ${pts.join(' L ')} L ${xPos(s.samples[s.samples.length - 1]![0]).toFixed(1)},${baseY} Z`
          : '';
      return {
        label: s.label,
        color: s.color,
        dashed: Boolean(s.dashed),
        gradId: `ts-area-${k}-${sIdx}`,
        points: pts.join(' '),
        area,
      };
    });

    return { ...p, top, yMax, yTicks, xTicks, lines };
  }),
);

// Tooltip interativo ao passar o mouse
const hoverT = ref<number | null>(null);

function onMouseMove(evt: MouseEvent) {
  const svg = evt.currentTarget as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  const relX = ((evt.clientX - rect.left) / rect.width) * W;
  if (relX < M.l || relX > W - M.r) {
    hoverT.value = null;
    return;
  }
  hoverT.value = ((relX - M.l) / (W - M.l - M.r)) * tMax.value;
}

function nearestSample(samples: [number, number, number, number][], targetT: number) {
  if (!samples.length) return null;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]![0] < targetT) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(samples[lo - 1]![0] - targetT) < Math.abs(samples[lo]![0] - targetT)) {
    return samples[lo - 1]!;
  }
  return samples[lo]!;
}

const hoverReadings = computed(() => {
  if (hoverT.value === null) return [];
  return props.series
    .map((s) => {
      const pt = nearestSample(s.samples, hoverT.value!);
      if (!pt) return null;
      return {
        label: s.label,
        color: s.color,
        dashed: Boolean(s.dashed),
        t: pt[0],
        cpu: pt[1],
        rss: pt[2],
        queue: pt[3],
      };
    })
    .filter(Boolean);
});
</script>

<template>
  <div>
    <div
      v-if="hoverT !== null && hoverReadings.length"
      class="hover-strip tabular no-print"
    >
      <span class="mono" style="color: var(--text)">t ≈ {{ fmtNum(hoverT, 1) }} s</span>
      <span v-for="r in hoverReadings" :key="r!.label" class="hover-item">
        <span
          class="swatch"
          :style="{
            background: r!.dashed ? 'transparent' : r!.color,
            borderTop: r!.dashed ? `2px dashed ${r!.color}` : 'none',
            height: r!.dashed ? '2px' : '8px',
          }"
        />
        <strong style="color: var(--text)">{{ r!.label }}:</strong>
        <span>CPU {{ fmtNum(r!.cpu, 1) }}% · RAM {{ fmtNum(r!.rss, 0) }} MB · Fila {{ r!.queue }}</span>
      </span>
    </div>

    <svg
      :viewBox="`0 0 ${W} ${H}`"
      class="chart-svg"
      @mousemove="onMouseMove"
      @mouseleave="hoverT = null"
    >
      <rect :width="W" :height="H" fill="#07080C" rx="6" />
      <text
        :x="M.l"
        y="22"
        font-family="IBM Plex Sans, sans-serif"
        font-size="13"
        font-weight="600"
        fill="#F4F4F5"
      >
        {{ title }}
      </text>

      <!-- Legenda (cor + traço contínuo/tracejado para acessibilidade) -->
      <g v-for="(s, i) in series" :key="s.label">
        <line
          :x1="W - M.r - series.length * 165 + i * 165"
          :x2="W - M.r - series.length * 165 + i * 165 + 18"
          y1="17"
          y2="17"
          :stroke="s.color"
          stroke-width="2.5"
          :stroke-dasharray="s.dashed ? '5 3' : undefined"
        />
        <text
          :x="W - M.r - series.length * 165 + i * 165 + 24"
          y="21"
          font-family="JetBrains Mono, monospace"
          font-size="11"
          font-weight="600"
          fill="#E4E4E7"
        >
          {{ s.label }}
        </text>
      </g>

      <!-- Painéis -->
      <g v-for="p in computedPanels" :key="p.title">
        <defs>
          <linearGradient
            v-for="ln in p.lines"
            :id="ln.gradId"
            :key="ln.gradId"
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0%" :stop-color="ln.color" stop-opacity="0.18" />
            <stop offset="100%" :stop-color="ln.color" stop-opacity="0.01" />
          </linearGradient>
        </defs>

        <text
          :x="M.l"
          :y="p.top - 9"
          font-family="JetBrains Mono, monospace"
          font-size="11"
          font-weight="600"
          fill="#A1A1AA"
        >
          {{ p.title }}
        </text>

        <g v-for="yt in p.yTicks" :key="yt.val">
          <line :x1="M.l" :x2="W - M.r" :y1="yt.y" :y2="yt.y" stroke="rgba(148, 163, 184, 0.14)" />
          <text
            :x="M.l - 8"
            :y="yt.y + 3.5"
            text-anchor="end"
            font-family="JetBrains Mono, monospace"
            font-size="10"
            fill="#94A3B8"
          >
            {{ yt.label }}
          </text>
        </g>

        <g v-for="xt in p.xTicks" :key="xt.t">
          <text
            :x="xt.x"
            :y="p.top + PH + 16"
            text-anchor="middle"
            font-family="JetBrains Mono, monospace"
            font-size="10"
            fill="#94A3B8"
          >
            {{ xt.label }}
          </text>
        </g>

        <path v-for="ln in p.lines" v-show="ln.area" :key="`${ln.label}-area`" :d="ln.area" :fill="`url(#${ln.gradId})`" />

        <polyline
          v-for="ln in p.lines"
          :key="ln.label"
          :points="ln.points"
          fill="none"
          :stroke="ln.color"
          stroke-width="2"
          :stroke-dasharray="ln.dashed ? '6 4' : undefined"
          stroke-linejoin="round"
        />

        <line
          v-if="hoverT !== null"
          :x1="xPos(hoverT)"
          :x2="xPos(hoverT)"
          :y1="p.top"
          :y2="p.top + PH"
          stroke="#E4E4E7"
          stroke-opacity="0.5"
          stroke-dasharray="3 3"
        />
      </g>
    </svg>
  </div>
</template>

<style scoped>
.chart-svg {
  width: 100%;
  height: auto;
  display: block;
  border: 1px solid var(--glass-border);
  border-radius: 8px;
  background: #07080C;
}

.hover-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
  padding: 8px 12px;
  margin-bottom: 10px;
  border-radius: var(--radius-sm);
  background: rgba(9, 9, 11, 0.88);
  border: 1px solid var(--glass-border-strong);
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--text-muted);
}

.hover-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.swatch {
  width: 14px;
  border-radius: 2px;
  display: inline-block;
}
</style>
