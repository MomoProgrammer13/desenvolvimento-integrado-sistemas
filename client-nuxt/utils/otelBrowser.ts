// Utilitário leve de rastreamento distribuído W3C TraceContext para o navegador.
// Gera traceparent para correlacionar requisições ao Go/Node e envia spans em
// formato OTLP/JSON para o proxy Nitro (/api/otel/traces).

export function newTraceId(): string {
  return randomHex(16);
}

export function newSpanId(): string {
  return randomHex(8);
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`;
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  // Evita traceId/spanId todos zeros
  if (bytes.every((b) => b === 0)) bytes[byteLen - 1] = 1;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface BrowserSpanInput {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: 1 | 2 | 3; // 1=INTERNAL, 2=SERVER, 3=CLIENT
  startTimeMs: number;
  endTimeMs: number;
  statusCode?: 1 | 2; // 1=OK, 2=ERROR
  attributes?: Record<string, string | number | boolean>;
}

const pendingSpans: any[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function toOtlpAttr(key: string, val: string | number | boolean) {
  if (typeof val === 'boolean') return { key, value: { boolValue: val } };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { key, value: { intValue: String(val) } }
      : { key, value: { doubleValue: val } };
  }
  return { key, value: { stringValue: val } };
}

function msToNanoStr(ms: number): string {
  // Converte epoch ms para string de nanossegundos
  const wholeMs = Math.floor(ms);
  const fracNs = Math.round((ms - wholeMs) * 1e6);
  return String(BigInt(wholeMs) * 1_000_000n + BigInt(Math.max(0, fracNs)));
}

export function recordBrowserSpan(span: BrowserSpanInput): void {
  if (typeof window === 'undefined') return;
  const epochOffset = Date.now() - performance.now();
  const startEpochMs = span.startTimeMs < 1e12 ? epochOffset + span.startTimeMs : span.startTimeMs;
  const endEpochMs = span.endTimeMs < 1e12 ? epochOffset + span.endTimeMs : span.endTimeMs;

  pendingSpans.push({
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: span.kind ?? 3,
    startTimeUnixNano: msToNanoStr(startEpochMs),
    endTimeUnixNano: msToNanoStr(Math.max(startEpochMs, endEpochMs)),
    attributes: Object.entries(span.attributes ?? {}).map(([k, v]) => toOtlpAttr(k, v)),
    status: { code: span.statusCode ?? 1 },
  });

  if (pendingSpans.length >= 15) {
    void flushBrowserSpans();
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushBrowserSpans();
    }, 1000);
  }
}

export async function flushBrowserSpans(): Promise<void> {
  if (typeof window === 'undefined' || pendingSpans.length === 0) return;
  const batch = pendingSpans.splice(0, pendingSpans.length);
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'cgnr-client-browser' } },
            { key: 'service.version', value: { stringValue: '1.0.0' } },
            { key: 'cgnr.language', value: { stringValue: 'browser' } },
            { key: 'cgnr.runtime', value: { stringValue: 'web' } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'cgnr-client-browser', version: '1.0.0' },
            spans: batch,
          },
        ],
      },
    ],
  };

  try {
    await fetch('/api/otel/traces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    });
  } catch {
    // Telemetria nunca deve interromper o fluxo do cliente
  }
}
