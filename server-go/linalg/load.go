package linalg

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unsafe"

	"gonum.org/v1/gonum/mat"
)

// LoadMatrix carrega uma matriz grande (ex.: H) a partir do CSV, usando um cache
// binário ao lado do arquivo (<nome>.bin). O cache é criado na primeira leitura
// e reaproveitado enquanto for mais novo que o CSV.
//
// Formato do .bin (o mesmo do servidor Node): int64 linhas, int64 colunas e os
// valores float64, todos little-endian, em ordem row-major.
func LoadMatrix(csvPath string) (*mat.Dense, error) {
	binPath := strings.TrimSuffix(csvPath, ".csv") + ".bin"
	if fresh(binPath, csvPath) {
		return loadBin(binPath)
	}
	m, err := loadLargeCSV(csvPath)
	if err != nil {
		return nil, err
	}
	if err := saveBin(binPath, m); err != nil {
		return nil, fmt.Errorf("gravando cache %s: %w", binPath, err)
	}
	return m, nil
}

func fresh(binPath, csvPath string) bool {
	bin, err := os.Stat(binPath)
	if err != nil {
		return false
	}
	csv, err := os.Stat(csvPath)
	return err != nil || !bin.ModTime().Before(csv.ModTime())
}

// loadLargeCSV faz como LoadCSV, mas conta as linhas antes para alocar a matriz
// uma única vez (evita picos de memória com a H de 1,4 GB). Só aceita vírgula.
func loadLargeCSV(path string) (*mat.Dense, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 1<<20)
	first, err := br.ReadString('\n')
	if err != nil && err != io.EOF {
		return nil, err
	}
	cols := len(strings.Split(strings.TrimRight(first, "\r\n"), ","))
	rows, err := countLines(f)
	if err != nil {
		return nil, err
	}

	data := make([]float64, rows*cols)
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<26)
	i := 0
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if line == "" {
			continue
		}
		if i >= rows {
			return nil, fmt.Errorf("%s: mais linhas que o esperado", path)
		}
		row := data[i*cols : (i+1)*cols]
		j := 0
		for rest, done := line, false; !done; j++ {
			field := rest
			if k := strings.IndexByte(rest, ','); k >= 0 {
				field, rest = rest[:k], rest[k+1:]
			} else {
				done = true
			}
			if j >= cols {
				return nil, fmt.Errorf("%s: linha %d tem mais de %d colunas", path, i+1, cols)
			}
			if field != "0" {
				v, err := strconv.ParseFloat(field, 64)
				if err != nil {
					return nil, fmt.Errorf("%s: linha %d: %w", path, i+1, err)
				}
				row[j] = v
			}
		}
		if j != cols {
			return nil, fmt.Errorf("%s: linha %d tem %d colunas, esperado %d", path, i+1, j, cols)
		}
		i++
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return mat.NewDense(i, cols, data[:i*cols]), nil
}

// countLines conta as linhas não vazias do arquivo inteiro.
func countLines(f *os.File) (int, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return 0, err
	}
	buf := make([]byte, 1<<20)
	n, last := 0, byte('\n')
	for {
		k, err := f.Read(buf)
		if k > 0 {
			n += bytes.Count(buf[:k], []byte{'\n'})
			last = buf[k-1]
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, err
		}
	}
	if last != '\n' {
		n++
	}
	return n, nil
}

func saveBin(path string, m *mat.Dense) error {
	raw := m.RawMatrix()
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := binary.Write(f, binary.LittleEndian, [2]int64{int64(raw.Rows), int64(raw.Cols)}); err != nil {
		return err
	}
	if _, err := f.Write(asBytes(raw.Data[:raw.Rows*raw.Cols])); err != nil {
		return err
	}
	return f.Close()
}

func loadBin(path string) (*mat.Dense, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var dims [2]int64
	if err := binary.Read(f, binary.LittleEndian, &dims); err != nil {
		return nil, err
	}
	data := make([]float64, dims[0]*dims[1])
	if _, err := io.ReadFull(bufio.NewReaderSize(f, 1<<22), asBytes(data)); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return mat.NewDense(int(dims[0]), int(dims[1]), data), nil
}

// asBytes reinterpreta o slice de float64 como bytes, sem cópia (amd64 é little-endian).
func asBytes(v []float64) []byte {
	if len(v) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&v[0])), len(v)*8)
}
