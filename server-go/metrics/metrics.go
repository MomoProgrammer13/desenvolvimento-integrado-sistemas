// Package metrics amostra periodicamente o uso de CPU e memória do próprio
// processo e, opcionalmente, o tamanho da fila de reconstrução.
package metrics

import (
	"fmt"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

// Sample é uma medida num instante.
type Sample struct {
	Elapsed time.Duration
	CPU     float64 // % da máquina inteira (100% = todos os núcleos ocupados)
	RSSMB   float64 // memória residente do processo, em MB
	Queue   int     // imagens na fila de reconstrução
}

// Sampler coleta amostras em segundo plano até Stop ser chamado.
type Sampler struct {
	proc    *process.Process
	queue   func() int
	mu      sync.Mutex
	start   time.Time
	samples []Sample
	stop    chan struct{}
	done    sync.WaitGroup
}

// Start inicia a coleta com o intervalo informado. queue pode ser nil.
func Start(interval time.Duration, queue func() int) (*Sampler, error) {
	p, err := process.NewProcess(int32(os.Getpid()))
	if err != nil {
		return nil, err
	}
	s := &Sampler{proc: p, queue: queue, start: time.Now(), stop: make(chan struct{})}
	s.done.Add(1)
	go s.loop(interval)
	return s, nil
}

func (s *Sampler) loop(interval time.Duration) {
	defer s.done.Done()
	ncpu := float64(runtime.NumCPU())
	lastCPU, lastT := s.cpuSeconds(), time.Now()
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-s.stop:
			return
		case now := <-tick.C:
			cpu := s.cpuSeconds()
			x := Sample{CPU: (cpu - lastCPU) / now.Sub(lastT).Seconds() / ncpu * 100}
			lastCPU, lastT = cpu, now
			if mem, err := s.proc.MemoryInfo(); err == nil {
				x.RSSMB = float64(mem.RSS) / (1 << 20)
			}
			if s.queue != nil {
				x.Queue = s.queue()
			}
			s.mu.Lock()
			x.Elapsed = now.Sub(s.start)
			s.samples = append(s.samples, x)
			s.mu.Unlock()
		}
	}
}

func (s *Sampler) cpuSeconds() float64 {
	t, err := s.proc.Times()
	if err != nil {
		return 0
	}
	return t.User + t.System
}

// Stop encerra a coleta e devolve as amostras.
func (s *Sampler) Stop() []Sample {
	close(s.stop)
	s.done.Wait()
	return s.Samples()
}

// Samples devolve uma cópia das amostras coletadas até agora.
func (s *Sampler) Samples() []Sample {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Sample(nil), s.samples...)
}

// Latest devolve a amostra mais recente (zero se ainda não houver).
func (s *Sampler) Latest() Sample {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.samples) == 0 {
		return Sample{}
	}
	return s.samples[len(s.samples)-1]
}

// Reset descarta as amostras e reinicia a contagem de tempo.
func (s *Sampler) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.samples = nil
	s.start = time.Now()
}

// Summary resume as amostras: CPU média e pico de memória.
func Summary(samples []Sample) (avgCPU, peakRSS float64) {
	for _, x := range samples {
		avgCPU += x.CPU
		peakRSS = max(peakRSS, x.RSSMB)
	}
	if len(samples) > 0 {
		avgCPU /= float64(len(samples))
	}
	return avgCPU, peakRSS
}

// QueueStats devolve a média e a moda do tamanho da fila nas amostras.
func QueueStats(samples []Sample) (mean float64, mode int) {
	counts := map[int]int{}
	for _, x := range samples {
		mean += float64(x.Queue)
		counts[x.Queue]++
	}
	if len(samples) > 0 {
		mean /= float64(len(samples))
	}
	best := -1
	for q, n := range counts {
		if n > best || (n == best && q < mode) {
			mode, best = q, n
		}
	}
	return mean, mode
}

// SaveCSV grava as amostras (tempo em segundos, CPU %, memória MB, fila).
func SaveCSV(path string, samples []Sample) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	fmt.Fprintln(f, "tempo_s,cpu_pct,rss_mb,fila")
	for _, x := range samples {
		fmt.Fprintf(f, "%.3f,%.2f,%.1f,%d\n", x.Elapsed.Seconds(), x.CPU, x.RSSMB, x.Queue)
	}
	return f.Close()
}
