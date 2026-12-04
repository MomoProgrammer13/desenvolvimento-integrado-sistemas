package telemetry

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
)

func TestResolveProfileConfigDefaultsAndFallbacks(t *testing.T) {
	clearOTLPEnv(t)

	cfg := ResolveProfileConfig("cgnr-server-go")
	if cfg.Enabled {
		t.Fatalf("expected profiler disabled when PYROSCOPE_SERVER_ADDRESS is empty")
	}
	if cfg.ApplicationName != "cgnr-server-go" {
		t.Fatalf("ApplicationName = %q, want cgnr-server-go", cfg.ApplicationName)
	}
	if cfg.UploadRate != defaultProfileUploadRate {
		t.Fatalf("UploadRate = %v, want %v", cfg.UploadRate, defaultProfileUploadRate)
	}

	t.Setenv("PYROSCOPE_SERVER_ADDRESS", "https://profiles-prod-002.grafana.net/")
	t.Setenv("PYROSCOPE_BASIC_AUTH_USER", "123456")
	t.Setenv("GRAFANA_CLOUD_API_TOKEN", "glc_fallback_token")
	t.Setenv("PYROSCOPE_TENANT_ID", "tenant-a")
	t.Setenv("PYROSCOPE_UPLOAD_RATE_MS", "5000")

	cfg = ResolveProfileConfig("cgnr-server-go")
	if !cfg.Enabled {
		t.Fatalf("expected profiler enabled")
	}
	if cfg.ServerAddress != "https://profiles-prod-002.grafana.net" {
		t.Fatalf("ServerAddress = %q", cfg.ServerAddress)
	}
	if cfg.BasicAuthUser != "123456" || cfg.BasicAuthPassword != "glc_fallback_token" {
		t.Fatalf("basic auth = (%q, %q)", cfg.BasicAuthUser, cfg.BasicAuthPassword)
	}
	if cfg.TenantID != "tenant-a" {
		t.Fatalf("TenantID = %q", cfg.TenantID)
	}
	if cfg.UploadRate != 5*time.Second {
		t.Fatalf("UploadRate = %v, want 5s", cfg.UploadRate)
	}

	t.Setenv("PYROSCOPE_DISABLED", "true")
	cfg = ResolveProfileConfig("cgnr-server-go")
	if cfg.Enabled {
		t.Fatalf("expected profiler disabled when PYROSCOPE_DISABLED=true")
	}
}

func TestInitExportsProfilesToMockPyroscope(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)

	var (
		mu       sync.Mutex
		requests []struct {
			path   string
			query  string
			auth   string
			tenant string
			bytes  int
		}
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		requests = append(requests, struct {
			path   string
			query  string
			auth   string
			tenant string
			bytes  int
		}{
			path:   r.URL.Path,
			query:  r.URL.RawQuery,
			auth:   r.Header.Get("Authorization"),
			tenant: r.Header.Get("X-Scope-OrgID"),
			bytes:  len(body),
		})
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	t.Setenv("PYROSCOPE_SERVER_ADDRESS", srv.URL)
	t.Setenv("PYROSCOPE_BASIC_AUTH_USER", "554433")
	t.Setenv("PYROSCOPE_BASIC_AUTH_PASSWORD", "glc_prof_tok")
	t.Setenv("PYROSCOPE_TENANT_ID", "cgnr-local")
	t.Setenv("PYROSCOPE_UPLOAD_RATE_MS", "250")

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init with Pyroscope failed: %v", err)
	}

	// Gera pequena carga de CPU/alocação enquanto o profiler coleta uma janela.
	buf := make([]float64, 4096)
	for i := range buf {
		buf[i] = float64(i) * 1.5
	}
	time.Sleep(450 * time.Millisecond)

	if err := shutdown(context.Background()); err != nil {
		t.Fatalf("shutdown with Pyroscope failed: %v", err)
	}

	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("554433:glc_prof_tok"))
	mu.Lock()
	defer mu.Unlock()
	if len(requests) == 0 {
		t.Fatalf("expected at least 1 profile push to mock Pyroscope /ingest")
	}
	for _, req := range requests {
		if req.path != "/ingest" {
			t.Fatalf("unexpected path %q, want /ingest", req.path)
		}
		if req.auth != wantAuth {
			t.Fatalf("Authorization = %q, want %q", req.auth, wantAuth)
		}
		if req.tenant != "cgnr-local" {
			t.Fatalf("X-Scope-OrgID = %q, want cgnr-local", req.tenant)
		}
		if !strings.Contains(req.query, "cgnr-server-go") {
			t.Fatalf("query %q missing service name", req.query)
		}
		if req.bytes == 0 {
			t.Fatalf("expected non-empty profile payload")
		}
	}
}

func TestInitWrapsTracerProviderWithOtelPyroscope(t *testing.T) {
	saveAndRestoreOTel(t)
	clearOTLPEnv(t)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", srv.URL)
	t.Setenv("PYROSCOPE_SERVER_ADDRESS", srv.URL)
	t.Setenv("PYROSCOPE_UPLOAD_RATE_MS", "5000")

	shutdown, err := Init(context.Background(), "cgnr-server-go")
	if err != nil {
		t.Fatalf("Init with OTel + Pyroscope failed: %v", err)
	}
	defer func() { _ = shutdown(context.Background()) }()

	// Cria um span com o TracerProvider envolvido pelo otel-profiling-go.
	_, span := otel.Tracer("test").Start(context.Background(), "cgnr.solve")
	span.End()
}
