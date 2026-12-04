import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildIngestHeaders,
  flushProfiles,
  formatPyroscopeName,
  initProfiling,
  resolveProfileConfig,
  shutdownProfiling,
} from './src/profiles.js';
import { GemvPool } from './src/pool.js';

const unhandled = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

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

// 1. Config resolution & official Pyroscope unquoted label formatting
{
  const disabledCfg = resolveProfileConfig({});
  assert.equal(disabledCfg.enabled, false);
  assert.equal(disabledCfg.appName, 'cgnr-server-node');

  const cloudCfg = resolveProfileConfig({
    PYROSCOPE_SERVER_ADDRESS: 'https://profiles-prod-002.grafana.net/',
    PYROSCOPE_BASIC_AUTH_USER: '778899',
    GRAFANA_CLOUD_API_TOKEN: 'glc_secret_token',
    PYROSCOPE_TENANT_ID: 'org-1',
    PYROSCOPE_UPLOAD_RATE_MS: '5000',
  });
  assert.equal(cloudCfg.enabled, true);
  assert.equal(cloudCfg.serverAddress, 'https://profiles-prod-002.grafana.net');
  assert.equal(cloudCfg.uploadRateMs, 5000);
  const headers = buildIngestHeaders(cloudCfg);
  assert.equal(
    headers.authorization,
    `Basic ${Buffer.from('778899:glc_secret_token').toString('base64')}`,
  );
  assert.equal(headers['X-Scope-OrgID'], 'org-1');

  const explicitDisabled = resolveProfileConfig({
    PYROSCOPE_SERVER_ADDRESS: 'http://localhost:4040',
    PYROSCOPE_DISABLED: 'true',
  });
  assert.equal(explicitDisabled.enabled, false);

  const formatted = formatPyroscopeName('cgnr-server-node', {
    language: 'nodejs',
    runtime: 'interpreted',
    thread: 'main',
  });
  assert.ok(formatted.startsWith('cgnr-server-node{'), formatted);
  assert.ok(!formatted.includes('"'), `Pyroscope /ingest name must not quote label values: ${formatted}`);
  assert.ok(formatted.includes('language=nodejs'), formatted);
  assert.ok(formatted.includes('runtime=interpreted'), formatted);
  assert.ok(formatted.includes('thread=main'), formatted);
  assert.ok(formatted.includes('otel.scope.name=com.grafana.pyroscope/nodejs'), formatted);
}

// 2. End-to-end gzipped pprof push from main thread (@pyroscope/nodejs + @datadog/pprof) + worker_threads
{
  const received = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        authorization: req.headers.authorization,
        tenant: req.headers['x-scope-orgid'],
        body: Buffer.concat(chunks),
      });
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();

  const rows = 4000;
  const cols = 400;
  const nnz = rows;
  const rowPtr = new Uint32Array(new SharedArrayBuffer((rows + 1) * 4));
  const colIdx = new Uint32Array(new SharedArrayBuffer(nnz * 4));
  const vals = new Float64Array(new SharedArrayBuffer(nnz * 8));
  for (let i = 0; i < rows; i++) {
    colIdx[i] = i % cols;
    vals[i] = 1.25;
    rowPtr[i + 1] = i + 1;
  }
  const syntheticH = { format: 'csr', rows, cols, nnz, rowPtr, colIdx, vals };

  let pool = null;
  try {
    await withEnv(
      {
        PYROSCOPE_DISABLED: undefined,
        PYROSCOPE_SERVER_ADDRESS: `http://127.0.0.1:${port}`,
        PYROSCOPE_BASIC_AUTH_USER: '112233',
        PYROSCOPE_BASIC_AUTH_PASSWORD: 'glc_node_prof_test',
        PYROSCOPE_TENANT_ID: 'cgnr-node-test',
        PYROSCOPE_UPLOAD_RATE_MS: '60000',
        PYROSCOPE_SAMPLE_INTERVAL_US: '5000',
      },
      async () => {
        assert.equal(initProfiling('cgnr-server-node'), true);
        pool = new GemvPool(syntheticH, 2);

        const x = new Float64Array(cols).fill(1.1);
        const y = new Float64Array(rows);
        const start = performance.now();
        while (performance.now() - start < 260) {
          await pool.mulVec(x, y);
          let acc = 0;
          for (let i = 0; i < 6000; i++) acc += Math.sqrt(i);
          if (acc < 0) console.log(acc);
        }

        await flushProfiles({ restart: false });
        await pool.close();
        pool = null;
        await shutdownProfiling();
      },
    );

    const expectedAuth = `Basic ${Buffer.from('112233:glc_node_prof_test').toString('base64')}`;
    assert.ok(received.length >= 1, `expected >= 1 pprof POST to /ingest, got ${received.length}`);
    for (const req of received) {
      assert.equal(req.method, 'POST');
      assert.ok(req.url.startsWith('/ingest?'), `unexpected path ${req.url}`);
      const qs = new URL(req.url, 'http://127.0.0.1').searchParams;
      assert.equal(qs.get('format'), 'pprof');
      assert.equal(qs.get('spyName'), 'nodespy');
      assert.ok(!qs.get('name').includes('"'), `unquoted labels required, got: ${qs.get('name')}`);
      assert.equal(req.contentType, 'application/octet-stream');
      assert.equal(req.authorization, expectedAuth);
      assert.equal(req.tenant, 'cgnr-node-test');
      assert.ok(req.body.length > 20, 'pprof payload must not be empty');
      // Gzip magic header (0x1f 0x8b) produced by @datadog/pprof encode()
      assert.equal(req.body[0], 0x1f, 'pprof body must be gzipped');
      assert.equal(req.body[1], 0x8b, 'pprof body must be gzipped');
    }
  } finally {
    if (pool) await pool.close();
    await shutdownProfiling();
    await new Promise((resolve) => mockServer.close(resolve));
  }
}

assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map((e) => e?.message).join('; ')}`);
console.log('ALL PYROSCOPE NODE TESTS PASSED');
