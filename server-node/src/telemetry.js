// Configuração de OpenTelemetry (Traces + Métricas OTLP/HTTP e propagação W3C)
// para o servidor Node.js, alinhada ao contrato semântico do servidor Go.
import fs from 'node:fs';
import path from 'node:path';
import { metrics, propagation, trace } from '@opentelemetry/api';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { initProfiling, shutdownProfiling } from './profiles.js';

let tracerProvider = null;
let meterProvider = null;
let initialized = false;

export function loadDotEnv(paths = [path.resolve('.env'), path.resolve('..', '.env')], targetEnv = process.env) {
  for (const filePath of paths) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('export ')) line = line.slice(7).trim();
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!key || targetEnv[key] !== undefined) continue;
      let val = line.slice(eq + 1).trim();
      const quoted =
        val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")));
      if (quoted) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, '').trim();
      }
      targetEnv[key] = val;
    }
  }
}

export function parseOtlpHeaders(rawHeaders) {
  const headers = {};
  if (!rawHeaders) return headers;
  for (const part of String(rawHeaders).split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const rawVal = entry.slice(eq + 1).trim();
    if (!key) continue;
    let val = rawVal;
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      val = rawVal;
    }
    headers[key] = val;
  }
  return headers;
}

export function resolveOtelConfig(env = process.env) {
  const disabled = String(env.OTEL_SDK_DISABLED).toLowerCase() === 'true';
  const baseEndpoint = (env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim().replace(/\/$/, '');
  const tracesUrl = (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || '').trim() || (baseEndpoint ? `${baseEndpoint}/v1/traces` : '');
  const metricsUrl = (env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || '').trim() || (baseEndpoint ? `${baseEndpoint}/v1/metrics` : '');

  const headers = parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
  if (Object.keys(headers).length === 0) {
    const instanceId = (env.GRAFANA_CLOUD_INSTANCE_ID || '').trim();
    const apiToken = (env.GRAFANA_CLOUD_API_TOKEN || '').trim();
    const otlpToken = (env.OTEL_EXPORTER_OTLP_TOKEN || '').trim();
    if (instanceId && apiToken) {
      headers.Authorization = `Basic ${Buffer.from(`${instanceId}:${apiToken}`).toString('base64')}`;
    } else if (otlpToken) {
      headers.Authorization =
        otlpToken.startsWith('Basic ') || otlpToken.startsWith('Bearer ')
          ? otlpToken
          : `Basic ${otlpToken}`;
    }
  }

  const timeoutMillis = Number(env.OTEL_EXPORTER_OTLP_TIMEOUT) || 10000;
  const exportIntervalMillis = Number(env.OTEL_METRIC_EXPORT_INTERVAL) || 15000;

  return {
    disabled,
    tracesUrl,
    metricsUrl,
    headers,
    timeoutMillis,
    exportIntervalMillis,
  };
}

export function initTelemetry(defaultServiceName = 'cgnr-server-node') {
  if (initialized) return;
  initialized = true;

  loadDotEnv();
  initProfiling(defaultServiceName);

  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );

  const cfg = resolveOtelConfig(process.env);
  if (cfg.disabled || (!cfg.tracesUrl && !cfg.metricsUrl)) {
    return;
  }

  const serviceName = process.env.OTEL_SERVICE_NAME || defaultServiceName;
  const resource = Resource.default().merge(
    new Resource({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: '1.0.0',
      'cgnr.language': 'nodejs',
      'cgnr.runtime': 'interpreted',
    }),
  );

  if (cfg.tracesUrl) {
    const traceExporter = new OTLPTraceExporter({
      url: cfg.tracesUrl,
      headers: cfg.headers,
      timeoutMillis: cfg.timeoutMillis,
    });
    tracerProvider = new NodeTracerProvider({
      resource,
      spanProcessors: [new BatchSpanProcessor(traceExporter, { scheduledDelayMillis: 2000 })],
    });
    tracerProvider.register();
  }

  if (cfg.metricsUrl) {
    const metricExporter = new OTLPMetricExporter({
      url: cfg.metricsUrl,
      headers: cfg.headers,
      timeoutMillis: cfg.timeoutMillis,
    });
    meterProvider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: metricExporter,
          exportIntervalMillis: cfg.exportIntervalMillis,
        }),
      ],
    });
    metrics.setGlobalMeterProvider(meterProvider);
  }
}

export function getTracer(name = 'cgnr-server-node') {
  return trace.getTracer(name, '1.0.0');
}

export function getMeter(name = 'cgnr-server-node') {
  return metrics.getMeter(name, '1.0.0');
}

export async function shutdownTelemetry() {
  const tasks = [shutdownProfiling().catch(() => {})];
  if (tracerProvider) tasks.push(tracerProvider.shutdown().catch(() => {}));
  if (meterProvider) tasks.push(meterProvider.shutdown().catch(() => {}));
  await Promise.all(tasks);
  tracerProvider = null;
  meterProvider = null;
  initialized = false;
}
