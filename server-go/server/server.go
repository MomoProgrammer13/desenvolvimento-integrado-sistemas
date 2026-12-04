// Package server expõe a reconstrução CGNR por HTTP, com uma fila de
// reconstrução e um controle de admissão para evitar a saturação.
package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/grafana/pyroscope-go"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"

	"cgnr-server/cgnr"
	"cgnr-server/linalg"
	"cgnr-server/metrics"
)

// Control são os limites do controle de admissão. Com Enabled = false toda
// requisição é aceita e a fila cresce sem limite.
type Control struct {
	Enabled  bool          `json:"ativo"`
	MaxQueue int           `json:"fila_max"`
	MaxWait  time.Duration `json:"-"`
	MaxMemMB float64       `json:"memoria_max_mb"`
}

// Image é a resposta de uma reconstrução, com os metadados exigidos.
type Image struct {
	Cliente       string    `json:"cliente"`
	Sinal         string    `json:"sinal"`
	Algoritmo     string    `json:"algoritmo"`
	Modelo        int       `json:"modelo"`
	Chegada       time.Time `json:"chegada"`
	Inicio        time.Time `json:"inicio"`
	Fim           time.Time `json:"fim"`
	EsperaMs      float64   `json:"espera_ms"`
	DuracaoMs     float64   `json:"duracao_ms"`
	Iteracoes     int       `json:"iteracoes"`
	Epsilon       float64   `json:"epsilon"`
	Residuo       float64   `json:"residuo"`
	FilaNaChegada int       `json:"fila_na_chegada"`
	Lado          int       `json:"lado"`
	F             []float64 `json:"f"`
}

type model struct {
	cgnr.Model
	H linalg.MatrixOp
}

type job struct {
	img      Image
	g        []float64
	ctx      context.Context
	traceCtx context.Context
	done     chan Image
}

// Server guarda as matrizes carregadas, a fila e as estatísticas.
type Server struct {
	models  map[int]*model
	ctrl    Control
	workers int
	sampler *metrics.Sampler

	tracer         trace.Tracer
	reconCounter   metric.Int64Counter
	durationHist   metric.Float64Histogram
	waitHist       metric.Float64Histogram
	iterationsHist metric.Int64Histogram

	mu          sync.Mutex
	cond        *sync.Cond
	queue       []*job
	reserved    int         // vagas reservadas enquanto o corpo HTTP está sendo lido
	reservedMod map[int]int // vagas reservadas por modelo para cálculo de espera
	running     int
	estimate    map[int]float64 // tempo médio (EWMA) de reconstrução por modelo, em ms
	completed   int
	rejected    int
	cancelled   int
	sumDuration float64
	sumWait     float64
	first, last time.Time
}

// New cria o servidor e inicia o worker de reconstrução e a amostragem de métricas.
func New(models map[int]linalg.MatrixOp, ctrl Control, workers int) (*Server, error) {
	s := &Server{
		models:      map[int]*model{},
		ctrl:        ctrl,
		workers:     workers,
		estimate:    map[int]float64{},
		reservedMod: map[int]int{},
		tracer:      otel.Tracer("cgnr-server-go"),
	}
	if err := s.initMetrics(); err != nil {
		return nil, err
	}
	for id, H := range models {
		meta, ok := cgnr.Models[id]
		if !ok {
			rows, cols := H.Dims()
			side := int(math.Round(math.Sqrt(float64(cols))))
			meta = cgnr.Model{ID: id, Rows: rows, Cols: cols, Side: side}
		}
		m := &model{Model: meta, H: H}
		s.models[id] = m
		s.estimate[id] = s.calibrate(m)
	}
	s.cond = sync.NewCond(&s.mu)
	sampler, err := metrics.Start(100*time.Millisecond, s.queueLen)
	if err != nil {
		return nil, err
	}
	s.sampler = sampler
	// Uma reconstrução por vez: cada uma já usa todos os núcleos nos produtos
	// matriz-vetor, então rodar duas ao mesmo tempo só dividiria a CPU.
	go s.worker()
	return s, nil
}

func (s *Server) initMetrics() error {
	m := otel.Meter("cgnr-server-go")
	var err error
	if s.reconCounter, err = m.Int64Counter("cgnr.reconstructions",
		metric.WithDescription("Total de reconstruções processadas ou recusadas")); err != nil {
		return err
	}
	if s.durationHist, err = m.Float64Histogram("cgnr.reconstruction.duration",
		metric.WithDescription("Tempo de reconstrução no algoritmo CGNR/CGNE"),
		metric.WithUnit("ms")); err != nil {
		return err
	}
	if s.waitHist, err = m.Float64Histogram("cgnr.queue.wait",
		metric.WithDescription("Tempo de espera na fila FIFO"),
		metric.WithUnit("ms")); err != nil {
		return err
	}
	if s.iterationsHist, err = m.Int64Histogram("cgnr.reconstruction.iterations",
		metric.WithDescription("Número de iterações executadas por reconstrução")); err != nil {
		return err
	}

	qDepth, err := m.Int64ObservableGauge("cgnr.queue.depth", metric.WithDescription("Imagens aguardando na fila"))
	if err != nil {
		return err
	}
	qReserved, err := m.Int64ObservableGauge("cgnr.queue.reserved", metric.WithDescription("Vagas reservadas durante upload"))
	if err != nil {
		return err
	}
	wRunning, err := m.Int64ObservableGauge("cgnr.workers.running", metric.WithDescription("Workers em reconstrução"))
	if err != nil {
		return err
	}
	cpuGauge, err := m.Float64ObservableGauge("cgnr.process.cpu.utilization",
		metric.WithDescription("Uso médio de CPU do processo"), metric.WithUnit("%"))
	if err != nil {
		return err
	}
	rssGauge, err := m.Float64ObservableGauge("cgnr.process.memory.rss",
		metric.WithDescription("Memória residente RSS do processo"), metric.WithUnit("MiBy"))
	if err != nil {
		return err
	}

	_, err = m.RegisterCallback(func(_ context.Context, o metric.Observer) error {
		s.mu.Lock()
		qd, qr, wr := int64(len(s.queue)), int64(s.reserved), int64(s.running)
		s.mu.Unlock()
		o.ObserveInt64(qDepth, qd)
		o.ObserveInt64(qReserved, qr)
		o.ObserveInt64(wRunning, wr)
		if s.sampler != nil {
			latest := s.sampler.Latest()
			o.ObserveFloat64(cpuGauge, latest.CPU)
			o.ObserveFloat64(rssGauge, latest.RSSMB)
		}
		return nil
	}, qDepth, qReserved, wRunning, cpuGauge, rssGauge)
	return err
}

// calibrate mede quanto custa uma reconstrução completa (10 iterações) do modelo,
// usando o sinal g = H·1. Sem isso, o controle de admissão começaria com
// estimativa zero e aceitaria qualquer rajada inicial.
func (s *Server) calibrate(m *model) float64 {
	ones := make([]float64, m.Cols)
	for i := range ones {
		ones[i] = 1
	}
	g := make([]float64, m.Rows)
	m.H.MulVec(ones, g, s.workers)
	start := time.Now()
	cgnr.SolveOp(m.H, g, 10, 0, s.workers) // tolerância 0: sempre 10 iterações (pior caso)
	return ms(time.Since(start))
}

func (s *Server) queueLen() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.queue)
}

// Close encerra a amostragem de métricas em segundo plano.
func (s *Server) Close() {
	if s.sampler != nil {
		s.sampler.Stop()
	}
}

// Handler devolve as rotas HTTP do servidor instrumentadas com OpenTelemetry.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("POST /reconstruir", otelhttp.WithRouteTag("/reconstruir", http.HandlerFunc(s.handleReconstruct)))
	mux.Handle("GET /status", otelhttp.WithRouteTag("/status", http.HandlerFunc(s.handleStatus)))
	mux.Handle("GET /relatorio", otelhttp.WithRouteTag("/relatorio", http.HandlerFunc(s.handleReport)))
	mux.Handle("POST /reset", otelhttp.WithRouteTag("/reset", http.HandlerFunc(s.handleReset)))

	traced := otelhttp.NewHandler(
		mux,
		"http.server",
		otelhttp.WithSpanNameFormatter(func(_ string, r *http.Request) string {
			if _, pattern := mux.Handler(r); pattern != "" {
				return pattern
			}
			return r.Method
		}),
	)

	// CORS liberado para o cliente Nuxt, incluindo cabeçalhos W3C TraceContext.
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, traceparent, tracestate, baggage")
		w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
		w.Header().Set("Access-Control-Max-Age", "600")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		traced.ServeHTTP(w, r)
	})
}

// handleReconstruct recebe o sinal g como float64 little-endian no corpo e os
// metadados na query (?cliente=&sinal=&modelo=&algoritmo=CGNR|CGNE). Responde só
// quando a imagem fica pronta, ou 503 com Retry-After se o pedido for recusado.
func (s *Server) handleReconstruct(w http.ResponseWriter, r *http.Request) {
	span := trace.SpanFromContext(r.Context())
	q := r.URL.Query()
	id, _ := strconv.Atoi(q.Get("modelo"))
	m, ok := s.models[id]
	if !ok {
		httpError(w, http.StatusBadRequest, "modelo inválido ou não carregado: %q", q.Get("modelo"))
		return
	}
	alg := strings.ToUpper(strings.TrimSpace(q.Get("algoritmo")))
	if alg == "" {
		alg = "CGNR"
	}
	if alg != "CGNR" && alg != "CGNE" {
		httpError(w, http.StatusBadRequest, "algoritmo não suportado: %s (use CGNR ou CGNE)", alg)
		return
	}
	span.SetAttributes(
		attribute.Int("cgnr.modelo", id),
		attribute.String("cgnr.algoritmo", alg),
		attribute.String("cgnr.cliente", q.Get("cliente")),
		attribute.String("cgnr.sinal", q.Get("sinal")),
	)
	if r.ContentLength != int64(m.Rows*8) {
		httpError(w, http.StatusBadRequest, "corpo deve ter %d float64 (%d bytes), recebido %d bytes", m.Rows, m.Rows*8, r.ContentLength)
		return
	}

	if ok, retry, reason := s.admit(m); !ok {
		// Descarta o corpo antes de responder: se a conexão fosse fechada com o
		// sinal ainda chegando, o cliente receberia um "connection reset".
		io.Copy(io.Discard, r.Body)
		span.SetAttributes(attribute.Bool("cgnr.admission.accepted", false))
		span.AddEvent("admission.rejected", trace.WithAttributes(
			attribute.String("reason", reason),
			attribute.Int("retry_after", retry),
		))
		s.reconCounter.Add(r.Context(), 1, metric.WithAttributes(
			attribute.String("cgnr.algoritmo", alg),
			attribute.Int("cgnr.modelo", id),
			attribute.String("cgnr.status", "rejected"),
		))
		w.Header().Set("Retry-After", strconv.Itoa(retry))
		httpError(w, http.StatusServiceUnavailable, "%s", reason)
		return
	}
	span.SetAttributes(attribute.Bool("cgnr.admission.accepted", true))
	released := false
	defer func() {
		if !released {
			s.mu.Lock()
			s.reserved--
			s.reservedMod[m.ID]--
			s.mu.Unlock()
		}
	}()

	g := make([]float64, m.Rows)
	if err := binary.Read(r.Body, binary.LittleEndian, g); err != nil {
		span.RecordError(err)
		httpError(w, http.StatusBadRequest, "lendo o sinal: %v", err)
		return
	}

	traceCtx := trace.ContextWithSpanContext(context.Background(), trace.SpanContextFromContext(r.Context()))
	j := &job{
		img:      Image{Cliente: q.Get("cliente"), Sinal: q.Get("sinal"), Algoritmo: alg, Modelo: id, Chegada: time.Now(), Lado: m.Side},
		g:        g,
		ctx:      r.Context(),
		traceCtx: traceCtx,
		done:     make(chan Image, 1),
	}
	s.mu.Lock()
	s.reserved--
	s.reservedMod[m.ID]--
	released = true
	j.img.FilaNaChegada = len(s.queue)
	if s.first.IsZero() {
		s.first = j.img.Chegada
	}
	s.queue = append(s.queue, j)
	s.cond.Signal()
	s.mu.Unlock()
	span.SetAttributes(attribute.Int("cgnr.queue.depth_on_arrival", j.img.FilaNaChegada))

	select {
	case img := <-j.done:
		writeJSON(w, http.StatusOK, img)
	case <-r.Context().Done():
		// O cliente desistiu; o worker descarta o job quando chegar a vez dele.
		if err := r.Context().Err(); err != nil {
			span.RecordError(err)
		}
	}
}

// admit decide se um novo pedido pode entrar na fila e já reserva a vaga
// atomicamente enquanto o corpo HTTP é lido, evitando ultrapassar MaxQueue.
// Recusa quando:
//   - a fila (incluindo reservas) já tem MaxQueue imagens;
//   - o tempo estimado até a imagem ficar pronta passa de MaxWait;
//   - a memória do processo, somada ao novo sinal, passa de MaxMemMB.
//
// A estimativa usa o tempo médio recente de cada modelo (EWMA), somado para
// todas as imagens na fila, reservadas, a que está em execução e a nova.
func (s *Server) admit(m *model) (ok bool, retryAfter int, reason string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.ctrl.Enabled {
		s.reserved++
		s.reservedMod[m.ID]++
		return true, 0, ""
	}

	effectiveQueue := len(s.queue) + s.reserved
	waitMs := s.estimate[m.ID]
	if s.running > 0 {
		waitMs += s.avgEstimate()
	}
	for _, j := range s.queue {
		waitMs += s.estimate[j.img.Modelo]
	}
	for modID, cnt := range s.reservedMod {
		if cnt > 0 {
			waitMs += float64(cnt) * s.estimate[modID]
		}
	}
	retry := func(excessMs float64) int {
		return max(1, int(math.Ceil(excessMs/1000)))
	}

	if s.ctrl.MaxQueue > 0 && effectiveQueue >= s.ctrl.MaxQueue {
		s.rejected++
		return false, retry(s.avgEstimate()), fmt.Sprintf("fila cheia (%d imagens)", effectiveQueue)
	}
	if maxWait := float64(s.ctrl.MaxWait.Milliseconds()); maxWait > 0 && waitMs > maxWait {
		s.rejected++
		return false, retry(waitMs - maxWait), fmt.Sprintf("espera estimada de %.1f s acima do limite de %.1f s", waitMs/1000, maxWait/1000)
	}
	if s.ctrl.MaxMemMB > 0 {
		rss := s.sampler.Latest().RSSMB + float64(m.Rows*8)/(1<<20)
		if rss > s.ctrl.MaxMemMB {
			s.rejected++
			return false, retry(s.avgEstimate()), fmt.Sprintf("memória de %.0f MB acima do limite de %.0f MB", rss, s.ctrl.MaxMemMB)
		}
	}
	s.reserved++
	s.reservedMod[m.ID]++
	return true, 0, ""
}

// avgEstimate é a média das estimativas por modelo (0 enquanto não houver medidas).
func (s *Server) avgEstimate() float64 {
	sum, n := 0.0, 0
	for _, v := range s.estimate {
		sum += v
		n++
	}
	if n == 0 {
		return 0
	}
	return sum / float64(n)
}

func (s *Server) worker() {
	for {
		s.mu.Lock()
		for len(s.queue) == 0 {
			s.cond.Wait()
		}
		j := s.queue[0]
		s.queue = s.queue[1:]
		if j.ctx.Err() != nil {
			s.cancelled++
			s.mu.Unlock()
			s.reconCounter.Add(context.Background(), 1, metric.WithAttributes(
				attribute.String("cgnr.algoritmo", j.img.Algoritmo),
				attribute.Int("cgnr.modelo", j.img.Modelo),
				attribute.String("cgnr.status", "cancelled"),
			))
			continue
		}
		s.running++
		s.mu.Unlock()
		s.processJob(j)
	}
}

func (s *Server) processJob(j *job) {
	m := s.models[j.img.Modelo]
	img := j.img
	tCtx := j.traceCtx
	if tCtx == nil {
		tCtx = context.Background()
	}
	solveCtx, solveSpan := s.tracer.Start(
		tCtx,
		"cgnr.solve",
		trace.WithSpanKind(trace.SpanKindInternal),
		trace.WithAttributes(
			attribute.String("cgnr.algoritmo", img.Algoritmo),
			attribute.Int("cgnr.modelo", img.Modelo),
			attribute.String("cgnr.cliente", img.Cliente),
			attribute.String("cgnr.sinal", img.Sinal),
		),
	)
	defer solveSpan.End()

	if m == nil {
		err := fmt.Errorf("modelo não encontrado: %d", img.Modelo)
		solveSpan.RecordError(err)
		solveSpan.SetStatus(codes.Error, err.Error())
		s.mu.Lock()
		s.running--
		s.mu.Unlock()
		return
	}

	img.Inicio = time.Now()
	var res cgnr.Result
	// Propaga labels dinâmicas (algoritmo, modelo) e o contexto do span para
	// todas as goroutines de multiplicação matriz-vetor nos perfis do Pyroscope.
	pyroscope.TagWrapper(solveCtx, pyroscope.Labels(
		"algoritmo", img.Algoritmo,
		"modelo", strconv.Itoa(img.Modelo),
	), func(context.Context) {
		if img.Algoritmo == "CGNE" {
			res = cgnr.SolveCGNEOp(m.H, j.g, 10, 1e-4, s.workers)
		} else {
			res = cgnr.SolveOp(m.H, j.g, 10, 1e-4, s.workers)
		}
	})
	img.Fim = time.Now()
	img.EsperaMs = ms(img.Inicio.Sub(img.Chegada))
	img.DuracaoMs = ms(img.Fim.Sub(img.Inicio))
	img.Iteracoes, img.Epsilon, img.Residuo, img.F = res.Iterations, res.Epsilon, res.Residual, res.F

	solveSpan.SetAttributes(
		attribute.Int("cgnr.iteracoes", img.Iteracoes),
		attribute.Float64("cgnr.epsilon", img.Epsilon),
		attribute.Float64("cgnr.residuo", img.Residuo),
		attribute.Float64("cgnr.queue.wait_ms", img.EsperaMs),
		attribute.Float64("cgnr.duration_ms", img.DuracaoMs),
	)
	if err := j.ctx.Err(); err != nil {
		solveSpan.RecordError(err)
		solveSpan.SetStatus(codes.Error, err.Error())
		solveSpan.SetAttributes(attribute.Bool("cgnr.cancelled", true))
		s.reconCounter.Add(context.Background(), 1, metric.WithAttributes(
			attribute.String("cgnr.algoritmo", img.Algoritmo),
			attribute.Int("cgnr.modelo", img.Modelo),
			attribute.String("cgnr.status", "cancelled"),
		))
		s.mu.Lock()
		s.running--
		s.cancelled++
		s.mu.Unlock()
		return
	}
	if math.IsNaN(res.Residual) || math.IsInf(res.Residual, 0) {
		err := fmt.Errorf("resíduo numérico inválido: %v", res.Residual)
		solveSpan.RecordError(err)
		solveSpan.SetStatus(codes.Error, err.Error())
	} else {
		solveSpan.SetStatus(codes.Ok, "")
	}

	metricAttrs := metric.WithAttributes(
		attribute.String("cgnr.algoritmo", img.Algoritmo),
		attribute.Int("cgnr.modelo", img.Modelo),
	)
	s.reconCounter.Add(context.Background(), 1, metric.WithAttributes(
		attribute.String("cgnr.algoritmo", img.Algoritmo),
		attribute.Int("cgnr.modelo", img.Modelo),
		attribute.String("cgnr.status", "ok"),
	))
	s.durationHist.Record(context.Background(), img.DuracaoMs, metricAttrs)
	s.waitHist.Record(context.Background(), img.EsperaMs, metric.WithAttributes(attribute.Int("cgnr.modelo", img.Modelo)))
	s.iterationsHist.Record(context.Background(), int64(img.Iteracoes), metricAttrs)

	s.mu.Lock()
	s.running--
	s.completed++
	s.sumDuration += img.DuracaoMs
	s.sumWait += img.EsperaMs
	s.last = img.Fim
	if old, ok := s.estimate[img.Modelo]; ok {
		s.estimate[img.Modelo] = 0.7*old + 0.3*img.DuracaoMs
	} else {
		s.estimate[img.Modelo] = img.DuracaoMs
	}
	s.mu.Unlock()
	j.done <- img
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	latest := s.sampler.Latest()
	s.mu.Lock()
	defer s.mu.Unlock()
	est := map[string]float64{}
	for id, v := range s.estimate {
		est[strconv.Itoa(id)] = v
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"servidor": "go", "fila": len(s.queue), "executando": s.running,
		"concluidas": s.completed, "rejeitadas": s.rejected, "canceladas": s.cancelled,
		"estimativa_ms": est, "cpu_pct": latest.CPU, "rss_mb": latest.RSSMB,
		"controle": s.ctrl, "espera_max_s": s.ctrl.MaxWait.Seconds(),
	})
}

// handleReport devolve os dados do relatório comparativo desde o último /reset.
func (s *Server) handleReport(w http.ResponseWriter, _ *http.Request) {
	samples := s.sampler.Samples()
	avgCPU, peakRSS := metrics.Summary(samples)
	qMean, qMode := metrics.QueueStats(samples)
	series := make([][4]float64, len(samples))
	for i, x := range samples {
		series[i] = [4]float64{math.Round(x.Elapsed.Seconds()*1000) / 1000, math.Round(x.CPU*100) / 100, math.Round(x.RSSMB*10) / 10, float64(x.Queue)}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	total, avgDur, avgWait := 0.0, 0.0, 0.0
	if s.completed > 0 {
		total = s.last.Sub(s.first).Seconds()
		avgDur = s.sumDuration / float64(s.completed)
		avgWait = s.sumWait / float64(s.completed)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"servidor": "go", "controle": s.ctrl, "espera_max_s": s.ctrl.MaxWait.Seconds(),
		"imagens": s.completed, "rejeitadas": s.rejected, "canceladas": s.cancelled,
		"tempo_total_s": total, "tempo_medio_reconstrucao_ms": avgDur, "tempo_medio_espera_ms": avgWait,
		"fila_media": qMean, "fila_moda": qMode, "cpu_media_pct": avgCPU, "memoria_pico_mb": peakRSS,
		"amostras_colunas": []string{"tempo_s", "cpu_pct", "rss_mb", "fila"}, "amostras": series,
	})
}

// handleReset zera as estatísticas e as amostras (as matrizes continuam carregadas).
func (s *Server) handleReset(w http.ResponseWriter, _ *http.Request) {
	s.mu.Lock()
	s.completed, s.rejected, s.cancelled = 0, 0, 0
	s.sumDuration, s.sumWait = 0, 0
	s.first, s.last = time.Time{}, time.Time{}
	s.mu.Unlock()
	s.sampler.Reset()
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func httpError(w http.ResponseWriter, status int, format string, args ...any) {
	writeJSON(w, status, map[string]string{"erro": fmt.Sprintf(format, args...)})
}

// Estimates devolve a estimativa atual de tempo de reconstrução por modelo, em ms.
func (s *Server) Estimates() map[int]float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[int]float64{}
	for id, v := range s.estimate {
		out[id] = math.Round(v)
	}
	return out
}
