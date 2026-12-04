package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
	"go.opentelemetry.io/otel/trace"
	"gonum.org/v1/gonum/mat"

	"cgnr-server/linalg"
)

func setupTestOTel(t *testing.T) (*tracetest.InMemoryExporter, *sdktrace.TracerProvider, *sdkmetric.ManualReader) {
	t.Helper()
	prevTP := otel.GetTracerProvider()
	prevMP := otel.GetMeterProvider()
	prevProp := otel.GetTextMapPropagator()

	exp := tracetest.NewInMemoryExporter()
	res, err := resource.New(
		context.Background(),
		resource.WithTelemetrySDK(),
		resource.WithAttributes(semconv.ServiceName("cgnr-server-go-test")),
	)
	if err != nil {
		t.Fatalf("resource.New: %v", err)
	}
	tp := sdktrace.NewTracerProvider(
		sdktrace.WithSyncer(exp),
		sdktrace.WithResource(res),
	)
	reader := sdkmetric.NewManualReader()
	mp := sdkmetric.NewMeterProvider(
		sdkmetric.WithReader(reader),
		sdkmetric.WithResource(res),
	)

	otel.SetTracerProvider(tp)
	otel.SetMeterProvider(mp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	))

	t.Cleanup(func() {
		_ = tp.Shutdown(context.Background())
		_ = mp.Shutdown(context.Background())
		otel.SetTracerProvider(prevTP)
		otel.SetMeterProvider(prevMP)
		otel.SetTextMapPropagator(prevProp)
	})
	return exp, tp, reader
}

func syntheticModels() map[int]linalg.MatrixOp {
	// Matriz sintética 4x4 bem condicionada (side = 2, rows = 4, cols = 4).
	H := mat.NewDense(4, 4, []float64{
		3, 1, 0, 0,
		0, 4, 1, 0,
		1, 0, 3, 0,
		0, 1, 0, 2,
	})
	return map[int]linalg.MatrixOp{
		99: linalg.DenseOp{Dense: H},
	}
}

func encodeSignal(g []float64) []byte {
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, g)
	return buf.Bytes()
}

func TestCORSOptionsReconstruir(t *testing.T) {
	_, _, _ = setupTestOTel(t)
	srv, err := New(syntheticModels(), Control{Enabled: false}, 1)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	defer srv.Close()

	req := httptest.NewRequest(http.MethodOptions, "/reconstruir", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS /reconstruir status = %d, want %d", rec.Code, http.StatusNoContent)
	}
	allowHeaders := rec.Header().Get("Access-Control-Allow-Headers")
	for _, want := range []string{"Content-Type", "traceparent", "tracestate", "baggage"} {
		if !strings.Contains(allowHeaders, want) {
			t.Fatalf("Access-Control-Allow-Headers = %q, missing %q", allowHeaders, want)
		}
	}
}

func TestPostReconstruirTracePropagationAndContracts(t *testing.T) {
	exp, tp, reader := setupTestOTel(t)
	srv, err := New(syntheticModels(), Control{Enabled: false}, 1)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	defer srv.Close()

	handler := srv.Handler()

	const (
		incomingTraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
		incomingSpanID  = "00f067aa0ba902b7"
		traceparent     = "00-" + incomingTraceID + "-" + incomingSpanID + "-01"
	)

	payload := encodeSignal([]float64{5, 11, 7, 4})
	req := httptest.NewRequest(http.MethodPost, "/reconstruir?cliente=test&sinal=sintetico&modelo=99&algoritmo=CGNR", bytes.NewReader(payload))
	req.ContentLength = int64(len(payload))
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("traceparent", traceparent)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("POST /reconstruir status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var img Image
	if err := json.Unmarshal(rec.Body.Bytes(), &img); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if img.Iteracoes == 0 || len(img.F) != 4 {
		t.Fatalf("unexpected reconstruction result: %+v", img)
	}

	if err := tp.ForceFlush(context.Background()); err != nil {
		t.Fatalf("ForceFlush: %v", err)
	}

	spans := exp.GetSpans()
	var httpSpan, solveSpan *tracetest.SpanStub
	for i := range spans {
		switch spans[i].Name {
		case "POST /reconstruir":
			httpSpan = &spans[i]
		case "cgnr.solve":
			solveSpan = &spans[i]
		}
	}
	if httpSpan == nil {
		t.Fatalf("missing HTTP server span; got spans: %v", spanNames(spans))
	}
	if solveSpan == nil {
		t.Fatalf("missing cgnr.solve child span; got spans: %v", spanNames(spans))
	}

	if got := httpSpan.SpanContext.TraceID().String(); got != incomingTraceID {
		t.Fatalf("HTTP span TraceID = %s, want %s", got, incomingTraceID)
	}
	if got := solveSpan.SpanContext.TraceID().String(); got != incomingTraceID {
		t.Fatalf("cgnr.solve TraceID = %s, want %s", got, incomingTraceID)
	}
	if got := httpSpan.Parent.SpanID().String(); got != incomingSpanID {
		t.Fatalf("HTTP span parent SpanID = %s, want %s", got, incomingSpanID)
	}
	if got := solveSpan.Parent.SpanID(); got != httpSpan.SpanContext.SpanID() {
		t.Fatalf("cgnr.solve parent SpanID = %s, want HTTP span ID %s", got, httpSpan.SpanContext.SpanID())
	}
	if httpSpan.SpanKind != trace.SpanKindServer {
		t.Fatalf("HTTP span kind = %v, want SpanKindServer", httpSpan.SpanKind)
	}
	if solveSpan.SpanKind != trace.SpanKindInternal {
		t.Fatalf("cgnr.solve span kind = %v, want SpanKindInternal", solveSpan.SpanKind)
	}
	// Per OTel HTTP SemConv, 2xx HTTP server spans must remain Unset (never codes.Ok).
	if httpSpan.Status.Code != codes.Unset {
		t.Fatalf("HTTP 200 span status = %v, want Unset", httpSpan.Status.Code)
	}
	if routeVal, ok := attrString(httpSpan.Attributes, "http.route"); !ok || routeVal != "/reconstruir" {
		t.Fatalf("HTTP span http.route = (%q, %v), want (/reconstruir, true)", routeVal, ok)
	}
	if sdkLang, ok := attrString(httpSpan.Resource.Attributes(), "telemetry.sdk.language"); !ok || sdkLang != "go" {
		t.Fatalf("resource telemetry.sdk.language = (%q, %v), want (go, true)", sdkLang, ok)
	}

	// Verify shared metric names and units.
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &rm); err != nil {
		t.Fatalf("metric Collect: %v", err)
	}
	wantUnits := map[string]string{
		"cgnr.reconstructions":          "",
		"cgnr.reconstruction.duration":  "ms",
		"cgnr.queue.wait":               "ms",
		"cgnr.reconstruction.iterations": "",
		"cgnr.queue.depth":              "",
		"cgnr.queue.reserved":           "",
		"cgnr.workers.running":          "",
		"cgnr.process.cpu.utilization":  "%",
		"cgnr.process.memory.rss":       "MiBy",
	}
	gotUnits := map[string]string{}
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			gotUnits[m.Name] = m.Unit
		}
	}
	for name, wantUnit := range wantUnits {
		gotUnit, ok := gotUnits[name]
		if !ok {
			t.Fatalf("missing metric %q (got keys: %v)", name, gotUnits)
		}
		if gotUnit != wantUnit {
			t.Fatalf("metric %q unit = %q, want %q", name, gotUnit, wantUnit)
		}
	}
}

func TestHTTPSemanticConventions404And503(t *testing.T) {
	exp, tp, _ := setupTestOTel(t)
	srv, err := New(syntheticModels(), Control{Enabled: true, MaxQueue: 1}, 1)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	defer srv.Close()
	handler := srv.Handler()

	// 1. Unmatched 404 route: must NOT tag http.route and must keep status Unset.
	req404 := httptest.NewRequest(http.MethodGet, "/unknown-path-123", nil)
	rec404 := httptest.NewRecorder()
	handler.ServeHTTP(rec404, req404)
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("404 status = %d, want 404", rec404.Code)
	}

	// 2. 503 admission rejection: occupy MaxQueue=1 slot so admit() rejects deterministically.
	srv.mu.Lock()
	srv.reserved = 1
	srv.mu.Unlock()
	payload := encodeSignal([]float64{1, 2, 3, 4})
	req503 := httptest.NewRequest(http.MethodPost, "/reconstruir?modelo=99&algoritmo=CGNR", bytes.NewReader(payload))
	req503.ContentLength = int64(len(payload))
	rec503 := httptest.NewRecorder()
	handler.ServeHTTP(rec503, req503)
	srv.mu.Lock()
	srv.reserved = 0
	srv.mu.Unlock()
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("503 status = %d, want 503 (body=%s)", rec503.Code, rec503.Body.String())
	}

	_ = tp.ForceFlush(context.Background())
	spans := exp.GetSpans()
	if len(spans) < 2 {
		t.Fatalf("expected >= 2 spans, got %d", len(spans))
	}
	var span404, span503 *tracetest.SpanStub
	for i := range spans {
		switch spans[i].Name {
		case http.MethodGet:
			span404 = &spans[i]
		case "POST /reconstruir":
			span503 = &spans[i]
		}
	}
	if span404 == nil {
		t.Fatalf("missing low-cardinality 404 span %q; spans=%v", http.MethodGet, spanNames(spans))
	}
	if route, ok := attrString(span404.Attributes, "http.route"); ok {
		t.Fatalf("404 span unexpectedly has http.route=%q", route)
	}
	if span404.Status.Code != codes.Unset {
		t.Fatalf("404 span status = %v, want Unset", span404.Status.Code)
	}
	if span503 == nil {
		t.Fatalf("missing 503 span; spans=%v", spanNames(spans))
	}
	if span503.Status.Code != codes.Error {
		t.Fatalf("503 span status = %v, want Error", span503.Status.Code)
	}
	if route, ok := attrString(span503.Attributes, "http.route"); !ok || route != "/reconstruir" {
		t.Fatalf("503 span http.route = (%q, %v), want (/reconstruir, true)", route, ok)
	}
}

func TestSolveSpanRecordsCancellation(t *testing.T) {
	exp, tp, _ := setupTestOTel(t)
	srv, err := New(syntheticModels(), Control{Enabled: false}, 1)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	srv.mu.Lock()
	srv.running++
	srv.mu.Unlock()

	srv.processJob(&job{
		img: Image{
			Cliente:   "cancel-test",
			Sinal:     "sintetico",
			Algoritmo: "CGNR",
			Modelo:    99,
			Chegada:   time.Now(),
			Lado:      2,
		},
		g:        []float64{5, 11, 7, 4},
		ctx:      ctx,
		traceCtx: context.Background(),
		done:     make(chan Image, 1),
	})

	_ = tp.ForceFlush(context.Background())
	spans := exp.GetSpans()
	if len(spans) != 1 {
		t.Fatalf("expected 1 cgnr.solve span, got %d", len(spans))
	}
	s := spans[0]
	if s.Name != "cgnr.solve" {
		t.Fatalf("span name = %q, want cgnr.solve", s.Name)
	}
	if s.Status.Code != codes.Error {
		t.Fatalf("cancelled cgnr.solve status = %v, want Error", s.Status.Code)
	}
	if len(s.Events) == 0 {
		t.Fatalf("expected exception event recorded on cancelled cgnr.solve span")
	}
}

func attrString(attrs []attribute.KeyValue, key string) (string, bool) {
	for _, a := range attrs {
		if string(a.Key) == key {
			return a.Value.AsString(), true
		}
	}
	return "", false
}

func spanNames(spans tracetest.SpanStubs) []string {
	out := make([]string, len(spans))
	for i := range spans {
		out[i] = spans[i].Name
	}
	return out
}
