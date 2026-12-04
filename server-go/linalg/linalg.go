// Package linalg reúne a leitura de matrizes em CSV e as operações básicas
// (produto matricial e produto por escalar) sobre o gonum.
package linalg

import (
	"bufio"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"

	"gonum.org/v1/gonum/mat"
)

// LoadCSV lê uma matriz de um arquivo texto. Aceita vírgula, ponto e vírgula,
// tabulação ou espaços como separador; cada linha do arquivo é uma linha da matriz.
func LoadCSV(path string) (*mat.Dense, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var data []float64
	rows, cols := 0, -1
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<30)
	for sc.Scan() {
		fields := strings.FieldsFunc(sc.Text(), func(r rune) bool {
			return r == ',' || r == ';' || r == ' ' || r == '\t' || r == '\r'
		})
		if len(fields) == 0 {
			continue
		}
		if cols == -1 {
			cols = len(fields)
		} else if len(fields) != cols {
			return nil, fmt.Errorf("%s: linha %d tem %d colunas, esperado %d", path, rows+1, len(fields), cols)
		}
		for _, s := range fields {
			v, err := strconv.ParseFloat(s, 64)
			if err != nil {
				return nil, fmt.Errorf("%s: linha %d: %w", path, rows+1, err)
			}
			data = append(data, v)
		}
		rows++
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if rows == 0 {
		return nil, fmt.Errorf("%s: arquivo vazio", path)
	}
	return mat.NewDense(rows, cols, data), nil
}

// SaveCSV grava a matriz separando as colunas por vírgula.
func SaveCSV(path string, m mat.Matrix) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	r, c := m.Dims()
	for i := 0; i < r; i++ {
		for j := 0; j < c; j++ {
			if j > 0 {
				w.WriteByte(',')
			}
			w.WriteString(strconv.FormatFloat(m.At(i, j), 'g', -1, 64))
		}
		w.WriteByte('\n')
	}
	return w.Flush()
}

// IsScalar indica se a matriz é 1x1.
func IsScalar(m mat.Matrix) bool {
	r, c := m.Dims()
	return r == 1 && c == 1
}

// Mul calcula A*B seguindo as regras da álgebra linear: se um dos operandos
// for 1x1 ele é tratado como escalar; caso contrário exige cols(A) == rows(B).
func Mul(a, b mat.Matrix) (*mat.Dense, error) {
	var out mat.Dense
	switch {
	case IsScalar(a):
		out.Scale(a.At(0, 0), b)
	case IsScalar(b):
		out.Scale(b.At(0, 0), a)
	default:
		ar, ac := a.Dims()
		br, bc := b.Dims()
		if ac != br {
			return nil, fmt.Errorf("dimensões incompatíveis: (%dx%d) * (%dx%d)", ar, ac, br, bc)
		}
		out.Mul(a, b)
	}
	return &out, nil
}

// MaxAbsDiff devolve a maior diferença absoluta entre duas matrizes de mesmas dimensões.
func MaxAbsDiff(a, b mat.Matrix) (float64, error) {
	ar, ac := a.Dims()
	br, bc := b.Dims()
	if ar != br || ac != bc {
		return 0, fmt.Errorf("dimensões diferentes: %dx%d e %dx%d", ar, ac, br, bc)
	}
	d := 0.0
	for i := 0; i < ar; i++ {
		for j := 0; j < ac; j++ {
			d = math.Max(d, math.Abs(a.At(i, j)-b.At(i, j)))
		}
	}
	return d, nil
}
