package cgnr

import (
	"math"
	"os"
	"strconv"
	"strings"
	"testing"

	"gonum.org/v1/gonum/mat"

	"cgnr-server/linalg"
)

func TestSolveCGNRAndCGNESynthetic(t *testing.T) {
	// Sistema sobre-determinado simples (4x3) com solução exata f = [1, 2, -1]
	H := mat.NewDense(4, 3, []float64{
		3, 1, 0,
		0, 4, 1,
		1, 0, 2,
		2, 1, 1,
	})
	fTrue := []float64{1, 2, -1}
	g := make([]float64, 4)
	for r := 0; r < 4; r++ {
		for c := 0; c < 3; c++ {
			g[r] += H.At(r, c) * fTrue[c]
		}
	}

	resNR := Solve(H, g, 10, 1e-12, 2)
	resNE := SolveCGNE(H, g, 10, 1e-12, 2)

	for i, want := range fTrue {
		if math.Abs(resNR.F[i]-want) > 1e-6 {
			t.Fatalf("CGNR f[%d] = %v, want %v", i, resNR.F[i], want)
		}
	}
	if resNE.Iterations == 0 || resNE.Residual >= math.Sqrt(g[0]*g[0]+g[1]*g[1]+g[2]*g[2]+g[3]*g[3]) {
		t.Fatalf("CGNE não reduziu resíduo: it=%d res=%v", resNE.Iterations, resNE.Residual)
	}
}

func TestZeroSignalSafety(t *testing.T) {
	H := mat.NewDense(3, 2, []float64{1, 0, 0, 1, 1, 1})
	g := []float64{0, 0, 0}

	resNR := Solve(H, g, 10, 1e-4, 1)
	resNE := SolveCGNE(H, g, 10, 1e-4, 1)

	for i, v := range resNR.F {
		if math.IsNaN(v) || v != 0 {
			t.Fatalf("CGNR zero signal f[%d] = %v", i, v)
		}
	}
	for i, v := range resNE.F {
		if math.IsNaN(v) || v != 0 {
			t.Fatalf("CGNE zero signal f[%d] = %v", i, v)
		}
	}
}

func TestCGNEMatchesNodeOnModel2(t *testing.T) {
	if _, err := os.Stat("../../data/H-2.csv"); err != nil {
		t.Skip("dados experimentais H-2 não encontrados")
	}
	H, err := linalg.LoadMatrix("../../data/H-2.csv")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("../../data/g-30x30-1.csv")
	if err != nil {
		t.Fatal(err)
	}
	var g []float64
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		v, err := strconv.ParseFloat(line, 64)
		if err != nil {
			t.Fatal(err)
		}
		g = append(g, v)
	}
	ne := SolveCGNE(H, g, 10, 1e-4, 4)
	if ne.Iterations != 2 {
		t.Fatalf("CGNE iterations = %d, want 2", ne.Iterations)
	}
	if math.Abs(ne.Residual-0.0000835307064973568) > 1e-12 {
		t.Fatalf("CGNE residual mismatch Go=%v vs Node=0.0000835307064973568", ne.Residual)
	}
	if math.Abs(ne.F[0]-0.00225560262792572) > 1e-12 || math.Abs(ne.F[450]-(-0.001205774864980972)) > 1e-12 {
		t.Fatalf("CGNE pixel mismatch Go=(%v, %v)", ne.F[0], ne.F[450])
	}

	// Verifica equivalência exata entre CSR e Densa (CGNR e CGNE)
	Hcsr, err := linalg.LoadCSR("../../data/H-2.csv")
	if err != nil {
		t.Fatal(err)
	}
	nrDense := Solve(H, g, 10, 1e-4, 4)
	nrCSR := SolveOp(Hcsr, g, 10, 1e-4, 4)
	neCSR := SolveCGNEOp(Hcsr, g, 10, 1e-4, 4)

	if nrCSR.Iterations != nrDense.Iterations || neCSR.Iterations != ne.Iterations {
		t.Fatalf("iterações CSR vs Densa divergiram")
	}
	for i := range nrDense.F {
		if math.Abs(nrCSR.F[i]-nrDense.F[i]) > 1e-12 {
			t.Fatalf("CGNR CSR vs Densa divergiu no pixel %d: %v vs %v", i, nrCSR.F[i], nrDense.F[i])
		}
		if math.Abs(neCSR.F[i]-ne.F[i]) > 1e-12 {
			t.Fatalf("CGNE CSR vs Densa divergiu no pixel %d: %v vs %v", i, neCSR.F[i], ne.F[i])
		}
	}
}
