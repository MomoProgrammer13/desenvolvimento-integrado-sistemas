// cgnr é o protótipo da etapa 3: carrega a matriz H de um modelo, reconstrói
// os sinais informados com o CGNR e mede tempo, CPU e memória.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"gonum.org/v1/gonum/floats"

	"cgnr-server/cgnr"
	"cgnr-server/linalg"
	"cgnr-server/metrics"
)

var defaultSignals = map[int]string{
	1: "G-1.csv,G-2.csv,A-60x60-1.csv",
	2: "g-30x30-1.csv,g-30x30-2.csv,A-30x30-1.csv",
}

// Image guarda os metadados exigidos para cada imagem reconstruída.
type Image struct {
	Cliente    string    `json:"cliente"`
	Sinal      string    `json:"sinal"`
	Algoritmo  string    `json:"algoritmo"`
	Modelo     int       `json:"modelo"`
	Ganho      bool      `json:"ganho"`
	Inicio     time.Time `json:"inicio"`
	Fim        time.Time `json:"fim"`
	DuracaoMs  float64   `json:"duracao_ms"`
	Iteracoes  int       `json:"iteracoes"`
	Epsilon    float64   `json:"epsilon"`
	Residuo    float64   `json:"residuo"`
	Lambda     float64   `json:"lambda"`
	Imagem     string    `json:"imagem"`
	ErroRel    *float64  `json:"erro_relativo,omitempty"`
	Correlacao *float64  `json:"correlacao,omitempty"`
}

func main() {
	modelID := flag.Int("model", 2, "modelo (1 = 60x60, 2 = 30x30)")
	dataDir := flag.String("data", "../data", "pasta com H-<modelo>.csv e os sinais")
	signals := flag.String("signals", "", "sinais separados por vírgula (padrão: os 3 do modelo)")
	gain := flag.Bool("gain", false, "aplicar o ganho de sinal antes de reconstruir")
	synthetic := flag.Bool("synthetic", false, "validar com uma imagem sintética conhecida (g = H·f)")
	norm := flag.Bool("norm", false, "estimar o fator de redução c = ‖HᵀH‖₂")
	outDir := flag.String("out", "../results/go", "pasta de saída")
	maxIter := flag.Int("maxiter", 10, "máximo de iterações")
	tol := flag.Float64("tol", 1e-4, "tolerância de |ε|")
	workers := flag.Int("workers", runtime.NumCPU(), "goroutines por produto matriz-vetor")
	scale := flag.Int("scale", 4, "ampliação do PNG (pixels por pixel da imagem)")
	flag.Parse()

	model, ok := cgnr.Models[*modelID]
	if !ok {
		fail(fmt.Errorf("modelo inválido: %d", *modelID))
	}
	if *signals == "" {
		*signals = defaultSignals[model.ID]
	}
	out := filepath.Join(*outDir, fmt.Sprintf("modelo%d", model.ID))
	must(os.MkdirAll(out, 0o755))

	sampler, err := metrics.Start(100*time.Millisecond, nil)
	must(err)
	total := time.Now()

	t := time.Now()
	H, err := linalg.LoadMatrix(filepath.Join(*dataDir, fmt.Sprintf("H-%d.csv", model.ID)))
	must(err)
	if r, c := H.Dims(); r != model.Rows || c != model.Cols {
		fail(fmt.Errorf("H tem %dx%d, esperado %dx%d", r, c, model.Rows, model.Cols))
	}
	fmt.Printf("H-%d carregada (%dx%d) em %v\n", model.ID, model.Rows, model.Cols, time.Since(t).Round(time.Millisecond))

	if *norm {
		t = time.Now()
		c := cgnr.ReductionFactor(H, 30, *workers)
		fmt.Printf("fator de redução c = ‖HᵀH‖₂ ≈ %.6e (%v)\n", c, time.Since(t).Round(time.Millisecond))
	}

	var images []Image
	reconstruct := func(name string, g []float64, truth []float64) {
		if *gain {
			g = cgnr.ApplyGain(g, model.S, model.N)
		}
		img := Image{Cliente: "prototipo-go", Sinal: name, Algoritmo: "CGNR", Modelo: model.ID, Ganho: *gain}
		img.Inicio = time.Now()
		res := cgnr.Solve(H, g, *maxIter, *tol, *workers)
		img.Fim = time.Now()
		img.DuracaoMs = float64(img.Fim.Sub(img.Inicio).Microseconds()) / 1000
		img.Iteracoes, img.Epsilon, img.Residuo, img.Lambda = res.Iterations, res.Epsilon, res.Residual, res.Lambda

		base := strings.TrimSuffix(name, ".csv")
		img.Imagem = base + ".png"
		must(cgnr.SavePNG(filepath.Join(out, img.Imagem), res.F, model.Side, *scale))
		must(saveVector(filepath.Join(out, base+"-f.csv"), res.F))
		if truth != nil {
			e, c := compare(res.F, truth)
			img.ErroRel, img.Correlacao = &e, &c
		}
		images = append(images, img)
		fmt.Printf("%-16s %2d iterações  ε=%.3e  %8.1f ms  -> %s\n", name, img.Iteracoes, img.Epsilon, img.DuracaoMs, img.Imagem)
	}

	if *synthetic {
		truth := phantom(model.Side)
		g := make([]float64, model.Rows)
		linalg.MulVec(H, truth, g, *workers)
		must(cgnr.SavePNG(filepath.Join(out, "sintetica-original.png"), truth, model.Side, *scale))
		reconstruct("sintetica.csv", g, truth)
		last := images[len(images)-1]
		fmt.Printf("sintética: erro relativo %.3f, correlação %.4f\n", *last.ErroRel, *last.Correlacao)
	} else {
		for _, name := range strings.Split(*signals, ",") {
			g, err := linalg.LoadCSV(filepath.Join(*dataDir, name))
			must(err)
			if r, _ := g.Dims(); r != model.Rows {
				fail(fmt.Errorf("%s tem %d linhas, esperado %d", name, r, model.Rows))
			}
			reconstruct(name, g.RawMatrix().Data, nil)
		}
	}

	elapsed := time.Since(total)
	samples := sampler.Stop()
	avgCPU, peakRSS := metrics.Summary(samples)
	must(metrics.SaveCSV(filepath.Join(out, "metricas.csv"), samples))
	must(saveJSON(filepath.Join(out, "resultados.json"), images))

	fmt.Printf("tempo total %v | CPU média %.1f%% | pico de memória %.0f MB | %d amostras\n",
		elapsed.Round(time.Millisecond), avgCPU, peakRSS, len(samples))
}

// phantom gera uma imagem de teste: fundo zero, um quadrado e um disco.
func phantom(side int) []float64 {
	f := make([]float64, side*side)
	for col := 0; col < side; col++ {
		for row := 0; row < side; row++ {
			x, y := float64(col)/float64(side), float64(row)/float64(side)
			v := 0.0
			if x > 0.2 && x < 0.45 && y > 0.25 && y < 0.75 {
				v = 1
			}
			if math.Hypot(x-0.68, y-0.5) < 0.14 {
				v = 0.6
			}
			f[col*side+row] = v
		}
	}
	return f
}

// compare devolve o erro relativo ‖f − t‖/‖t‖ e a correlação de Pearson entre f e t.
func compare(f, t []float64) (relErr, corr float64) {
	diff := make([]float64, len(f))
	floats.SubTo(diff, f, t)
	relErr = floats.Norm(diff, 2) / floats.Norm(t, 2)
	mf, mt := floats.Sum(f)/float64(len(f)), floats.Sum(t)/float64(len(t))
	var sft, sff, stt float64
	for i := range f {
		a, b := f[i]-mf, t[i]-mt
		sft, sff, stt = sft+a*b, sff+a*a, stt+b*b
	}
	return relErr, sft / math.Sqrt(sff*stt)
}

func saveVector(path string, v []float64) error {
	var b strings.Builder
	for _, x := range v {
		fmt.Fprintf(&b, "%.17g\n", x)
	}
	return os.WriteFile(path, []byte(b.String()), 0o644)
}

func saveJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o644)
}

func must(err error) {
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "erro:", err)
	os.Exit(1)
}
