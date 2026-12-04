package linalg

import (
	"sync"

	"gonum.org/v1/gonum/blas"
	"gonum.org/v1/gonum/blas/blas64"
	"gonum.org/v1/gonum/mat"
)

// MulVec calcula y = H*x dividindo as linhas de H entre goroutines; cada uma
// chama o Dgemv do gonum no seu bloco.
func MulVec(H *mat.Dense, x, y []float64, workers int) {
	raw := H.RawMatrix()
	forBlocks(raw.Rows, workers, func(_, start, end int) {
		blas64.Gemv(blas.NoTrans, 1, block(raw, start, end), vec(x), 0, vec(y[start:end]))
	})
}

// MulVecT calcula y = Hᵀ*x no modo denso (-dense) SEM transpor H em memória:
// passa a flag blas.Trans para o Dgemv do BLAS ler cada bloco de linhas como transposto.
// Cada goroutine acumula a contribuição do seu bloco num vetor parcial e soma tudo no fim.
func MulVecT(H *mat.Dense, x, y []float64, workers int) {
	raw := H.RawMatrix()
	partials := make([][]float64, workers)
	forBlocks(raw.Rows, workers, func(w, start, end int) {
		part := make([]float64, raw.Cols)
		// blas.Trans faz o BLAS multiplicar pela transposta direto sobre a matriz original H.
		blas64.Gemv(blas.Trans, 1, block(raw, start, end), vec(x[start:end]), 0, vec(part))
		partials[w] = part
	})
	clear(y)
	for _, part := range partials {
		for j, v := range part {
			y[j] += v
		}
	}
}

// forBlocks divide [0, n) em até workers blocos contíguos e executa fn em paralelo.
func forBlocks(n, workers int, fn func(w, start, end int)) {
	chunk := (n + workers - 1) / workers
	var wg sync.WaitGroup
	for w, start := 0, 0; start < n; w, start = w+1, start+chunk {
		end := min(start+chunk, n)
		wg.Add(1)
		go func(w, start, end int) {
			defer wg.Done()
			fn(w, start, end)
		}(w, start, end)
	}
	wg.Wait()
}

func block(raw blas64.General, start, end int) blas64.General {
	return blas64.General{Rows: end - start, Cols: raw.Cols, Stride: raw.Stride, Data: raw.Data[start*raw.Stride:]}
}

func vec(x []float64) blas64.Vector {
	return blas64.Vector{N: len(x), Inc: 1, Data: x}
}
