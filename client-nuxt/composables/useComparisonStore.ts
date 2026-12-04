import type { BenchmarkScenario, CapturedRun, RunSummary, ServerReport } from '~/utils/cgnr';

const STORAGE_KEY = 'cgnr-captured-runs-v1';

export function useComparisonStore() {
  const capturedRuns = useState<CapturedRun[]>('captured-runs', () => []);
  const benchmarks = useState<BenchmarkScenario[]>('disk-benchmarks', () => []);
  const benchmarksLoaded = useState<boolean>('disk-benchmarks-loaded', () => false);
  const initialized = useState<boolean>('comparison-initialized', () => false);

  function loadFromStorage() {
    if (initialized.value || typeof window === 'undefined') return;
    initialized.value = true;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) capturedRuns.value = parsed;
      }
    } catch {
      // ignora erro de localStorage
    }
  }

  function persist() {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(capturedRuns.value.slice(0, 20)));
    } catch {
      // se estourar cota, mantém só os 6 mais recentes
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(capturedRuns.value.slice(0, 6)));
      } catch {
        // ignora
      }
    }
  }

  function saveCapturedRun(params: {
    label: string;
    report: ServerReport;
    summary?: RunSummary | null;
    planMeta?: CapturedRun['planMeta'];
  }): CapturedRun {
    loadFromStorage();
    const entry: CapturedRun = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label: params.label,
      servidor: params.report.servidor,
      capturedAt: new Date().toISOString(),
      planMeta: params.planMeta ?? null,
      summary: params.summary ?? null,
      report: params.report,
    };
    capturedRuns.value = [entry, ...capturedRuns.value];
    persist();
    return entry;
  }

  function removeCapturedRun(id: string) {
    capturedRuns.value = capturedRuns.value.filter((r) => r.id !== id);
    persist();
  }

  function clearCapturedRuns() {
    capturedRuns.value = [];
    persist();
  }

  async function loadDiskBenchmarks(force = false) {
    if (benchmarksLoaded.value && !force) return benchmarks.value;
    try {
      const res = await $fetch<{ scenarios: BenchmarkScenario[] }>('/api/benchmarks');
      benchmarks.value = res.scenarios ?? [];
      benchmarksLoaded.value = true;
    } catch {
      benchmarks.value = [];
    }
    return benchmarks.value;
  }

  return {
    capturedRuns,
    benchmarks,
    benchmarksLoaded,
    loadFromStorage,
    saveCapturedRun,
    removeCapturedRun,
    clearCapturedRuns,
    loadDiskBenchmarks,
  };
}
