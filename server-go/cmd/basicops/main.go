// basicops executa as operações básicas da etapa 2 (MN = M*N, aM = a*M, Ma = M*a)
// a partir de arquivos CSV e, se informado, compara com os resultados esperados.
package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"gonum.org/v1/gonum/mat"

	"cgnr-server/linalg"
)

func main() {
	pathM := flag.String("M", "", "CSV da matriz M")
	pathN := flag.String("N", "", "CSV da matriz N")
	pathA := flag.String("a", "", "CSV do escalar ou vetor a")
	expMN := flag.String("expMN", "", "CSV esperado para MN (opcional)")
	expAM := flag.String("expaM", "", "CSV esperado para aM (opcional)")
	expMA := flag.String("expMa", "", "CSV esperado para Ma (opcional)")
	outDir := flag.String("out", "out-go", "pasta de saída")
	flag.Float64Var(&tol, "tol", 1e-9, "tolerância relativa na comparação")
	flag.Float64Var(&atol, "atol", 0, "tolerância absoluta (ex.: 0.005 se o esperado tem 2 casas decimais)")
	flag.Parse()

	if *pathM == "" || *pathN == "" || *pathA == "" {
		flag.Usage()
		os.Exit(2)
	}
	M := must(linalg.LoadCSV(*pathM))
	N := must(linalg.LoadCSV(*pathN))
	a := must(linalg.LoadCSV(*pathA))
	fmt.Printf("M: %s  N: %s  a: %s\n", dims(M), dims(N), dims(a))

	if err := os.MkdirAll(*outDir, 0o755); err != nil {
		fail(err)
	}
	ok := true
	ok = run("MN", func() (*mat.Dense, error) { return linalg.Mul(M, N) }, *expMN, *outDir) && ok
	ok = run("aM", func() (*mat.Dense, error) { return linalg.Mul(orientLeft(a, M), M) }, *expAM, *outDir) && ok
	ok = run("Ma", func() (*mat.Dense, error) { return linalg.Mul(M, orientRight(a, M)) }, *expMA, *outDir) && ok
	if !ok {
		os.Exit(1)
	}
}

// orientLeft usa aᵀ em a*M quando a é um vetor coluna com o tamanho de rows(M),
// já que vetores são gravados em CSV como coluna.
func orientLeft(a, M mat.Matrix) mat.Matrix {
	ar, ac := a.Dims()
	mr, _ := M.Dims()
	if ac == 1 && ar == mr && ar != 1 && mr != 1 {
		fmt.Println("aM: a é vetor coluna, usando aᵀ (vetor linha) * M")
		return a.T()
	}
	return a
}

// orientRight usa aᵀ em M*a quando a é um vetor linha com o tamanho de cols(M).
func orientRight(a, M mat.Matrix) mat.Matrix {
	ar, ac := a.Dims()
	_, mc := M.Dims()
	if ar == 1 && ac == mc && ac != 1 && mc != 1 {
		fmt.Println("Ma: a é vetor linha, usando M * aᵀ (vetor coluna)")
		return a.T()
	}
	return a
}

// Tolerâncias da comparação: o resultado é aceito se a diferença máxima
// for <= atol OU se a diferença relativa for <= tol.
var tol, atol float64

func run(name string, op func() (*mat.Dense, error), expected, outDir string) bool {
	start := time.Now()
	res, err := op()
	elapsed := time.Since(start)
	if err != nil {
		fmt.Printf("%s: ERRO %v\n", name, err)
		return false
	}
	out := filepath.Join(outDir, name+".csv")
	if err := linalg.SaveCSV(out, res); err != nil {
		fail(err)
	}
	fmt.Printf("%s: %s em %v -> %s\n", name, dims(res), elapsed, out)

	if expected == "" {
		return true
	}
	exp := must(linalg.LoadCSV(expected))
	diff, err := linalg.MaxAbsDiff(res, exp)
	if err != nil {
		fmt.Printf("%s: FALHOU %v\n", name, err)
		return false
	}
	scale := mat.Norm(exp, 1)
	if scale == 0 {
		scale = 1
	}
	if diff > atol && diff/scale > tol {
		fmt.Printf("%s: FALHOU diferença máx %.3e (relativa %.3e)\n", name, diff, diff/scale)
		return false
	}
	fmt.Printf("%s: OK diferença máx %.3e\n", name, diff)
	return true
}

func dims(m mat.Matrix) string {
	r, c := m.Dims()
	return fmt.Sprintf("%dx%d", r, c)
}

func must(m *mat.Dense, err error) *mat.Dense {
	if err != nil {
		fail(err)
	}
	return m
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "erro:", err)
	os.Exit(1)
}
