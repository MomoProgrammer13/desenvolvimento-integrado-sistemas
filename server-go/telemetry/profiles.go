package telemetry

import (
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/grafana/pyroscope-go"
)

const defaultProfileUploadRate = 15 * time.Second

// ProfileConfig contém a configuração resolvida para profiling contínuo com Grafana Pyroscope.
type ProfileConfig struct {
	Enabled           bool
	ApplicationName   string
	ServerAddress     string
	BasicAuthUser     string
	BasicAuthPassword string
	AuthToken         string
	TenantID          string
	UploadRate        time.Duration
	Debug             bool
}

// ResolveProfileConfig lê variáveis de ambiente (já carregadas do .env) para
// configurar o envio contínuo de perfis ao Pyroscope / Grafana Cloud Profiles.
func ResolveProfileConfig(defaultAppName string) ProfileConfig {
	disabled := strings.EqualFold(strings.TrimSpace(os.Getenv("PYROSCOPE_DISABLED")), "true")
	serverAddr := strings.TrimRight(strings.TrimSpace(os.Getenv("PYROSCOPE_SERVER_ADDRESS")), "/")

	appName := strings.TrimSpace(os.Getenv("PYROSCOPE_APPLICATION_NAME"))
	if appName == "" {
		appName = strings.TrimSpace(os.Getenv("OTEL_SERVICE_NAME"))
	}
	if appName == "" {
		appName = defaultAppName
	}

	user := strings.TrimSpace(os.Getenv("PYROSCOPE_BASIC_AUTH_USER"))
	pass := strings.TrimSpace(os.Getenv("PYROSCOPE_BASIC_AUTH_PASSWORD"))
	if pass == "" {
		pass = strings.TrimSpace(os.Getenv("GRAFANA_CLOUD_API_TOKEN"))
	}
	authToken := strings.TrimSpace(os.Getenv("PYROSCOPE_AUTH_TOKEN"))
	tenantID := strings.TrimSpace(os.Getenv("PYROSCOPE_TENANT_ID"))

	uploadRate := defaultProfileUploadRate
	if raw := strings.TrimSpace(os.Getenv("PYROSCOPE_UPLOAD_RATE_MS")); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms > 0 {
			uploadRate = time.Duration(ms) * time.Millisecond
		}
	}

	debug := strings.EqualFold(strings.TrimSpace(os.Getenv("PYROSCOPE_DEBUG")), "true")

	return ProfileConfig{
		Enabled:           !disabled && serverAddr != "",
		ApplicationName:   appName,
		ServerAddress:     serverAddr,
		BasicAuthUser:     user,
		BasicAuthPassword: pass,
		AuthToken:         authToken,
		TenantID:          tenantID,
		UploadRate:        uploadRate,
		Debug:             debug,
	}
}

func startProfiler(cfg ProfileConfig) (*pyroscope.Profiler, error) {
	if !cfg.Enabled {
		return nil, nil
	}

	// Necessário para capturar perfis de contenção de mutex e bloqueio em Go.
	runtime.SetMutexProfileFraction(5)
	runtime.SetBlockProfileRate(5)

	var logger pyroscope.Logger
	if cfg.Debug {
		logger = pyroscope.StandardLogger
	}

	return pyroscope.Start(pyroscope.Config{
		ApplicationName:   cfg.ApplicationName,
		ServerAddress:     cfg.ServerAddress,
		BasicAuthUser:     cfg.BasicAuthUser,
		BasicAuthPassword: cfg.BasicAuthPassword,
		AuthToken:         cfg.AuthToken,
		TenantID:          cfg.TenantID,
		UploadRate:        cfg.UploadRate,
		Logger:            logger,
		Tags: map[string]string{
			"language": "go",
			"runtime":  "compiled",
		},
		ProfileTypes: []pyroscope.ProfileType{
			pyroscope.ProfileCPU,
			pyroscope.ProfileAllocObjects,
			pyroscope.ProfileAllocSpace,
			pyroscope.ProfileInuseObjects,
			pyroscope.ProfileInuseSpace,
			pyroscope.ProfileGoroutines,
			pyroscope.ProfileMutexCount,
			pyroscope.ProfileMutexDuration,
			pyroscope.ProfileBlockCount,
			pyroscope.ProfileBlockDuration,
		},
	})
}
