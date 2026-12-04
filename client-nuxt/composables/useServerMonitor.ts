import type { ServerReport, ServerStatus } from '~/utils/cgnr';

const MAX_LIVE_SAMPLES = 360;

export function useServerMonitor() {
  const config = useRuntimeConfig();
  const serverUrl = useState<string>('server-url', () => config.public.defaultGoUrl as string);
  const status = useState<ServerStatus | null>('server-status', () => null);
  const online = useState<boolean>('server-online', () => false);
  const checking = useState<boolean>('server-checking', () => false);
  const lastError = useState<string | null>('server-error', () => null);
  const pingMs = useState<number | null>('server-ping', () => null);

  // Buffer rolante de telemetria em tempo real para o painel estilo Grafana: [tempo_s, cpu_pct, rss_mb, fila]
  const liveSamples = useState<[number, number, number, number][]>('server-live-samples', () => []);
  const liveStartMs = useState<number>('server-live-start', () => 0);
  const lastTargetKey = useState<string>('server-last-target', () => '');

  let timer: ReturnType<typeof setInterval> | null = null;

  const cleanUrl = () => serverUrl.value.trim().replace(/\/$/, '');

  function clearLiveSamples() {
    liveSamples.value = [];
    liveStartMs.value = performance.now();
  }

  const livePeakCpu = computed(() =>
    liveSamples.value.reduce((m, s) => Math.max(m, s[1]), status.value?.cpu_pct ?? 0),
  );
  const livePeakRss = computed(() =>
    liveSamples.value.reduce((m, s) => Math.max(m, s[2]), status.value?.rss_mb ?? 0),
  );
  const livePeakQueue = computed(() =>
    liveSamples.value.reduce((m, s) => Math.max(m, s[3]), status.value?.fila ?? 0),
  );

  async function refreshStatus(): Promise<ServerStatus | null> {
    const base = cleanUrl();
    if (!base) return null;

    if (lastTargetKey.value && lastTargetKey.value !== base) {
      clearLiveSamples();
    }
    lastTargetKey.value = base;

    checking.value = true;
    const t0 = performance.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${base}/status`, { signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as ServerStatus;
      status.value = data;
      online.value = true;
      lastError.value = null;
      pingMs.value = Math.round(performance.now() - t0);

      const now = performance.now();
      if (!liveStartMs.value) liveStartMs.value = now;
      const tSec = Math.round(((now - liveStartMs.value) / 1000) * 100) / 100;
      const next: [number, number, number, number][] = [
        ...liveSamples.value,
        [tSec, Math.round(data.cpu_pct * 100) / 100, Math.round(data.rss_mb * 10) / 10, data.fila],
      ];
      liveSamples.value =
        next.length > MAX_LIVE_SAMPLES ? next.slice(next.length - MAX_LIVE_SAMPLES) : next;

      return data;
    } catch (err: any) {
      online.value = false;
      status.value = null;
      pingMs.value = null;
      lastError.value =
        err?.name === 'AbortError' ? 'Timeout ao conectar' : (err?.message ?? 'Servidor inacessível');
      return null;
    } finally {
      checking.value = false;
    }
  }

  async function fetchReport(customBase?: string): Promise<ServerReport> {
    const base = (customBase ?? cleanUrl()).replace(/\/$/, '');
    const res = await fetch(`${base}/relatorio`);
    if (!res.ok) throw new Error(`Erro ao obter /relatorio (HTTP ${res.status})`);
    return (await res.json()) as ServerReport;
  }

  async function resetServer(customBase?: string): Promise<void> {
    const base = (customBase ?? cleanUrl()).replace(/\/$/, '');
    const res = await fetch(`${base}/reset`, { method: 'POST' });
    if (!res.ok) throw new Error(`Erro ao resetar servidor (HTTP ${res.status})`);
    clearLiveSamples();
    await refreshStatus();
  }

  function startPolling(intervalMs = 1000) {
    stopPolling();
    refreshStatus();
    timer = setInterval(() => {
      refreshStatus();
    }, intervalMs);
  }

  function stopPolling() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    serverUrl,
    status,
    online,
    checking,
    lastError,
    pingMs,
    liveSamples,
    livePeakCpu,
    livePeakRss,
    livePeakQueue,
    cleanUrl,
    clearLiveSamples,
    refreshStatus,
    fetchReport,
    resetServer,
    startPolling,
    stopPolling,
  };
}
