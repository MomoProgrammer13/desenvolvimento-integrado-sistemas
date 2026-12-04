// Package telemetry configura o OpenTelemetry (traces e métricas via OTLP/HTTP)
// e propagação W3C TraceContext + Baggage para o servidor Go.
package telemetry

import (
	"context"
	"encoding/base64"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	otelpyroscope "github.com/grafana/otel-profiling-go"
	"github.com/grafana/pyroscope-go"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
)

const (
	defaultOTLPTimeout        = 10 * time.Second
	defaultMetricExportPeriod = 15 * time.Second
)

// Init inicializa os provedores globais de Trace, Metric e Propagator do OpenTelemetry.
// Carrega .env / ../.env sem sobrescrever variáveis já definidas e envia para o
// endpoint OTLP configurado (ex.: Grafana Cloud). Se OTEL_SDK_DISABLED=true ou
// nenhum endpoint OTLP estiver configurado, mantém os propagadores W3C ativos
// e retorna uma função de shutdown no-op.
func Init(ctx context.Context, serviceName string) (func(context.Context) error, error) {
	loadDotEnv(".env", "../.env")

	propagator := propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	)
	otel.SetTextMapPropagator(propagator)

	if strings.EqualFold(strings.TrimSpace(os.Getenv("OTEL_SDK_DISABLED")), "true") {
		profCfg := ResolveProfileConfig(serviceName)
		prof, err := startProfiler(profCfg)
		if err != nil {
			return nil, err
		}
		return func(context.Context) error {
			if prof != nil {
				return prof.Stop()
			}
			return nil
		}, nil
	}

	profCfg := ResolveProfileConfig(serviceName)
	var prof *pyroscope.Profiler
	if profCfg.Enabled {
		var err error
		prof, err = startProfiler(profCfg)
		if err != nil {
			return nil, err
		}
	}

	baseEP := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	tracesEP := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"))
	metricsEP := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"))
	if tracesEP == "" {
		tracesEP = baseEP
	}
	if metricsEP == "" {
		metricsEP = baseEP
	}
	if tracesEP == "" && metricsEP == "" {
		return func(context.Context) error {
			if prof != nil {
				return prof.Stop()
			}
			return nil
		}, nil
	}

	if envName := strings.TrimSpace(os.Getenv("OTEL_SERVICE_NAME")); envName != "" {
		serviceName = envName
	}

	res, err := resource.New(
		ctx,
		resource.WithTelemetrySDK(),
		resource.WithHost(),
		resource.WithOS(),
		resource.WithProcessPID(),
		resource.WithAttributes(
			semconv.ServiceName(serviceName),
			semconv.ServiceVersion("1.0.0"),
			attribute.String("cgnr.language", "go"),
			attribute.String("cgnr.runtime", "compiled"),
		),
		resource.WithFromEnv(),
	)
	if err != nil && !errors.Is(err, resource.ErrPartialResource) {
		if prof != nil {
			_ = prof.Stop()
		}
		return nil, err
	}

	headers := resolveOTLPHeaders()

	var tp *sdktrace.TracerProvider
	if tracesEP != "" {
		traceOpts := []otlptracehttp.Option{}
		if strings.HasPrefix(strings.ToLower(tracesEP), "http://") {
			traceOpts = append(traceOpts, otlptracehttp.WithInsecure())
		}
		if len(headers) > 0 {
			traceOpts = append(traceOpts, otlptracehttp.WithHeaders(headers))
		}
		if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT") == "" {
			traceOpts = append(traceOpts, otlptracehttp.WithTimeout(defaultOTLPTimeout))
		}
		traceExp, err := otlptracehttp.New(ctx, traceOpts...)
		if err != nil {
			if prof != nil {
				_ = prof.Stop()
			}
			return nil, err
		}
		tp = sdktrace.NewTracerProvider(
			sdktrace.WithBatcher(traceExp, sdktrace.WithBatchTimeout(2*time.Second)),
			sdktrace.WithResource(res),
		)
		if prof != nil {
			// Span Profiles: anexa trace/span_id às amostras de CPU do Pyroscope
			// e adiciona atributos de correlação nos spans enviados ao Tempo.
			otel.SetTracerProvider(otelpyroscope.NewTracerProvider(
				tp,
				otelpyroscope.WithAppName(profCfg.ApplicationName),
				otelpyroscope.WithPyroscopeURL(profCfg.ServerAddress),
				otelpyroscope.WithAddSpanName(true),
			))
		} else {
			otel.SetTracerProvider(tp)
		}
	}

	var mp *sdkmetric.MeterProvider
	if metricsEP != "" {
		metricOpts := []otlpmetrichttp.Option{}
		if strings.HasPrefix(strings.ToLower(metricsEP), "http://") {
			metricOpts = append(metricOpts, otlpmetrichttp.WithInsecure())
		}
		if len(headers) > 0 {
			metricOpts = append(metricOpts, otlpmetrichttp.WithHeaders(headers))
		}
		if os.Getenv("OTEL_EXPORTER_OTLP_TIMEOUT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_METRICS_TIMEOUT") == "" {
			metricOpts = append(metricOpts, otlptracehttpTimeoutCompat(defaultOTLPTimeout))
		}
		metricExp, err := otlpmetrichttp.New(ctx, metricOpts...)
		if err != nil {
			if tp != nil {
				_ = tp.Shutdown(ctx)
			}
			if prof != nil {
				_ = prof.Stop()
			}
			return nil, err
		}
		mp = sdkmetric.NewMeterProvider(
			sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExp, sdkmetric.WithInterval(metricExportInterval()))),
			sdkmetric.WithResource(res),
		)
		otel.SetMeterProvider(mp)
	}

	shutdown := func(shutCtx context.Context) error {
		if shutCtx == nil {
			shutCtx = context.Background()
		}
		c, cancel := context.WithTimeout(shutCtx, 5*time.Second)
		defer cancel()
		var errTrace, errMetric, errProfile error
		var wg sync.WaitGroup
		if prof != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errProfile = prof.Stop()
			}()
		}
		if tp != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errTrace = tp.Shutdown(c)
			}()
		}
		if mp != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errMetric = mp.Shutdown(c)
			}()
		}
		wg.Wait()
		return errors.Join(errTrace, errMetric, errProfile)
	}
	return shutdown, nil
}

func otlptracehttpTimeoutCompat(d time.Duration) otlpmetrichttp.Option {
	return otlpmetrichttp.WithTimeout(d)
}

func resolveOTLPHeaders() map[string]string {
	if raw := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_HEADERS")); raw != "" {
		headers := map[string]string{}
		for _, pair := range strings.Split(raw, ",") {
			k, v, ok := strings.Cut(pair, "=")
			if !ok {
				continue
			}
			k = strings.TrimSpace(k)
			if k == "" {
				continue
			}
			if decoded, err := url.PathUnescape(v); err == nil {
				v = decoded
			}
			headers[k] = strings.TrimSpace(v)
		}
		return headers
	}

	id := strings.TrimSpace(os.Getenv("GRAFANA_CLOUD_INSTANCE_ID"))
	apiToken := strings.TrimSpace(os.Getenv("GRAFANA_CLOUD_API_TOKEN"))
	if id != "" && apiToken != "" {
		encoded := base64.StdEncoding.EncodeToString([]byte(id + ":" + apiToken))
		return map[string]string{"Authorization": "Basic " + encoded}
	}

	if tok := strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_TOKEN")); tok != "" {
		if strings.HasPrefix(tok, "Basic ") || strings.HasPrefix(tok, "Bearer ") {
			return map[string]string{"Authorization": tok}
		}
		return map[string]string{"Authorization": "Basic " + tok}
	}

	return nil
}

func metricExportInterval() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("OTEL_METRIC_EXPORT_INTERVAL")); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms > 0 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return defaultMetricExportPeriod
}
