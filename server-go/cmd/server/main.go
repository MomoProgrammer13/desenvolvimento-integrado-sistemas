// server é o servidor de reconstrução de imagens em Go.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"cgnr-server/linalg"
	"cgnr-server/server"
	"cgnr-server/telemetry"
)

func main() {
	addr := flag.String("addr", ":8081", "endereço HTTP")
	dataDir := flag.String("data", "../data", "pasta com H-1.csv e H-2.csv")
	modelList := flag.String("models", "1,2", "modelos a carregar")
	dense := flag.Bool("dense", false, "usar matriz H densa em vez de esparsa CSR")
	control := flag.Bool("control", true, "ativar o controle de admissão")
	maxQueue := flag.Int("max-queue", 20, "máximo de imagens na fila (0 = sem limite)")
	maxWait := flag.Duration("max-wait", 30*time.Second, "espera estimada máxima (0 = sem limite)")
	maxMem := flag.Float64("max-mem", 3000, "memória máxima do processo em MB (0 = sem limite)")
	workers := flag.Int("workers", runtime.NumCPU(), "goroutines por produto matriz-vetor")
	flag.Parse()

	models := map[int]linalg.MatrixOp{}
	for _, s := range strings.Split(*modelList, ",") {
		id, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil {
			log.Fatalf("modelo inválido: %q", s)
		}
		t := time.Now()
		csvPath := filepath.Join(*dataDir, fmt.Sprintf("H-%d.csv", id))
		if *dense {
			H, err := linalg.LoadMatrix(csvPath)
			if err != nil {
				log.Fatal(err)
			}
			r, c := H.Dims()
			log.Printf("H-%d carregada densa (%dx%d) em %v", id, r, c, time.Since(t).Round(time.Millisecond))
			models[id] = linalg.DenseOp{Dense: H}
		} else {
			H, err := linalg.LoadCSR(csvPath)
			if err != nil {
				log.Fatal(err)
			}
			r, c := H.Dims()
			dens := float64(H.NNZ()) / float64(r*c) * 100
			log.Printf("H-%d carregada CSR (%dx%d, %.1f%% nnz, %.1f MB) em %v",
				id, r, c, dens, float64(H.MemBytes())/(1<<20), time.Since(t).Round(time.Millisecond))
			models[id] = H
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	otelShutdown, err := telemetry.Init(ctx, "cgnr-server-go")
	if err != nil {
		log.Fatalf("inicializando OpenTelemetry: %v", err)
	}
	defer func() {
		if err := otelShutdown(context.Background()); err != nil {
			log.Printf("encerrando OpenTelemetry: %v", err)
		}
	}()

	ctrl := server.Control{Enabled: *control, MaxQueue: *maxQueue, MaxWait: *maxWait, MaxMemMB: *maxMem}
	srv, err := server.New(models, ctrl, *workers)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("calibração (10 iterações): %v ms", srv.Estimates())
	log.Printf("servidor Go ouvindo em %s (controle de admissão: %v)", *addr, *control)

	httpSrv := &http.Server{Addr: *addr, Handler: srv.Handler()}
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpSrv.Shutdown(shutCtx); err != nil {
			log.Printf("encerrando servidor HTTP: %v", err)
		}
	}()

	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-shutdownDone
}
