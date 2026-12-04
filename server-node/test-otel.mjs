import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { Resource } from '@opentelemetry/resources';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { ReconstructionServer } from './src/server.js';
import { getTracer, initTelemetry, loadDotEnv, resolveOtelConfig, shutdownTelemetry } from './src/telemetry.js';
import {
  getTracer as getLoadtestTracer,
  initOtel,
  injectTraceHeaders,
  loadDotEnv as loadLoadtestDotEnv,
  resolveOtelConfig as resolveLoadtestOtelConfig,
  shutdownOtel,
} from '../loadtest/otel.js';

const unhandled = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

function resetGlobals() {
  trace.disable();
  metrics.disable();
  propagation.disable();
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function makeSyntheticCSR(rows = 27904, cols = 900) {
  const nnz = Math.min(rows, cols);
  const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
  const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
  const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));
  for (let i = 0; i < rows; i++) {
    if (i < nnz) {
      colIdx[i] = i;
      vals[i] = 1;
      rowPtr[i + 1] = i + 1;
    } else {
      rowPtr[i + 1] = nnz;
    }
  }
  return { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };
}

function request(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// 1. Resource.default().merge(...) emits telemetry.sdk.* attributes
{
  const merged = Resource.default().merge(
    new Resource({
      [ATTR_SERVICE_NAME]: 'cgnr-test',
      'cgnr.language': 'nodejs',
    }),
  );
  assert.ok(merged.attributes['telemetry.sdk.name'], 'telemetry.sdk.name missing');
  assert.equal(merged.attributes['telemetry.sdk.language'], 'nodejs');
  assert.ok(merged.attributes['telemetry.sdk.version'], 'telemetry.sdk.version missing');
  assert.equal(merged.attributes[ATTR_SERVICE_NAME], 'cgnr-test');
}

// 2. .env loader & Grafana Cloud header resolution (server-node and loadtest)
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgnr-otel-env-'));
  const envFile = path.join(tmpDir, '.env');
  fs.writeFileSync(
    envFile,
    [
      '# comment',
      'OTEL_EXPORTER_OTLP_ENDPOINT="https://otlp-gateway-test.grafana.net/otlp"',
      "OTEL_EXPORTER_OTLP_HEADERS='Authorization=Basic%20dXNlcjpwYXNz'",
      'ALREADY_SET=from_file',
    ].join('\n'),
  );
  try {
    const targetA = { ALREADY_SET: 'preset' };
    loadDotEnv([envFile], targetA);
    assert.equal(targetA.ALREADY_SET, 'preset');
    assert.equal(targetA.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://otlp-gateway-test.grafana.net/otlp');
    assert.equal(targetA.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Basic%20dXNlcjpwYXNz');

    const targetB = {};
    loadLoadtestDotEnv([envFile], targetB);
    assert.equal(targetB.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://otlp-gateway-test.grafana.net/otlp');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  for (const resolver of [resolveOtelConfig, resolveLoadtestOtelConfig]) {
    // Missing endpoint
    const emptyCfg = resolver({});
    assert.equal(emptyCfg.tracesUrl, '');
    assert.equal(emptyCfg.timeoutMillis, 10000);

    // Basic%20 encoded header
    const pctCfg = resolver({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp/',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic%20YWJjMTIz==',
    });
    assert.equal(pctCfg.tracesUrl, 'https://otlp-gateway-test.grafana.net/otlp/v1/traces');
    assert.equal(pctCfg.headers.Authorization, 'Basic YWJjMTIz==');

    // Literal Basic space header
    const spCfg = resolver({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic YWJjMTIz==',
    });
    assert.equal(spCfg.headers.Authorization, 'Basic YWJjMTIz==');

    // GRAFANA_CLOUD_INSTANCE_ID + GRAFANA_CLOUD_API_TOKEN fallback
    const gcCfg = resolver({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp',
      GRAFANA_CLOUD_INSTANCE_ID: '123456',
      GRAFANA_CLOUD_API_TOKEN: 'glc_secret',
    });
    assert.equal(
      gcCfg.headers.Authorization,
      `Basic ${Buffer.from('123456:glc_secret').toString('base64')}`,
    );

    // OTEL_EXPORTER_OTLP_TOKEN fallback (raw and prefixed)
    const tokRawCfg = resolver({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp',
      OTEL_EXPORTER_OTLP_TOKEN: 'dG9rZW4=',
    });
    assert.equal(tokRawCfg.headers.Authorization, 'Basic dG9rZW4=');

    const tokBearerCfg = resolver({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp-gateway-test.grafana.net/otlp',
      OTEL_EXPORTER_OTLP_TOKEN: 'Bearer my-jwt',
    });
    assert.equal(tokBearerCfg.headers.Authorization, 'Bearer my-jwt');
  }
}

// 3. Missing OTEL_EXPORTER_OTLP_ENDPOINT disables export cleanly while keeping W3C propagation
{
  await withEnv(
    {
      OTEL_SDK_DISABLED: undefined,
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
    },
    async () => {
      resetGlobals();
      initTelemetry('cgnr-server-node-no-endpoint');
      const extracted = propagation.extract(context.active(), {
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      });
      assert.equal(
        trace.getSpanContext(extracted)?.traceId,
        '4bf92f3577b34da6a3ce929d0e0e4736',
        'W3C propagation must remain active when endpoint is unset',
      );
      await shutdownTelemetry();

      resetGlobals();
      initOtel('cgnr-loadtest-no-endpoint');
      const carrier = injectTraceHeaders();
      assert.equal(typeof carrier, 'object');
      await shutdownOtel();
    },
  );
}

// 4. OTEL_SDK_DISABLED=true works cleanly for both server-node and loadtest
{
  await withEnv({ OTEL_SDK_DISABLED: 'true' }, async () => {
    resetGlobals();
    initTelemetry('cgnr-server-node-disabled');
    await shutdownTelemetry();

    resetGlobals();
    initOtel('cgnr-loadtest-disabled');
    await shutdownOtel();
  });
}

// 5. Offline collector does not cause unhandled rejections on init/span/shutdown
{
  await withEnv(
    {
      OTEL_SDK_DISABLED: undefined,
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:49999/otlp',
      OTEL_EXPORTER_OTLP_TIMEOUT: '500',
    },
    async () => {
      resetGlobals();
      initTelemetry('cgnr-server-node-offline');
      const s = getTracer('offline-test').startSpan('offline.span');
      s.end();
      await shutdownTelemetry();

      resetGlobals();
      initOtel('cgnr-loadtest-offline');
      const ls = getLoadtestTracer().startSpan('offline.loadtest.span');
      ls.end();
      await shutdownOtel();
    },
  );
}

// 6. Mock HTTP OTLP server receives exact Authorization: Basic ... header on POST /otlp/v1/traces
{
  const received = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        bodyLen: Buffer.concat(chunks).length,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();

  try {
    const expectedB64 = Buffer.from('998877:glc_test_token').toString('base64');
    await withEnv(
      {
        OTEL_SDK_DISABLED: undefined,
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/otlp`,
        OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Basic%20${expectedB64}`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
      },
      async () => {
        resetGlobals();
        initTelemetry('cgnr-server-node-mock-otlp');
        const span = getTracer('mock-test').startSpan('mock.export.span');
        span.end();
        await shutdownTelemetry();

        resetGlobals();
        initOtel('cgnr-loadtest-mock-otlp');
        const lSpan = getLoadtestTracer().startSpan('mock.loadtest.span');
        lSpan.end();
        await shutdownOtel();
      },
    );

    const tracePosts = received.filter((r) => r.method === 'POST' && r.url === '/otlp/v1/traces');
    assert.ok(tracePosts.length >= 2, `expected >= 2 trace POSTs (server-node + loadtest), got ${tracePosts.length}`);
    for (const post of tracePosts) {
      assert.equal(post.authorization, `Basic ${expectedB64}`);
      assert.ok(post.bodyLen > 0, 'OTLP trace payload should be non-empty');
    }
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
}

// 7. End-to-end InMemorySpanExporter + SimpleSpanProcessor HTTP/worker/CORS/W3C checks
{
  resetGlobals();
  propagation.setGlobalPropagator(
    new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
  );

  const exporter = new InMemorySpanExporter();
  const resource = Resource.default().merge(
    new Resource({
      [ATTR_SERVICE_NAME]: 'cgnr-server-node',
      'cgnr.language': 'nodejs',
      'cgnr.runtime': 'interpreted',
    }),
  );
  const provider = new NodeTracerProvider({
    resource,
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  provider.register();

  const syntheticH = makeSyntheticCSR(27904, 900);
  const server = new ReconstructionServer(
    { 2: syntheticH },
    { enabled: true, maxQueue: 20, maxWaitMs: 30000, maxMemMB: 3000 },
    2,
  );
  const httpServer = await server.listen(0);
  const { port } = httpServer.address();

  try {
    // 7a. OPTIONS /reconstruir CORS preflight
    const optRes = await request(port, 'OPTIONS', '/reconstruir');
    assert.equal(optRes.status, 204);
    const allowHeaders = String(optRes.headers['access-control-allow-headers'] || '').toLowerCase();
    for (const h of ['content-type', 'traceparent', 'tracestate', 'baggage']) {
      assert.ok(allowHeaders.includes(h), `Access-Control-Allow-Headers missing ${h}: ${allowHeaders}`);
    }

    // 7b. GET /status -> http.route=/status, status UNSET
    const statusRes = await request(port, 'GET', '/status');
    assert.equal(statusRes.status, 200);

    // 7c. Unmatched 404 path -> http.route must NOT be set, status UNSET
    const notFoundRes = await request(port, 'GET', '/unmatched/high-cardinality/12345');
    assert.equal(notFoundRes.status, 404);

    // 7d. POST /reconstruir with incoming W3C traceparent
    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const incomingParentId = '00f067aa0ba902b7';
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentId}-01`;

    const signal = new Float64Array(syntheticH.rows);
    signal[0] = 1.5;
    signal[1] = 2.5;
    const payload = Buffer.from(signal.buffer);

    const reconRes = await request(
      port,
      'POST',
      '/reconstruir?cliente=cli-test&sinal=sig-01&modelo=2&algoritmo=CGNR',
      {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
        traceparent: incomingTraceparent,
      },
      payload,
    );
    assert.equal(reconRes.status, 200, `unexpected status ${reconRes.status}: ${reconRes.body}`);
    const body = JSON.parse(reconRes.body);
    assert.equal(body.modelo, 2);
    assert.equal(body.algoritmo, 'CGNR');

    // 7e. loadtest injectTraceHeaders() inside active CLIENT span
    const loadtestTracer = trace.getTracer('cgnr-loadtest', '1.0.0');
    let injectedHeaders;
    let clientSpanCtx;
    await loadtestTracer.startActiveSpan(
      'cgnr.loadtest.dispatch',
      { kind: SpanKind.CLIENT },
      async (span) => {
        clientSpanCtx = span.spanContext();
        injectedHeaders = injectTraceHeaders({ 'X-Custom': '1' });
        span.end();
      },
    );
    assert.match(
      injectedHeaders.traceparent,
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/,
      `invalid traceparent: ${injectedHeaders.traceparent}`,
    );
    assert.equal(
      injectedHeaders.traceparent,
      `00-${clientSpanCtx.traceId}-${clientSpanCtx.spanId}-01`,
    );

    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();

    const statusSpan = spans.find((s) => s.name === 'GET /status');
    assert.ok(statusSpan, 'GET /status span not found');
    assert.equal(statusSpan.attributes['http.route'], '/status');
    assert.equal(statusSpan.attributes['http.response.status_code'], 200);
    assert.equal(statusSpan.status.code, SpanStatusCode.UNSET, '200 server span status must be UNSET');

    const notFoundSpan = spans.find((s) => s.attributes['url.path'] === '/unmatched/high-cardinality/12345');
    assert.ok(notFoundSpan, '404 span not found');
    assert.equal(notFoundSpan.name, 'GET');
    assert.equal(notFoundSpan.attributes['http.route'], undefined, '404 span must not set http.route');
    assert.equal(notFoundSpan.attributes['http.response.status_code'], 404);
    assert.equal(notFoundSpan.status.code, SpanStatusCode.UNSET, '404 server span status must be UNSET');

    const reconServerSpan = spans.find((s) => s.name === 'POST /reconstruir');
    assert.ok(reconServerSpan, 'POST /reconstruir server span not found');
    assert.equal(reconServerSpan.kind, SpanKind.SERVER);
    assert.equal(reconServerSpan.spanContext().traceId, incomingTraceId);
    assert.equal(reconServerSpan.parentSpanContext?.spanId ?? reconServerSpan.parentSpanId, incomingParentId);
    assert.equal(reconServerSpan.attributes['http.route'], '/reconstruir');
    assert.equal(reconServerSpan.attributes['http.response.status_code'], 200);
    assert.equal(reconServerSpan.status.code, SpanStatusCode.UNSET, '200 server span status must be UNSET');

    const solveSpan = spans.find((s) => s.name === 'cgnr.solve');
    assert.ok(solveSpan, 'cgnr.solve worker span not found');
    assert.equal(solveSpan.spanContext().traceId, incomingTraceId);
    assert.equal(
      solveSpan.parentSpanContext?.spanId ?? solveSpan.parentSpanId,
      reconServerSpan.spanContext().spanId,
      'cgnr.solve must be child of POST /reconstruir server span',
    );
    assert.equal(solveSpan.attributes['cgnr.algoritmo'], 'CGNR');
    assert.equal(solveSpan.attributes['cgnr.modelo'], 2);

    assert.ok(reconServerSpan.resource.attributes['telemetry.sdk.name']);
    assert.equal(reconServerSpan.resource.attributes['telemetry.sdk.language'], 'nodejs');

    const clientSpan = spans.find((s) => s.name === 'cgnr.loadtest.dispatch');
    assert.ok(clientSpan, 'cgnr.loadtest.dispatch span not found');
    assert.equal(clientSpan.kind, SpanKind.CLIENT);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    await server.close();
    await provider.shutdown();
  }
}

assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map((e) => e?.message).join('; ')}`);
console.log('ALL OTEL NODE TESTS PASSED');
