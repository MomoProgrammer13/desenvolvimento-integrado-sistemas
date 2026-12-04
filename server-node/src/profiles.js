// Continuous Profiling para Node.js seguindo a documentação oficial do Grafana Pyroscope:
// https://grafana.com/docs/pyroscope/latest/configure-client/language-sdks/nodejs/
//
// Usa o SDK oficial `@pyroscope/nodejs` (enviando binários `format=pprof` com `spyName=nodespy`).
// Em Linux/macOS utiliza `Pyroscope.start()` completo (wall + CPU time + heap + wrapWithLabels).
// No Windows, onde o `WallProfiler` do `@datadog/pprof` não suporta `withContexts: true`,
// mantém `Pyroscope.startHeapProfiling()` oficial e ativa o profiler de tempo do próprio
// `@datadog/pprof` (`withContexts: false`), enviando pprof binário idêntico ao `PyroscopeApiExporter`.
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import Pyroscope from '@pyroscope/nodejs';
import { time as pprofTime, encode as pprofEncode } from '@datadog/pprof';

const DEFAULT_FLUSH_INTERVAL_MS = 15000;
const DEFAULT_SAMPLE_INTERVAL_US = 10000; // 10 ms = 100 Hz
const DEFAULT_HEAP_INTERVAL_BYTES = 524288; // 512 KiB (padrão oficial)
const DEFAULT_HEAP_STACK_DEPTH = 64;
const DEFAULT_TIMEOUT_MS = 10000;
const WORKER_COLLECT_TIMEOUT_MS = 3000;

const V8_TO_PYROSCOPE_SAMPLE_NAMES = {
  objects: 'inuse_objects',
  sample: 'samples',
  space: 'inuse_space',
};

let activeConfig = null;
let baseTags = {};
let usingNativeWall = false;
let fallbackWallActive = false;
let fallbackTimer = null;
let fallbackWindowStart = null;
let fallbackFlushing = false;
const workerCollectors = new Set();

export function sanitizeTagKey(key) {
  const cleaned = String(key || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
  return cleaned || 'tag';
}

// Formato oficial do PyroscopeApiExporter: `appName{k1=v1,k2=v2}` (SEM aspas nos valores).
export function formatPyroscopeName(appName, tags = {}) {
  const defaultMeta = {
    'otel.scope.name': 'com.grafana.pyroscope/nodejs',
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.versions.node,
  };
  const merged = { ...defaultMeta, ...tags };
  const entries = Object.entries(merged)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${sanitizeTagKey(k)}=${String(v).trim().replace(/[,{}\s]/g, '_')}`);
  return entries.length > 0 ? `${appName}{${entries.join(',')}}` : appName;
}

export function resolveProfileConfig(env = process.env, defaultAppName = 'cgnr-server-node') {
  const disabled = String(env.PYROSCOPE_DISABLED || '').trim().toLowerCase() === 'true';
  const serverAddress = (env.PYROSCOPE_SERVER_ADDRESS || '').trim().replace(/\/$/, '');
  const appName =
    (env.PYROSCOPE_APPLICATION_NAME || '').trim() ||
    (env.OTEL_SERVICE_NAME || '').trim() ||
    defaultAppName;

  const basicAuthUser = (env.PYROSCOPE_BASIC_AUTH_USER || '').trim();
  const basicAuthPassword = (env.PYROSCOPE_BASIC_AUTH_PASSWORD || env.GRAFANA_CLOUD_API_TOKEN || '').trim();
  const authToken = (env.PYROSCOPE_AUTH_TOKEN || '').trim();
  const tenantId = (env.PYROSCOPE_TENANT_ID || '').trim();

  const parsedRate = Number(env.PYROSCOPE_UPLOAD_RATE_MS || env.PYROSCOPE_FLUSH_INTERVAL_MS);
  const uploadRateMs = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : DEFAULT_FLUSH_INTERVAL_MS;

  const parsedSample = Number(env.PYROSCOPE_SAMPLE_INTERVAL_US || env.PYROSCOPE_WALL_SAMPLING_INTERVAL_MICROS);
  const sampleIntervalUs =
    Number.isFinite(parsedSample) && parsedSample >= 100 ? parsedSample : DEFAULT_SAMPLE_INTERVAL_US;

  const parsedHeapInterval = Number(env.PYROSCOPE_HEAP_SAMPLING_INTERVAL_BYTES);
  const heapSamplingIntervalBytes =
    Number.isFinite(parsedHeapInterval) && parsedHeapInterval > 0
      ? parsedHeapInterval
      : DEFAULT_HEAP_INTERVAL_BYTES;

  const parsedHeapDepth = Number(env.PYROSCOPE_HEAP_STACK_DEPTH);
  const heapStackDepth =
    Number.isFinite(parsedHeapDepth) && parsedHeapDepth > 0 ? parsedHeapDepth : DEFAULT_HEAP_STACK_DEPTH;

  const parsedTimeout = Number(env.PYROSCOPE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

  const debug = String(env.PYROSCOPE_DEBUG || '').trim().toLowerCase() === 'true';

  return {
    enabled: !disabled && Boolean(serverAddress),
    appName,
    serverAddress,
    basicAuthUser,
    basicAuthPassword,
    authToken,
    tenantId,
    uploadRateMs,
    sampleIntervalUs,
    heapSamplingIntervalBytes,
    heapStackDepth,
    timeoutMs,
    debug,
  };
}

// Normaliza nomes de sampleType e caminhos relativos ao CWD exatamente como `@pyroscope/nodejs`.
export function normalizePprofProfile(profile) {
  if (!profile) return profile;
  for (const vt of profile.sampleType || []) {
    const unitStr = profile.stringTable.strings[Number(vt.unit)];
    if (unitStr in V8_TO_PYROSCOPE_SAMPLE_NAMES) {
      vt.unit = profile.stringTable.dedup(V8_TO_PYROSCOPE_SAMPLE_NAMES[unitStr]);
    }
    const typeStr = profile.stringTable.strings[Number(vt.type)];
    if (typeStr in V8_TO_PYROSCOPE_SAMPLE_NAMES) {
      vt.type = profile.stringTable.dedup(V8_TO_PYROSCOPE_SAMPLE_NAMES[typeStr]);
    }
  }
  const cwd = process.cwd();
  const cwdUrlPath = pathToFileURL(cwd).pathname;
  const cwdDecodedPath = decodeURIComponent(cwdUrlPath);
  for (const location of profile.location || []) {
    for (const line of location.line || []) {
      const fn = profile.function?.[Number(line.functionId) - 1];
      if (!fn) continue;
      const fnName = profile.stringTable.strings[Number(fn.name)] || '';
      if (!fnName.includes(':') || fnName.startsWith('(anonymous')) {
        const fileName = profile.stringTable.strings[Number(fn.filename)] || '';
        const displayPath = fileName
          .replace(cwd, '.')
          .replace(cwdUrlPath, '.')
          .replace(cwdDecodedPath, '.');
        fn.name = profile.stringTable.dedup(`${displayPath}:${fnName}:${line.line}`);
      }
    }
  }
  return profile;
}

export function buildIngestHeaders(cfg) {
  const headers = { 'content-type': 'application/octet-stream' };
  if (cfg.authToken) {
    headers.authorization = /^(Basic|Bearer)\s+/i.test(cfg.authToken)
      ? cfg.authToken
      : `Bearer ${cfg.authToken}`;
  } else if (cfg.basicAuthUser && cfg.basicAuthPassword) {
    headers.authorization = `Basic ${Buffer.from(`${cfg.basicAuthUser}:${cfg.basicAuthPassword}`).toString('base64')}`;
  }
  if (cfg.tenantId) {
    headers['X-Scope-OrgID'] = cfg.tenantId;
  }
  return headers;
}

export async function pushPprofBuffer(cfg, { buffer, startedAt, stoppedAt, tags = {}, sampleRate }) {
  if (!cfg?.enabled || !buffer || buffer.byteLength === 0) return false;
  const fromSec = Math.floor(startedAt.getTime() / 1000);
  const untilSec = Math.max(fromSec + 1, Math.floor(stoppedAt.getTime() / 1000));
  const url = new URL(`${cfg.serverAddress}/ingest`);
  url.searchParams.append('format', 'pprof');
  url.searchParams.append('from', String(fromSec));
  url.searchParams.append('name', formatPyroscopeName(cfg.appName, tags));
  url.searchParams.append('spyName', 'nodespy');
  url.searchParams.append('until', String(untilSec));
  if (sampleRate !== undefined) {
    url.searchParams.append('sampleRate', String(sampleRate));
  }

  try {
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: buildIngestHeaders(cfg),
      body: buffer,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res.ok && cfg.debug) {
      const text = await res.text().catch(() => '');
      console.warn(`[pyroscope] ingest ${res.status}: ${text}`);
    }
    return res.ok;
  } catch (err) {
    if (cfg.debug) {
      console.warn(`[pyroscope] ingest failed: ${err?.message || err}`);
    }
    return false;
  }
}

export function registerWorkerCollector(collectorFn) {
  workerCollectors.add(collectorFn);
}

export function unregisterWorkerCollector(collectorFn) {
  workerCollectors.delete(collectorFn);
}

export function isProfilingEnabled() {
  return Boolean(activeConfig?.enabled);
}

export function getProfileSampleIntervalUs() {
  return activeConfig?.sampleIntervalUs || DEFAULT_SAMPLE_INTERVAL_US;
}

export function getProfileUploadRateMs() {
  return activeConfig?.uploadRateMs || DEFAULT_FLUSH_INTERVAL_MS;
}

export function wrapWithProfileLabels(labels, fn) {
  if (!usingNativeWall) return fn();
  let result;
  Pyroscope.wrapWithLabels(labels, () => {
    result = fn();
  });
  return result;
}

async function flushWorkerProfiles(cfg, startedAt, stoppedAt) {
  if (workerCollectors.size === 0) return;
  const sampleRate = Math.ceil(1_000_000 / cfg.sampleIntervalUs);
  const pushes = [];
  for (const collector of Array.from(workerCollectors)) {
    try {
      const buffers = await Promise.race([
        collector(),
        new Promise((resolve) => setTimeout(() => resolve([]), WORKER_COLLECT_TIMEOUT_MS).unref()),
      ]);
      if (!Array.isArray(buffers)) continue;
      for (const item of buffers) {
        if (!item?.buffer || item.buffer.byteLength === 0) continue;
        pushes.push(
          pushPprofBuffer(cfg, {
            buffer: item.buffer,
            startedAt,
            stoppedAt,
            tags: { ...baseTags, thread: 'worker' },
            sampleRate,
          }),
        );
      }
    } catch {
      // Worker pode estar encerrando durante shutdown.
    }
  }
  await Promise.all(pushes);
}

export async function flushProfiles({ restart = true } = {}) {
  if (!activeConfig?.enabled || fallbackFlushing) return;
  fallbackFlushing = true;
  const cfg = activeConfig;
  const startedAt = fallbackWindowStart || new Date(Date.now() - cfg.uploadRateMs);
  const stoppedAt = new Date();
  fallbackWindowStart = stoppedAt;
  const sampleRate = Math.ceil(1_000_000 / cfg.sampleIntervalUs);

  try {
    const tasks = [];
    if (fallbackWallActive && pprofTime.isStarted()) {
      const rawProfile = pprofTime.stop(restart);
      if (!restart) fallbackWallActive = false;
      if (rawProfile && rawProfile.sample?.length > 0) {
        const encoded = await pprofEncode(normalizePprofProfile(rawProfile));
        tasks.push(
          pushPprofBuffer(cfg, {
            buffer: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
            startedAt,
            stoppedAt,
            tags: { ...baseTags, thread: 'main' },
            sampleRate,
          }),
        );
      }
    }
    tasks.push(flushWorkerProfiles(cfg, startedAt, stoppedAt));
    await Promise.all(tasks);
  } catch (err) {
    if (cfg.debug) {
      console.warn(`[pyroscope] flush failed: ${err?.message || err}`);
    }
  } finally {
    fallbackFlushing = false;
  }
}

export function initProfiling(defaultAppName = 'cgnr-server-node', extraTags = {}) {
  const cfg = resolveProfileConfig(process.env, defaultAppName);
  if (!cfg.enabled) {
    activeConfig = null;
    return false;
  }
  if (activeConfig) return true;

  activeConfig = cfg;
  baseTags = { language: 'nodejs', runtime: 'interpreted', ...extraTags };
  fallbackWindowStart = new Date();

  if (cfg.debug) {
    Pyroscope.setLogger({
      debug: (...a) => console.debug('[pyroscope]', ...a),
      info: (...a) => console.info('[pyroscope]', ...a),
      warn: (...a) => console.warn('[pyroscope]', ...a),
      error: (...a) => console.error('[pyroscope]', ...a),
    });
  }

  // Inicialização oficial conforme documentação do @pyroscope/nodejs:
  Pyroscope.init({
    serverAddress: cfg.serverAddress,
    appName: cfg.appName,
    basicAuthUser: cfg.basicAuthUser || undefined,
    basicAuthPassword: cfg.basicAuthPassword || undefined,
    authToken: cfg.authToken || undefined,
    tenantID: cfg.tenantId || undefined,
    flushIntervalMs: cfg.uploadRateMs,
    tags: { ...baseTags, thread: 'main' },
    wall: {
      collectCpuTime: true,
      samplingDurationMs: cfg.uploadRateMs,
      samplingIntervalMicros: cfg.sampleIntervalUs,
    },
    heap: {
      samplingIntervalBytes: cfg.heapSamplingIntervalBytes,
      stackDepth: cfg.heapStackDepth,
    },
  });

  // Heap profiler oficial do @pyroscope/nodejs funciona em Linux, macOS e Windows.
  Pyroscope.startHeapProfiling();

  // Wall/CPU profiler oficial: tenta primeiro o nativo do @pyroscope/nodejs (Linux/macOS);
  // no Windows (@datadog/pprof sem suporte a contexts), usa pprofTime sem contexts mantendo
  // o mesmo formato binário `format=pprof` do SDK oficial.
  try {
    Pyroscope.startWallProfiling();
    usingNativeWall = true;
    fallbackWallActive = false;
  } catch (err) {
    usingNativeWall = false;
    if (cfg.debug) {
      console.warn(`[pyroscope] native wall contexts unavailable (${err?.message || err}); using @datadog/pprof wall pprof mode`);
    }
    if (!pprofTime.isStarted()) {
      pprofTime.start({
        durationMillis: cfg.uploadRateMs,
        intervalMicros: cfg.sampleIntervalUs,
        withContexts: false,
        workaroundV8Bug: true,
        collectCpuTime: false,
      });
    }
    fallbackWallActive = true;
  }

  // Timer para o fallback Windows (main thread) e coleta dos worker_threads do GemvPool.
  fallbackTimer = setInterval(() => {
    void flushProfiles({ restart: true });
  }, cfg.uploadRateMs);
  fallbackTimer.unref();

  return true;
}

export async function shutdownProfiling() {
  if (fallbackTimer) {
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  if (activeConfig?.enabled) {
    await flushProfiles({ restart: false }).catch(() => {});
    if (usingNativeWall) {
      await Pyroscope.stop().catch(() => {});
    } else {
      await Pyroscope.stopHeapProfiling().catch(() => {});
    }
  }
  if (pprofTime.isStarted()) {
    try {
      pprofTime.stop(false);
    } catch {
      // ignore
    }
  }
  activeConfig = null;
  usingNativeWall = false;
  fallbackWallActive = false;
  fallbackFlushing = false;
  fallbackWindowStart = null;
}
