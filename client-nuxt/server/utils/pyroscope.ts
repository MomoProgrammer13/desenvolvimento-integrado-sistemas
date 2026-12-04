import process from 'node:process';
import { pathToFileURL } from 'node:url';
import Pyroscope from '@pyroscope/nodejs';
import { time as pprofTime, encode as pprofEncode } from '@datadog/pprof';
import { loadDotEnvFiles } from './otelConfig';

interface ResolvedProfileConfig {
  enabled: boolean;
  appName: string;
  serverAddress: string;
  basicAuthUser: string;
  basicAuthPassword: string;
  authToken: string;
  tenantId: string;
  uploadRateMs: number;
  sampleIntervalUs: number;
  heapSamplingIntervalBytes: number;
  heapStackDepth: number;
  timeoutMs: number;
  debug: boolean;
}

const DEFAULT_FLUSH_INTERVAL_MS = 15000;
const DEFAULT_SAMPLE_INTERVAL_US = 10000;
const DEFAULT_HEAP_INTERVAL_BYTES = 524288;
const DEFAULT_HEAP_STACK_DEPTH = 64;
const DEFAULT_TIMEOUT_MS = 10000;

const V8_TO_PYROSCOPE_SAMPLE_NAMES: Record<string, string> = {
  objects: 'inuse_objects',
  sample: 'samples',
  space: 'inuse_space',
};

let activeCfg: ResolvedProfileConfig | null = null;
let usingNativeWall = false;
let fallbackWallActive = false;
let fallbackTimer: ReturnType<typeof setInterval> | null = null;
let fallbackWindowStart: Date | null = null;
let fallbackFlushing = false;

function resolveProfileConfig(defaultAppName = 'cgnr-client-nuxt'): ResolvedProfileConfig {
  loadDotEnvFiles();

  const disabled = String(process.env.PYROSCOPE_DISABLED || '').trim().toLowerCase() === 'true';
  const serverAddress = (process.env.PYROSCOPE_SERVER_ADDRESS || '').trim().replace(/\/$/, '');
  const appName =
    (process.env.PYROSCOPE_APPLICATION_NAME || '').trim() ||
    (process.env.OTEL_SERVICE_NAME || '').trim() ||
    defaultAppName;
  const basicAuthUser = (process.env.PYROSCOPE_BASIC_AUTH_USER || '').trim();
  const basicAuthPassword = (
    process.env.PYROSCOPE_BASIC_AUTH_PASSWORD ||
    process.env.GRAFANA_CLOUD_API_TOKEN ||
    ''
  ).trim();
  const authToken = (process.env.PYROSCOPE_AUTH_TOKEN || '').trim();
  const tenantId = (process.env.PYROSCOPE_TENANT_ID || '').trim();

  const parsedRate = Number(process.env.PYROSCOPE_UPLOAD_RATE_MS || process.env.PYROSCOPE_FLUSH_INTERVAL_MS);
  const uploadRateMs = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : DEFAULT_FLUSH_INTERVAL_MS;

  const parsedSample = Number(process.env.PYROSCOPE_SAMPLE_INTERVAL_US || process.env.PYROSCOPE_WALL_SAMPLING_INTERVAL_MICROS);
  const sampleIntervalUs =
    Number.isFinite(parsedSample) && parsedSample >= 100 ? parsedSample : DEFAULT_SAMPLE_INTERVAL_US;

  const parsedHeapInterval = Number(process.env.PYROSCOPE_HEAP_SAMPLING_INTERVAL_BYTES);
  const heapSamplingIntervalBytes =
    Number.isFinite(parsedHeapInterval) && parsedHeapInterval > 0
      ? parsedHeapInterval
      : DEFAULT_HEAP_INTERVAL_BYTES;

  const parsedHeapDepth = Number(process.env.PYROSCOPE_HEAP_STACK_DEPTH);
  const heapStackDepth =
    Number.isFinite(parsedHeapDepth) && parsedHeapDepth > 0 ? parsedHeapDepth : DEFAULT_HEAP_STACK_DEPTH;

  const parsedTimeout = Number(process.env.PYROSCOPE_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS;

  const debug = String(process.env.PYROSCOPE_DEBUG || '').trim().toLowerCase() === 'true';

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

function normalizePprofProfile(profile: any): any {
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

async function flushFallbackWall(restart: boolean): Promise<void> {
  if (!activeCfg?.enabled || !fallbackWallActive || fallbackFlushing || !pprofTime.isStarted()) return;
  fallbackFlushing = true;
  const cfg = activeCfg;
  const startedAt = fallbackWindowStart || new Date(Date.now() - cfg.uploadRateMs);
  const stoppedAt = new Date();
  fallbackWindowStart = stoppedAt;

  try {
    const rawProfile = pprofTime.stop(restart);
    if (!restart) fallbackWallActive = false;
    if (!rawProfile || !rawProfile.sample?.length) return;

    const encoded = await pprofEncode(normalizePprofProfile(rawProfile));
    const body = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    const fromSec = Math.floor(startedAt.getTime() / 1000);
    const untilSec = Math.max(fromSec + 1, Math.floor(stoppedAt.getTime() / 1000));
    const sampleRate = Math.ceil(1_000_000 / cfg.sampleIntervalUs);
    const name = `${cfg.appName}{otel.scope.name=com.grafana.pyroscope/nodejs,process.runtime.name=nodejs,process.runtime.version=${process.versions.node},language=nodejs,runtime=nitro}`;

    const url = new URL(`${cfg.serverAddress}/ingest`);
    url.searchParams.append('format', 'pprof');
    url.searchParams.append('from', String(fromSec));
    url.searchParams.append('name', name);
    url.searchParams.append('spyName', 'nodespy');
    url.searchParams.append('until', String(untilSec));
    url.searchParams.append('sampleRate', String(sampleRate));

    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
    if (cfg.authToken) {
      headers.authorization = /^(Basic|Bearer)\s+/i.test(cfg.authToken)
        ? cfg.authToken
        : `Bearer ${cfg.authToken}`;
    } else if (cfg.basicAuthUser && cfg.basicAuthPassword) {
      headers.authorization = `Basic ${Buffer.from(`${cfg.basicAuthUser}:${cfg.basicAuthPassword}`).toString('base64')}`;
    }
    if (cfg.tenantId) headers['X-Scope-OrgID'] = cfg.tenantId;

    await fetch(url.toString(), {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err: any) {
    if (cfg.debug) console.warn(`[pyroscope-nuxt] wall flush failed: ${err?.message || err}`);
  } finally {
    fallbackFlushing = false;
  }
}

export function initNitroProfiling(defaultAppName = 'cgnr-client-nuxt'): boolean {
  const cfg = resolveProfileConfig(defaultAppName);
  if (!cfg.enabled || activeCfg) return false;
  activeCfg = cfg;
  fallbackWindowStart = new Date();

  Pyroscope.init({
    serverAddress: cfg.serverAddress,
    appName: cfg.appName,
    basicAuthUser: cfg.basicAuthUser || undefined,
    basicAuthPassword: cfg.basicAuthPassword || undefined,
    authToken: cfg.authToken || undefined,
    tenantID: cfg.tenantId || undefined,
    flushIntervalMs: cfg.uploadRateMs,
    tags: { language: 'nodejs', runtime: 'nitro' },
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

  Pyroscope.startHeapProfiling();
  try {
    Pyroscope.startWallProfiling();
    usingNativeWall = true;
    fallbackWallActive = false;
  } catch {
    usingNativeWall = false;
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
    fallbackTimer = setInterval(() => {
      void flushFallbackWall(true);
    }, cfg.uploadRateMs);
    fallbackTimer.unref?.();
  }
  return true;
}

export async function shutdownNitroProfiling(): Promise<void> {
  if (fallbackTimer) {
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
  if (activeCfg?.enabled) {
    await flushFallbackWall(false).catch(() => {});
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
  activeCfg = null;
  usingNativeWall = false;
  fallbackWallActive = false;
  fallbackFlushing = false;
  fallbackWindowStart = null;
}
