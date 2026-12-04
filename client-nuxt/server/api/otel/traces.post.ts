import { resolveOtelConfig } from '../../utils/otelConfig';

// Proxy OTLP/HTTP para receber traces do navegador (SPA) e encaminhar ao
// Grafana Cloud (ou Collector configurado) mantendo o token apenas no servidor.
export default defineEventHandler(async (event) => {
  const cfg = resolveOtelConfig();
  if (!cfg.enabled || !cfg.tracesUrl) {
    setResponseStatus(event, 202);
    return { status: 'disabled' };
  }

  const rawBody = await readRawBody(event, false);
  if (!rawBody || !rawBody.length) {
    setResponseStatus(event, 202);
    return { status: 'empty' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMillis);
  try {
    const res = await fetch(cfg.tracesUrl, {
      method: 'POST',
      headers: {
        ...cfg.headers,
        'Content-Type': 'application/json',
      },
      body: rawBody,
      signal: controller.signal,
    });
    setResponseStatus(event, 202);
    return { status: res.ok ? 'forwarded' : 'upstream_rejected' };
  } catch {
    // Falha silenciosa se o endpoint OTLP estiver inacessível
    setResponseStatus(event, 202);
    return { status: 'collector_unreachable' };
  } finally {
    clearTimeout(timer);
  }
});
