import fs from 'node:fs';
import path from 'node:path';

export interface ResolvedOtelConfig {
  enabled: boolean;
  serviceName: string;
  tracesUrl: string;
  metricsUrl: string;
  headers: Record<string, string>;
  timeoutMillis: number;
  metricIntervalMillis: number;
}

let envLoaded = false;

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  const inlineCommentIdx = value.search(/\s+#/);
  if (inlineCommentIdx !== -1) {
    return value.slice(0, inlineCommentIdx).trim();
  }
  return value;
}

function parseEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const rawVal = line.slice(eqIdx + 1).trim();
    if (!key || process.env[key] !== undefined) continue;
    process.env[key] = stripWrappingQuotes(rawVal);
  }
}

export function loadDotEnvFiles(): void {
  if (envLoaded) return;
  envLoaded = true;
  const cwd = process.cwd();
  parseEnvFile(path.resolve(cwd, '.env'));
  parseEnvFile(path.resolve(cwd, '../.env'));
}

export function parseOtlpHeaders(rawHeaders: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!rawHeaders) return headers;

  for (const pair of rawHeaders.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    val = stripWrappingQuotes(val);
    try {
      val = decodeURIComponent(val);
    } catch {
      // Mantém valor original caso contenha '%' literal não codificado
    }
    if (key && val) {
      headers[key] = val;
    }
  }
  return headers;
}

export function resolveOtelConfig(defaultServiceName = 'cgnr-client-nuxt'): ResolvedOtelConfig {
  loadDotEnvFiles();

  const sdkDisabled = String(process.env.OTEL_SDK_DISABLED || '').trim().toLowerCase() === 'true';
  const serviceName = (process.env.OTEL_SERVICE_NAME || '').trim() || defaultServiceName;

  const baseEndpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim().replace(/\/$/, '');
  const rawTracesEndpoint = (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || '').trim();
  const rawMetricsEndpoint = (process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || '').trim();

  const tracesUrl = rawTracesEndpoint || (baseEndpoint ? `${baseEndpoint}/v1/traces` : '');
  const metricsUrl = rawMetricsEndpoint || (baseEndpoint ? `${baseEndpoint}/v1/metrics` : '');

  const headers = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);
  if (Object.keys(headers).length === 0) {
    const instanceId = (process.env.GRAFANA_CLOUD_INSTANCE_ID || '').trim();
    const apiToken = (process.env.GRAFANA_CLOUD_API_TOKEN || '').trim();
    const otlpToken = (process.env.OTEL_EXPORTER_OTLP_TOKEN || '').trim();

    if (instanceId && apiToken) {
      const encoded = Buffer.from(`${instanceId}:${apiToken}`).toString('base64');
      headers.Authorization = `Basic ${encoded}`;
    } else if (otlpToken) {
      headers.Authorization = /^(Basic|Bearer)\s+/i.test(otlpToken) ? otlpToken : `Basic ${otlpToken}`;
    }
  }

  const parsedTimeout = Number(process.env.OTEL_EXPORTER_OTLP_TIMEOUT);
  const timeoutMillis = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 10000;

  const parsedInterval = Number(process.env.OTEL_METRIC_EXPORT_INTERVAL);
  const metricIntervalMillis = Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 15000;

  const enabled = !sdkDisabled && Boolean(tracesUrl || metricsUrl);

  return {
    enabled,
    serviceName,
    tracesUrl,
    metricsUrl,
    headers,
    timeoutMillis,
    metricIntervalMillis,
  };
}
