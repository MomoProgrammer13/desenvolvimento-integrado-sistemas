export interface ModelSpec {
  id: 1 | 2;
  label: string;
  side: number;
  rows: number;
  S: number;
  N: number;
  files: string[];
}

export const MODEL_SPECS: Record<1 | 2, ModelSpec> = {
  1: {
    id: 1,
    label: 'Modelo 1 (60×60)',
    side: 60,
    rows: 50816,
    S: 794,
    N: 64,
    files: ['G-1.csv', 'G-2.csv', 'A-60x60-1.csv'],
  },
  2: {
    id: 2,
    label: 'Modelo 2 (30×30)',
    side: 30,
    rows: 27904,
    S: 436,
    N: 64,
    files: ['g-30x30-1.csv', 'g-30x30-2.csv', 'A-30x30-1.csv'],
  },
};

export interface PlanDispatch {
  cliente: string;
  sinal: string;
  arquivo: string;
  modelo: 1 | 2;
  ganho: boolean;
  atraso_ms: number;
}

export interface LoadPlan {
  semente: number;
  clientes: number;
  sinais_por_cliente: number;
  intervalo_medio_ms: number;
  envios: PlanDispatch[];
}

export interface ReconstructResponse {
  cliente: string;
  sinal: string;
  algoritmo: string;
  modelo: 1 | 2;
  chegada: string;
  inicio: string;
  fim: string;
  espera_ms: number;
  duracao_ms: number;
  iteracoes: number;
  epsilon: number;
  residuo: number;
  fila_na_chegada: number;
  lado: number;
  f: number[];
}

export type DispatchState = 'pending' | 'sending' | 'retrying' | 'done' | 'error' | 'cancelled';

export interface DispatchRecord extends PlanDispatch {
  id: string;
  algoritmo: string;
  state: DispatchState;
  status: number;
  tentativas: number;
  respostas503: number;
  enviado_s: number | null;
  concluido_s: number | null;
  latencia_ms: number | null;
  espera_ms: number | null;
  duracao_ms: number | null;
  iteracoes: number | null;
  epsilon: number | null;
  residuo: number | null;
  fila_na_chegada: number | null;
  chegada: string | null;
  inicio: string | null;
  fim: string | null;
  lado: number;
  f: number[] | null;
  erro: string | null;
  lastRetryAfter?: number;
  traceId?: string;
}

export interface ServerControl {
  ativo: boolean;
  fila_max: number;
  memoria_max_mb: number;
}

export interface ServerStatus {
  servidor: 'go' | 'node' | string;
  fila: number;
  executando: number;
  concluidas: number;
  rejeitadas: number;
  canceladas: number;
  estimativa_ms: Record<string, number>;
  cpu_pct: number;
  rss_mb: number;
  controle: ServerControl;
  espera_max_s: number;
}

export interface ServerReport {
  servidor: 'go' | 'node' | string;
  controle: ServerControl;
  espera_max_s: number;
  imagens: number;
  rejeitadas: number;
  canceladas: number;
  tempo_total_s: number;
  tempo_medio_reconstrucao_ms: number;
  tempo_medio_espera_ms: number;
  fila_media: number;
  fila_moda: number;
  cpu_media_pct: number;
  memoria_pico_mb: number;
  amostras_colunas: string[];
  amostras: [number, number, number, number][];
}

export interface RunSummary {
  servidor: string;
  url: string;
  planName: string;
  executedAt: string;
  controle: boolean;
  retry: boolean;
  envios: number;
  sucesso: number;
  recusados_finais: number;
  respostas_503: number;
  tempo_parede_s: number;
  imagens_por_s: number;
  latencia_media_ms: number;
  latencia_p50_ms: number;
  latencia_p95_ms: number;
  latencia_max_ms: number;
  servidor_tempo_total_s: number;
  servidor_reconstrucao_media_ms: number;
  servidor_espera_media_ms: number;
  fila_media: number;
  fila_moda: number;
  cpu_media_pct: number;
  memoria_pico_mb: number;
  rejeicoes_servidor: number;
}

export interface CapturedRun {
  id: string;
  label: string;
  servidor: 'go' | 'node' | string;
  capturedAt: string;
  planMeta: {
    semente: number;
    clientes: number;
    sinais_por_cliente: number;
    intervalo_medio_ms: number;
    envios: number;
  } | null;
  summary: RunSummary | null;
  report: ServerReport;
}

export interface BenchmarkScenario {
  key: string;
  go: { report: ServerReport; summary: RunSummary | null } | null;
  node: { report: ServerReport; summary: RunSummary | null } | null;
}

// Mesmo PRNG mulberry32 de loadtest/run.js para planos 100% reproduzíveis entre Go, Node e CLI.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlanOptions {
  clients: number;
  signalsPerClient: number;
  intervalMs: number;
  seed: number;
  models: (1 | 2)[];
  gainMode?: 'random' | 'always' | 'never';
}

export function generateLoadPlan(opts: PlanOptions): LoadPlan {
  const rand = mulberry32(opts.seed);
  const models: (1 | 2)[] = opts.models.length ? opts.models : [1, 2];
  const mean = Math.max(10, opts.intervalMs);
  const gainMode = opts.gainMode ?? 'random';
  const envios: PlanDispatch[] = [];

  for (let c = 1; c <= opts.clients; c++) {
    let t = 0;
    for (let k = 1; k <= opts.signalsPerClient; k++) {
      // Chegadas de Poisson: intervalo exponencial com média `mean`
      const u = Math.min(0.9999999, Math.max(1e-9, rand()));
      t += -Math.log(1 - u) * mean;
      const modelo = models[Math.floor(rand() * models.length)] as 1 | 2;
      const files = MODEL_SPECS[modelo].files;
      const arquivo = files[Math.floor(rand() * files.length)]!;
      const randGain = rand();
      const ganho = gainMode === 'always' ? true : gainMode === 'never' ? false : randGain < 0.5;
      envios.push({
        cliente: `cliente-${c}`,
        sinal: `c${c}-s${String(k).padStart(2, '0')}`,
        arquivo,
        modelo,
        ganho,
        atraso_ms: Math.round(t),
      });
    }
  }

  envios.sort((a, b) => a.atraso_ms - b.atraso_ms);
  return {
    semente: opts.seed,
    clientes: opts.clients,
    sinais_por_cliente: opts.signalsPerClient,
    intervalo_medio_ms: mean,
    envios,
  };
}

// Ganho no cliente: γ_l = 100 + (1/20)·l·√l para cada amostra l ∈ [1..S] de cada sensor (g em ordem de coluna S×N).
export function applySignalGain(g: Float64Array, S: number, N: number): Float64Array {
  const out = new Float64Array(g.length);
  for (let c = 0; c < N; c++) {
    const offset = c * S;
    for (let l = 1; l <= S; l++) {
      const idx = offset + l - 1;
      out[idx] = g[idx]! * (100 + (l * Math.sqrt(l)) / 20);
    }
  }
  return out;
}

export function parseSignalCsv(text: string): Float64Array {
  const lines = text.split(/\r?\n/).filter((s) => s.trim() !== '');
  const out = new Float64Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    out[i] = Number(lines[i]);
  }
  return out;
}

export function fmtNum(value: number | null | undefined, decimals = 1): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return value.toLocaleString('pt-BR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  if (ms >= 1000) return `${fmtNum(ms / 1000, 2)} s`;
  return `${fmtNum(ms, 0)} ms`;
}

export function fmtTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function fmtFullDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toLocaleDateString('pt-BR')} ${fmtTimestamp(iso)}`;
}

export function fmtSci(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '—';
  if (val === 0) return '0';
  if (Math.abs(val) < 1e-2 || Math.abs(val) >= 1e4) return val.toExponential(2);
  return val.toFixed(4);
}
