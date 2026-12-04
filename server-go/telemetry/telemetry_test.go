package telemetry

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
)

func saveAndRestoreOTel(t *testing.T) {
	t.Helper()
	prevTP := otel.GetTracerProvider()
	prevMP := otel.GetMeterProvider()
	prevProp := otel.GetTextMapPropagator()
	t.Cleanup(func() {
		otel.SetTracerProvider(prevTP)
		otel.SetMeterProvider(prevMP)
		otel.SetTextMapPropagator(prevProp)
	})
}

func clearOTLPEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{
		"OTEL_SDK_DISABLED",
		"OTEL_EXPORTER_OTLP_ENDPOINT",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
		"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
		"OTEL_EXPORTER_OTLP_HEADERS",
		"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
		"OTEL_EXPORTER_OTLP_METRICS_HEADERS",
		"GRAFANA_CLOUD_INSTANCE_ID",
		"GRAFANA_CLOUD_API_TOKEN",
		"OTEL_EXPORTER_OTLP_TOKEN",
		"OTEL_METRIC_EXPORT_INTERVAL",
		"PYROSCOPE_DISABLED",
		"PYROSCOPE_SERVER_ADDRESS",
		"PYROSCOPE_APPLICATION_NAME",
		"PYROSCOPE_BASIC_AUTH_USER",
		"PYROSCOPE_BASIC_AUTH_PASSWORD",
		"PYROSCOPE_AUTH_TOKEN",
		"PYROSCOPE_TENANT_ID",
		"PYROSCOPE_UPLOAD_RATE_MS",
	} {
		t.Setenv(k, "")
	}
}

func assertW3CPropagation(t *testing.T) {
	t.Helper()
	h := http.Header{}
	const wantTP = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	h.Set("traceparent", wantTP)
	h.Set("baggage", "k=v")

	ctx := otel.GetTextMapPropagator().Extract(context.Background(), propagation.HeaderCarrier(h))
	out := http.Header{}
	otel.GetTextMapPropagator().Inject(ctx, propagation.HeaderCarrier(out))
	if got := out.Get("traceparent"); got != wantTP {
		t.Fatalf("propagator traceparent = %q, want %q", got, wantTP)
	}
	if got := out.Get("baggage"); got != "k=v" {
		t.Fatalf("propagator baggage = %q, want k=v", got)
	}
}

func TestInitDisabledKeepsW3CPropagators(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)
	t.Setenv("OTEL_SDK_DISABLED", "true")
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator())

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init with OTEL_SDK_DISABLED=true failed: %v", err)
	}
	if err := shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown with OTEL_SDK_DISABLED=true failed: %v", err)
	}
	assertW3CPropagation(t)
}

func TestInitWithoutEndpointSkipsExportersAndKeepsW3C(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator())

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init without endpoint failed: %v", err)
	}
	if err := shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown without endpoint failed: %v", err)
	}
	assertW3CPropagation(t)
}

func TestResolveOTLPHeadersVariants(t *testing.T) {
	clearOTLPEnv(t)

	// 1. URL-encoded space: Authorization=Basic%20...
	t.Setenv("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic%20dXNlcjpwYXNz, X-Scope-OrgID=tenant1")
	h := resolveOTLPHeaders()
	if h["Authorization"] != "Basic dXNlcjpwYXNz" || h["X-Scope-OrgID"] != "tenant1" {
		t.Fatalf("url-encoded headers = %#v", h)
	}

	// 2. Literal space: Authorization=Basic ...
	t.Setenv("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic dXNlcjpwYXNz")
	h = resolveOTLPHeaders()
	if h["Authorization"] != "Basic dXNlcjpwYXNz" {
		t.Fatalf("literal space headers = %#v", h)
	}

	// 3. GRAFANA_CLOUD_INSTANCE_ID + GRAFANA_CLOUD_API_TOKEN fallback
	t.Setenv("OTEL_EXPORTER_OTLP_HEADERS", "")
	t.Setenv("GRAFANA_CLOUD_INSTANCE_ID", "123456")
	t.Setenv("GRAFANA_CLOUD_API_TOKEN", "glc_secret_tok")
	wantBasic := "Basic " + base64.StdEncoding.EncodeToString([]byte("123456:glc_secret_tok"))
	h = resolveOTLPHeaders()
	if h["Authorization"] != wantBasic {
		t.Fatalf("grafana cloud fallback = %q, want %q", h["Authorization"], wantBasic)
	}

	// 4. OTEL_EXPORTER_OTLP_TOKEN fallback (raw token & prefixed token)
	t.Setenv("GRAFANA_CLOUD_INSTANCE_ID", "")
	t.Setenv("GRAFANA_CLOUD_API_TOKEN", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TOKEN", "YWJjOmRlZg==")
	h = resolveOTLPHeaders()
	if h["Authorization"] != "Basic YWJjOmRlZg==" {
		t.Fatalf("raw token fallback = %#v", h)
	}
	t.Setenv("OTEL_EXPORTER_OTLP_TOKEN", "Bearer my-token")
	h = resolveOTLPHeaders()
	if h["Authorization"] != "Bearer my-token" {
		t.Fatalf("prefixed token fallback = %#v", h)
	}
}

func TestDotEnvLoader(t *testing.T) {
	dir := t.TempDir()
	envPath := filepath.Join(dir, ".env")
	content := "# Grafana Cloud config\n" +
		"DOTENV_TEST_QUOTED=\"https://otlp-gateway-prod.grafana.net/otlp\" # inline comment\n" +
		"DOTENV_TEST_SINGLE='Basic%20abc123'\n" +
		"export DOTENV_TEST_UNQUOTED=plainval # trailing comment\n" +
		"DOTENV_TEST_PRESET=should_not_override\n"
	if err := os.WriteFile(envPath, []byte(content), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	t.Setenv("DOTENV_TEST_PRESET", "already_set")
	for _, k := range []string{"DOTENV_TEST_QUOTED", "DOTENV_TEST_SINGLE", "DOTENV_TEST_UNQUOTED"} {
		_ = os.Unsetenv(k)
		kCopy := k
		t.Cleanup(func() { _ = os.Unsetenv(kCopy) })
	}

	loadDotEnv(envPath)

	if got := os.Getenv("DOTENV_TEST_QUOTED"); got != "https://otlp-gateway-prod.grafana.net/otlp" {
		t.Fatalf("DOTENV_TEST_QUOTED = %q", got)
	}
	if got := os.Getenv("DOTENV_TEST_SINGLE"); got != "Basic%20abc123" {
		t.Fatalf("DOTENV_TEST_SINGLE = %q", got)
	}
	if got := os.Getenv("DOTENV_TEST_UNQUOTED"); got != "plainval" {
		t.Fatalf("DOTENV_TEST_UNQUOTED = %q", got)
	}
	if got := os.Getenv("DOTENV_TEST_PRESET"); got != "already_set" {
		t.Fatalf("DOTENV_TEST_PRESET = %q, want already_set", got)
	}
}

func TestInitExportsAuthorizationHeaderToMockOTLP(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)

	var (
		mu          sync.Mutex
		traceAuth   string
		metricAuth  string
		tracePaths  []string
		metricPaths []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		mu.Lock()
		defer mu.Unlock()
		switch r.URL.Path {
		case "/v1/traces":
			traceAuth = r.Header.Get("Authorization")
			tracePaths = append(tracePaths, r.URL.Path)
		case "/v1/metrics":
			metricAuth = r.Header.Get("Authorization")
			metricPaths = append(metricPaths, r.URL.Path)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", srv.URL)
	t.Setenv("GRAFANA_CLOUD_INSTANCE_ID", "98765")
	t.Setenv("GRAFANA_CLOUD_API_TOKEN", "glc_test_token")
	t.Setenv("OTEL_METRIC_EXPORT_INTERVAL", "100")
	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("98765:glc_test_token"))

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init failed: %v", err)
	}

	_, span := otel.Tracer("test").Start(context.Background(), "mock-otlp-span")
	span.End()
	c, err := otel.Meter("test").Int64Counter("test.counter")
	if err != nil {
		t.Fatalf("Int64Counter: %v", err)
	}
	c.Add(context.Background(), 1)

	if err := shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown failed: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(tracePaths) == 0 || traceAuth != wantAuth {
		t.Fatalf("trace export: paths=%v auth=%q, want %q", tracePaths, traceAuth, wantAuth)
	}
	if len(metricPaths) == 0 || metricAuth != wantAuth {
		t.Fatalf("metric export: paths=%v auth=%q, want %q", metricPaths, metricAuth, wantAuth)
	}
}

func TestInitAndShutdownOfflineCollectorBounded(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)
	// Porta fechada em localhost para simular collector offline.
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:49999")

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init offline failed: %v", err)
	}

	_, span := otel.Tracer("test").Start(context.Background(), "offline-span")
	span.End()

	start := time.Now()
	_ = shutdown(context.Background())
	if elapsed := time.Since(start); elapsed > 6*time.Second {
		t.Fatalf("shutdown stalled for %v on offline collector", elapsed)
	}
}
