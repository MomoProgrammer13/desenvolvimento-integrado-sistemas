import { context, metrics, propagation, SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Resource } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { resolveOtelConfig } from '../utils/otelConfig';
import { initNitroProfiling, shutdownNitroProfiling } from '../utils/pyroscope';

const SPAN_SYM = Symbol('otel-nitro-span');
const START_SYM = Symbol('otel-nitro-start');
const ROUTE_SYM = Symbol('otel-nitro-route');

const KNOWN_PAGE_AND_API_ROUTES = new Set([
  '/',
  '/individual',
  '/comparativo',
  '/api/signals',
  '/api/benchmarks',
  '/api/plans',
]);

function normalizeHttpRoute(rawPath: string): string {
  const withoutQuery = (rawPath || '/').split('?')[0] || '/';
  const normalized =
    withoutQuery.length > 1 && withoutQuery.endsWith('/') ? withoutQuery.slice(0, -1) : withoutQuery;
  if (normalized.startsWith('/api/signals/')) return '/api/signals/:file';
  if (normalized.startsWith('/api/benchmarks/')) return '/api/benchmarks/:id';
  if (normalized.startsWith('/api/plans/')) return '/api/plans/:name';
  if (KNOWN_PAGE_AND_API_ROUTES.has(normalized)) return normalized;
  return '/other';
}

export default defineNitroPlugin((nitroApp) => {
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );

  let tracerProvider: BasicTracerProvider | null = null;
  let meterProvider: MeterProvider | null = null;

  const cfg = resolveOtelConfig('cgnr-client-nuxt');
  initNitroProfiling(cfg.serviceName);
  if (cfg.enabled) {
    const resource = Resource.default().merge(
      new Resource({
        [ATTR_SERVICE_NAME]: cfg.serviceName,
        [ATTR_SERVICE_VERSION]: '1.0.0',
        'cgnr.language': 'nodejs',
        'cgnr.runtime': 'nitro',
      }),
    );

    if (cfg.tracesUrl) {
      tracerProvider = new BasicTracerProvider({
        resource,
        spanProcessors: [
          new BatchSpanProcessor(
            new OTLPTraceExporter({
              url: cfg.tracesUrl,
              headers: cfg.headers,
              timeoutMillis: cfg.timeoutMillis,
            }),
            { scheduledDelayMillis: 2000 },
          ),
        ],
      });
      tracerProvider.register();
    }

    if (cfg.metricsUrl) {
      meterProvider = new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({
              url: cfg.metricsUrl,
              headers: cfg.headers,
              timeoutMillis: cfg.timeoutMillis,
            }),
            exportIntervalMillis: cfg.metricIntervalMillis,
          }),
        ],
      });
      metrics.setGlobalMeterProvider(meterProvider);
    }
  }

  const tracer = trace.getTracer('cgnr-client-nuxt', '1.0.0');
  const meter = metrics.getMeter('cgnr-client-nuxt', '1.0.0');
  const reqCounter = meter.createCounter('cgnr.nuxt.http.requests', {
    description: 'Requisições HTTP tratadas pelo servidor Nitro do Nuxt',
  });
  const reqDuration = meter.createHistogram('cgnr.nuxt.http.duration', {
    description: 'Duração das rotas HTTP no servidor Nitro',
    unit: 'ms',
  });

  nitroApp.hooks.hook('request', (event) => {
    const urlPath = event.path || '/';
    // Não cria spans para o próprio endpoint de ingestão OTLP nem para assets estáticos
    if (urlPath.startsWith('/api/otel/') || urlPath.startsWith('/_nuxt/')) return;

    const method = event.method || 'GET';
    const rawPath = urlPath.split('?')[0] || '/';
    const httpRoute = normalizeHttpRoute(rawPath);
    const carrier = event.node?.req?.headers ?? Object.fromEntries(event.headers.entries());
    const parentCtx = propagation.extract(context.active(), carrier);
    const span = tracer.startSpan(
      `${method} ${httpRoute}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': method,
          'http.route': httpRoute,
          'url.path': rawPath,
        },
      },
      parentCtx,
    );

    (event.context as any)[SPAN_SYM] = span;
    (event.context as any)[START_SYM] = performance.now();
    (event.context as any)[ROUTE_SYM] = httpRoute;
  });

  nitroApp.hooks.hook('afterResponse', (event) => {
    const span = (event.context as any)[SPAN_SYM] as Span | undefined;
    const t0 = (event.context as any)[START_SYM] as number | undefined;
    if (!span) return;

    const status = event.node.res.statusCode || 200;
    const httpRoute = ((event.context as any)[ROUTE_SYM] as string | undefined) ?? normalizeHttpRoute(event.path || '/');
    const method = event.method || 'GET';

    span.setAttribute('http.response.status_code', status);
    if (status >= 500) {
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
    delete (event.context as any)[SPAN_SYM];
    delete (event.context as any)[START_SYM];
    delete (event.context as any)[ROUTE_SYM];

    const attrs = { 'http.request.method': method, 'http.route': httpRoute, 'http.response.status_code': status };
    reqCounter.add(1, attrs);
    if (t0 !== undefined) {
      reqDuration.record(performance.now() - t0, attrs);
    }
  });

  nitroApp.hooks.hook('error', (err, { event }) => {
    const span = event ? ((event.context as any)[SPAN_SYM] as Span | undefined) : undefined;
    if (!span) return;
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
    span.end();
    delete (event!.context as any)[SPAN_SYM];
    delete (event!.context as any)[START_SYM];
    delete (event!.context as any)[ROUTE_SYM];
  });

  nitroApp.hooks.hook('close', async () => {
    await Promise.all([
      shutdownNitroProfiling().catch(() => {}),
      tracerProvider?.shutdown().catch(() => {}),
      meterProvider?.shutdown().catch(() => {}),
    ]);
  });
});
