// blasbench verifica se o gonum atende as operações exigidas pelo CGNR
// (H*p e Hᵀ*r) nas dimensões reais dos modelos 1 e 2, usando dados aleatórios.
package main

import (
	"flag"
	"fmt"
	"math"
	"math/rand"
	"runtime"
	"sync"
	"time"

	"gonum.org/v1/gonum/blas"
	"gonum.org/v1/gonum/blas/blas64"
	"gonum.org/v1/gonum/mat"
)

var models = map[int][2]int{
	1: {50816, 3600}, // 60x60 pixels, S=794, N=64
	2: {27904, 900},  // 30x30 pixels, S=436, N=64
}

func main() {
	model := flag.Int("model", 2, "modelo (1 ou 2)")
	reps := flag.Int("reps", 5, "repetições por operação")
	flag.Parse()

	dims, ok := models[*model]
	if !ok {
		panic("modelo inválido")
	}
	rows, cols := dims[0], dims[1]
	workers := runtime.NumCPU()

	fmt.Printf("Go %s | GOMAXPROCS=%d | modelo %d: H %dx%d (%.0f MB float64)\n",
		runtime.Version(), workers, *model, rows, cols, float64(rows*cols*8)/(1<<20))

	rng := rand.New(rand.NewSource(42))
	data := make([]float64, rows*cols)
	for i := range data {
		data[i] = rng.Float64()
	}
	H := mat.NewDense(rows, cols, data)
	p := randVec(rng, cols)
	r := randVec(rng, rows)

	// gonum: BLAS Dgemv puro Go (single thread).
	w1 := mat.NewVecDense(rows, nil)
	z1 := mat.NewVecDense(cols, nil)
	bench("gonum   H*p ", *reps, func() { w1.MulVec(H, p) })
	bench("gonum   Hᵀ*r", *reps, func() { z1.MulVec(H.T(), r) })

	// Versão paralela: divide as linhas de H entre goroutines e chama Dgemv em cada bloco.
	w2 := make([]float64, rows)
	z2 := make([]float64, cols)
	bench("paralelo H*p ", *reps, func() { parMulVec(H, p.RawVector().Data, w2, workers) })
	bench("paralelo Hᵀ*r", *reps, func() { parMulVecT(H, r.RawVector().Data, z2, workers) })

	fmt.Printf("diferença máx H*p : %.3e\n", maxDiff(w1.RawVector().Data, w2))
	fmt.Printf("diferença máx Hᵀ*r: %.3e\n", maxDiff(z1.RawVector().Data, z2))

	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	fmt.Printf("memória do heap: %.0f MB\n", float64(ms.HeapAlloc)/(1<<20))
}

func randVec(rng *rand.Rand, n int) *mat.VecDense {
	v := make([]float64, n)
	for i := range v {
		v[i] = rng.Float64()
	}
	return mat.NewVecDense(n, v)
}

func bench(name string, reps int, f func()) {
	f() // aquecimento
	start := time.Now()
	for i := 0; i < reps; i++ {
		f()
	}
	fmt.Printf("%s: %8.2f ms/op\n", name, float64(time.Since(start).Microseconds())/1000/float64(reps))
}

// parMulVec calcula y = H*x dividindo as linhas de H em blocos.
func parMulVec(H *mat.Dense, x, y []float64, workers int) {
	raw := H.RawMatrix()
	var wg sync.WaitGroup
	chunk := (raw.Rows + workers - 1) / workers
	for start := 0; start < raw.Rows; start += chunk {
		end := min(start+chunk, raw.Rows)
		wg.Add(1)
		go func(start, end int) {
			defer wg.Done()
			block := blas64.General{Rows: end - start, Cols: raw.Cols, Stride: raw.Stride, Data: raw.Data[start*raw.Stride:]}
			blas64.Gemv(blas.NoTrans, 1, block, blas64.Vector{N: raw.Cols, Inc: 1, Data: x}, 0,
				blas64.Vector{N: end - start, Inc: 1, Data: y[start:end]})
		}(start, end)
	}
	wg.Wait()
}

// parMulVecT calcula y = Hᵀ*x: cada goroutine acumula a contribuição do seu
// bloco de linhas num vetor parcial, e os parciais são somados no final.
func parMulVecT(H *mat.Dense, x, y []float64, workers int) {
	raw := H.RawMatrix()
	chunk := (raw.Rows + workers - 1) / workers
	partials := make([][]float64, 0, workers)
	var wg sync.WaitGroup
	var mu sync.Mutex
	for start := 0; start < raw.Rows; start += chunk {
		end := min(start+chunk, raw.Rows)
		wg.Add(1)
		go func(start, end int) {
			defer wg.Done()
			part := make([]float64, raw.Cols)
			block := blas64.General{Rows: end - start, Cols: raw.Cols, Stride: raw.Stride, Data: raw.Data[start*raw.Stride:]}
			blas64.Gemv(blas.Trans, 1, block, blas64.Vector{N: end - start, Inc: 1, Data: x[start:end]}, 0,
				blas64.Vector{N: raw.Cols, Inc: 1, Data: part})
			mu.Lock()
			partials = append(partials, part)
			mu.Unlock()
		}(start, end)
	}
	wg.Wait()
	for j := range y {
		y[j] = 0
	}
	for _, part := range partials {
		for j, v := range part {
			y[j] += v
		}
	}
}

func maxDiff(a, b []float64) float64 {
	d := 0.0
	for i := range a {
		d = math.Max(d, math.Abs(a[i]-b[i]))
	}
	return d
}
