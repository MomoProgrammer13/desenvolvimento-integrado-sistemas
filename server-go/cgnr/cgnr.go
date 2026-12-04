// Package cgnr implementa a reconstrução de imagens pelo método CGNR
// (Conjugate Gradient Normal Residual, Saad 2003, p. 266).
package cgnr

import (
	"math"

	"gonum.org/v1/gonum/floats"
	"gonum.org/v1/gonum/mat"

	"cgnr-server/linalg"
)

// Model descreve as dimensões de um modelo de aquisição.
type Model struct {
	ID   int
	Rows int // S*N, tamanho do sinal g
	Cols int // pixels da imagem
	S    int // amostras do sinal
	N    int // elementos sensores
	Side int // lado da imagem quadrada
}

var Models = map[int]Model{
	1: {ID: 1, Rows: 50816, Cols: 3600, S: 794, N: 64, Side: 60},
	2: {ID: 2, Rows: 27904, Cols: 900, S: 436, N: 64, Side: 30},
}

// Result é o resultado de uma reconstrução.
type Result struct {
	F          []float64 // imagem reconstruída (vetor coluna, Side*Side)
	Iterations int
	Epsilon    float64 // |‖r_{i+1}‖₂ − ‖r_i‖₂| na última iteração
	Residual   float64 // ‖r‖₂ final
	Lambda     float64 // coeficiente de regularização: max|Hᵀg| · 0,10
}

// Solve executa o CGNR até |ε| < tol ou até maxIter iterações (matriz densa).
func Solve(H *mat.Dense, g []float64, maxIter int, tol float64, workers int) Result {
	return SolveOp(linalg.DenseOp{Dense: H}, g, maxIter, tol, workers)
}

// SolveOp executa o CGNR sobre qualquer MatrixOp (CSR esparsa ou DenseOp).
func SolveOp(H linalg.MatrixOp, g []float64, maxIter int, tol float64, workers int) Result {
	rows, cols := H.Dims()
	f := make([]float64, cols)
	r := append([]float64(nil), g...) // r0 = g − H·f0, com f0 = 0
	z := make([]float64, cols)
	w := make([]float64, rows)

	// Transposta implícita (z0 = Hᵀ·r0): não transpomos nem duplicamos a matriz H
	// em memória; MulVecT calcula o produto pela transposta diretamente sobre H.
	H.MulVecT(r, z, workers) // z0 = Hᵀ·r0
	p := append([]float64(nil), z...)
	zNorm2 := floats.Dot(z, z)
	rNorm := floats.Norm(r, 2)
	res := Result{F: f, Lambda: maxAbs(z) * 0.10, Residual: rNorm}

	for i := 0; i < maxIter; i++ {
		H.MulVec(p, w, workers) // w = H·p
		wNorm2 := floats.Dot(w, w)
		if wNorm2 == 0 || zNorm2 == 0 {
			break
		}
		alpha := zNorm2 / wNorm2
		floats.AddScaled(f, alpha, p)  // f = f + α·p
		floats.AddScaled(r, -alpha, w) // r = r − α·w

		newNorm := floats.Norm(r, 2)
		res.Epsilon = math.Abs(newNorm - rNorm)
		res.Residual = newNorm
		res.Iterations = i + 1
		rNorm = newNorm
		if res.Epsilon < tol {
			break
		}

		// Transposta implícita a cada iteração (z = Hᵀ·r), sem copiar/transpor H em RAM.
		H.MulVecT(r, z, workers) // z = Hᵀ·r
		newZNorm2 := floats.Dot(z, z)
		beta := newZNorm2 / zNorm2
		zNorm2 = newZNorm2
		for j := range p { // p = z + β·p
			p[j] = z[j] + beta*p[j]
		}
	}
	return res
}

// SolveCGNE executa o CGNE sobre matriz densa.
func SolveCGNE(H *mat.Dense, g []float64, maxIter int, tol float64, workers int) Result {
	return SolveCGNEOp(linalg.DenseOp{Dense: H}, g, maxIter, tol, workers)
}

// SolveCGNEOp executa o CGNE (Conjugate Gradient Method Normal Error) sobre
// qualquer MatrixOp (CSR esparsa ou DenseOp) até |ε| < tol ou maxIter iterações:
//
//	f0 = 0, r0 = g − H·f0, p0 = Hᵀ·r0
//	α_i = (r_iᵀ·r_i) / (p_iᵀ·p_i)
//	f_{i+1} = f_i + α_i·p_i
//	r_{i+1} = r_i − α_i·H·p_i
//	β_i = (r_{i+1}ᵀ·r_{i+1}) / (r_iᵀ·r_i)
//	p_{i+1} = Hᵀ·r_{i+1} + β_i·p_i
func SolveCGNEOp(H linalg.MatrixOp, g []float64, maxIter int, tol float64, workers int) Result {
	rows, cols := H.Dims()
	f := make([]float64, cols)
	r := append([]float64(nil), g...) // r0 = g − H·f0, com f0 = 0
	p := make([]float64, cols)
	z := make([]float64, cols)
	w := make([]float64, rows)

	// Transposta implícita (p0 = Hᵀ·r0): calcula o produto por Hᵀ direto sobre H,
	// sem alocar nem transpor a matriz fisicamente em memória.
	H.MulVecT(r, p, workers) // p0 = Hᵀ·r0
	rNorm2 := floats.Dot(r, r)
	rNorm := math.Sqrt(rNorm2)
	res := Result{F: f, Lambda: maxAbs(p) * 0.10, Residual: rNorm}

	for i := 0; i < maxIter; i++ {
		pNorm2 := floats.Dot(p, p)
		if pNorm2 == 0 || rNorm2 == 0 {
			break
		}
		H.MulVec(p, w, workers) // w = H·p
		alpha := rNorm2 / pNorm2
		floats.AddScaled(f, alpha, p)  // f = f + α·p
		floats.AddScaled(r, -alpha, w) // r = r − α·H·p

		newRNorm2 := floats.Dot(r, r)
		newNorm := math.Sqrt(newRNorm2)
		res.Epsilon = math.Abs(newNorm - rNorm)
		res.Residual = newNorm
		res.Iterations = i + 1
		rNorm = newNorm
		if res.Epsilon < tol || newRNorm2 == 0 {
			break
		}

		beta := newRNorm2 / rNorm2
		rNorm2 = newRNorm2
		// Transposta implícita a cada iteração (z = Hᵀ·r_{i+1}), usando a própria matriz H.
		H.MulVecT(r, z, workers) // z = Hᵀ·r_{i+1}
		for j := range p {       // p = Hᵀ·r_{i+1} + β·p
			p[j] = z[j] + beta*p[j]
		}
	}
	return res
}

// ApplyGain devolve uma cópia de g com o ganho γ_l = 100 + (1/20)·l·√l aplicado
// a cada amostra l (1..S) de cada sensor c (1..N). O sinal é o vetor de uma
// matriz S×N em ordem de coluna: g[(c−1)·S + (l−1)].
func ApplyGain(g []float64, S, N int) []float64 {
	out := make([]float64, len(g))
	for c := 0; c < N; c++ {
		for l := 1; l <= S; l++ {
			gamma := 100 + float64(l)*math.Sqrt(float64(l))/20
			k := c*S + l - 1
			out[k] = g[k] * gamma
		}
	}
	return out
}

// ReductionFactor estima c = ‖HᵀH‖₂ (maior autovalor de HᵀH) por iteração
// de potência, sem montar HᵀH explicitamente.
func ReductionFactor(H *mat.Dense, iters, workers int) float64 {
	rows, cols := H.Dims()
	v := make([]float64, cols)
	for j := range v {
		v[j] = 1
	}
	floats.Scale(1/floats.Norm(v, 2), v)
	w := make([]float64, rows)
	u := make([]float64, cols)
	lambda := 0.0
	for k := 0; k < iters; k++ {
		linalg.MulVec(H, v, w, workers)  // w = H·v
		linalg.MulVecT(H, w, u, workers) // u = Hᵀ·H·v
		lambda = floats.Norm(u, 2)
		if lambda == 0 {
			return 0
		}
		floats.ScaleTo(v, 1/lambda, u)
	}
	return lambda
}

func maxAbs(v []float64) float64 {
	m := 0.0
	for _, x := range v {
		m = math.Max(m, math.Abs(x))
	}
	return m
}
