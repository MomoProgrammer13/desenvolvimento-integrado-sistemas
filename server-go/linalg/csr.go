package linalg

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unsafe"

	"gonum.org/v1/gonum/mat"
)

// MatrixOp abstrai uma matriz capaz de executar H·x e Hᵀ·x em paralelo
// (implementada por CSR e por DenseOp).
type MatrixOp interface {
	Dims() (int, int)
	MulVec(x, y []float64, workers int)
	MulVecT(x, y []float64, workers int)
}

// DenseOp adapta *mat.Dense para a interface MatrixOp.
type DenseOp struct {
	*mat.Dense
}

func (d DenseOp) MulVec(x, y []float64, workers int)  { MulVec(d.Dense, x, y, workers) }
func (d DenseOp) MulVecT(x, y []float64, workers int) { MulVecT(d.Dense, x, y, workers) }

// CSR guarda uma matriz esparsa em formato Compressed Sparse Row.
// Valores não nulos da linha i ficam em Vals[RowPtr[i]:RowPtr[i+1]] com colunas
// correspondentes em ColIdx[RowPtr[i]:RowPtr[i+1]].
type CSR struct {
	Rows   int
	Cols   int
	RowPtr []uint32
	ColIdx []uint32
	Vals   []float64
}

func (m *CSR) Dims() (int, int) { return m.Rows, m.Cols }
func (m *CSR) NNZ() int         { return len(m.Vals) }

// MemBytes devolve a memória ocupada pelos vetores internos da matriz CSR.
func (m *CSR) MemBytes() int64 {
	return int64(len(m.RowPtr))*4 + int64(len(m.ColIdx))*4 + int64(len(m.Vals))*8
}

// DenseToCSR converte uma matriz densa em CSR descartando zeros exatos.
func DenseToCSR(H *mat.Dense) *CSR {
	raw := H.RawMatrix()
	rows, cols := raw.Rows, raw.Cols
	rowPtr := make([]uint32, rows+1)
	nnz := 0
	for i := 0; i < rows; i++ {
		off := i * raw.Stride
		for j := 0; j < cols; j++ {
			if raw.Data[off+j] != 0 {
				nnz++
			}
		}
		rowPtr[i+1] = uint32(nnz)
	}
	colIdx := make([]uint32, nnz)
	vals := make([]float64, nnz)
	k := 0
	for i := 0; i < rows; i++ {
		off := i * raw.Stride
		for j := 0; j < cols; j++ {
			if v := raw.Data[off+j]; v != 0 {
				colIdx[k] = uint32(j)
				vals[k] = v
				k++
			}
		}
	}
	return &CSR{Rows: rows, Cols: cols, RowPtr: rowPtr, ColIdx: colIdx, Vals: vals}
}

// LoadCSR carrega a matriz H em formato esparso CSR usando cache binário (<nome>.csr)
// compartilhado com o servidor Node. Se o .csr não existir ou estiver desatualizado:
//   - se existir um .bin atualizado, faz conversão streaming sem alocar a matriz densa;
//   - caso contrário, lê o CSV linha a linha direto para CSR.
//
// Formato do .csr (little-endian):
//
//	int64 rows, int64 cols, int64 nnz,
//	uint32[rows+1] rowPtr, uint32[nnz] colIdx, float64[nnz] vals.
func LoadCSR(csvPath string) (*CSR, error) {
	base := strings.TrimSuffix(csvPath, ".csv")
	csrPath := base + ".csr"
	if fresh(csrPath, csvPath) {
		return loadCSRBin(csrPath)
	}
	binPath := base + ".bin"
	var m *CSR
	var err error
	if fresh(binPath, csvPath) {
		m, err = binToCSRStreaming(binPath)
	} else {
		m, err = loadLargeCSVToCSR(csvPath)
	}
	if err != nil {
		return nil, err
	}
	if err := saveCSRBin(csrPath, m); err != nil {
		return nil, fmt.Errorf("gravando cache %s: %w", csrPath, err)
	}
	return m, nil
}

// binToCSRStreaming converte um cache denso .bin para CSR em duas passagens
// lendo bloco a bloco, sem alocar a matriz densa inteira em RAM.
func binToCSRStreaming(binPath string) (*CSR, error) {
	f, err := os.Open(binPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var header [2]int64
	if err := binary.Read(f, binary.LittleEndian, &header); err != nil {
		return nil, err
	}
	rows, cols := int(header[0]), int(header[1])
	rowPtr := make([]uint32, rows+1)

	const blockRows = 512
	rowBuf := make([]float64, blockRows*cols)
	rawBuf := unsafe.Slice((*byte)(unsafe.Pointer(&rowBuf[0])), len(rowBuf)*8)

	// Passagem 1: conta não-zeros por linha
	var nnz uint32
	for r := 0; r < rows; r += blockRows {
		nRows := min(blockRows, rows-r)
		nBytes := nRows * cols * 8
		if _, err := io.ReadFull(f, rawBuf[:nBytes]); err != nil {
			return nil, fmt.Errorf("%s (pass 1): %w", binPath, err)
		}
		for i := 0; i < nRows; i++ {
			off := i * cols
			for j := 0; j < cols; j++ {
				if rowBuf[off+j] != 0 {
					nnz++
				}
			}
			rowPtr[r+i+1] = nnz
		}
	}

	// Passagem 2: preenche colIdx e vals
	if _, err := f.Seek(16, io.SeekStart); err != nil {
		return nil, err
	}
	colIdx := make([]uint32, nnz)
	vals := make([]float64, nnz)
	var k uint32
	for r := 0; r < rows; r += blockRows {
		nRows := min(blockRows, rows-r)
		nBytes := nRows * cols * 8
		if _, err := io.ReadFull(f, rawBuf[:nBytes]); err != nil {
			return nil, fmt.Errorf("%s (pass 2): %w", binPath, err)
		}
		for i := 0; i < nRows; i++ {
			off := i * cols
			for j := 0; j < cols; j++ {
				if v := rowBuf[off+j]; v != 0 {
					colIdx[k] = uint32(j)
					vals[k] = v
					k++
				}
			}
		}
	}
	return &CSR{Rows: rows, Cols: cols, RowPtr: rowPtr, ColIdx: colIdx, Vals: vals}, nil
}

func loadLargeCSVToCSR(path string) (*CSR, error) {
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

	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	rowPtr := make([]uint32, rows+1)
	colIdx := make([]uint32, 0, rows*cols/5)
	vals := make([]float64, 0, rows*cols/5)

	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<26)
	i := 0
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if line == "" {
			continue
		}
		j := 0
		for start := 0; ; {
			end := strings.IndexByte(line[start:], ',')
			var tok string
			if end < 0 {
				tok = line[start:]
			} else {
				tok = line[start : start+end]
			}
			if tok != "0" {
				v, err := strconv.ParseFloat(tok, 64)
				if err != nil {
					return nil, fmt.Errorf("%s:%d:%d: %w", path, i+1, j+1, err)
				}
				if v != 0 {
					colIdx = append(colIdx, uint32(j))
					vals = append(vals, v)
				}
			}
			j++
			if end < 0 {
				break
			}
			start += end + 1
		}
		if j != cols {
			return nil, fmt.Errorf("%s:%d: %d colunas, esperado %d", path, i+1, j, cols)
		}
		i++
		rowPtr[i] = uint32(len(vals))
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if i != rows {
		return nil, fmt.Errorf("%s: %d linhas lidas, esperado %d", path, i, rows)
	}
	return &CSR{Rows: rows, Cols: cols, RowPtr: rowPtr, ColIdx: colIdx, Vals: vals}, nil
}

func saveCSRBin(path string, m *CSR) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()

	header := [3]int64{int64(m.Rows), int64(m.Cols), int64(len(m.Vals))}
	if err := binary.Write(f, binary.LittleEndian, header); err != nil {
		return err
	}
	if err := writeAll(f, u32Bytes(m.RowPtr)); err != nil {
		return err
	}
	if err := writeAll(f, u32Bytes(m.ColIdx)); err != nil {
		return err
	}
	return writeAll(f, f64Bytes(m.Vals))
}

func loadCSRBin(path string) (*CSR, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var header [3]int64
	if err := binary.Read(f, binary.LittleEndian, &header); err != nil {
		return nil, err
	}
	rows, cols, nnz := int(header[0]), int(header[1]), int(header[2])
	rowPtr := make([]uint32, rows+1)
	colIdx := make([]uint32, nnz)
	vals := make([]float64, nnz)

	if err := readAll(f, u32Bytes(rowPtr)); err != nil {
		return nil, err
	}
	if err := readAll(f, u32Bytes(colIdx)); err != nil {
		return nil, err
	}
	if err := readAll(f, f64Bytes(vals)); err != nil {
		return nil, err
	}
	return &CSR{Rows: rows, Cols: cols, RowPtr: rowPtr, ColIdx: colIdx, Vals: vals}, nil
}

func u32Bytes(s []uint32) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*4)
}

func f64Bytes(s []float64) []byte {
	if len(s) == 0 {
		return nil
	}
	return unsafe.Slice((*byte)(unsafe.Pointer(&s[0])), len(s)*8)
}

func writeAll(w io.Writer, b []byte) error {
	const chunk = 1 << 28
	for off := 0; off < len(b); off += chunk {
		end := min(off+chunk, len(b))
		if _, err := w.Write(b[off:end]); err != nil {
			return err
		}
	}
	return nil
}

func readAll(r io.Reader, b []byte) error {
	const chunk = 1 << 28
	for off := 0; off < len(b); off += chunk {
		end := min(off+chunk, len(b))
		if _, err := io.ReadFull(r, b[off:end]); err != nil {
			return err
		}
	}
	return nil
}

// nnzRanges divide [0, rows) em até workers intervalos balanceados pelo número
// de elementos não nulos, evitando desbalanceamento entre núcleos.
func nnzRanges(rowPtr []uint32, workers int) [][2]int {
	rows := len(rowPtr) - 1
	if rows <= 0 {
		return nil
	}
	if workers <= 1 || rows < workers {
		return [][2]int{{0, rows}}
	}
	totalNNZ := rowPtr[rows]
	if totalNNZ == 0 {
		return [][2]int{{0, rows}}
	}
	ranges := make([][2]int, 0, workers)
	prev := 0
	for w := 1; w < workers; w++ {
		target := uint32(math.Round(float64(totalNNZ) * float64(w) / float64(workers)))
		idx := sort.Search(rows+1, func(i int) bool { return rowPtr[i] >= target })
		if idx > rows {
			idx = rows
		}
		if idx > prev {
			ranges = append(ranges, [2]int{prev, idx})
			prev = idx
		}
	}
	if prev < rows {
		ranges = append(ranges, [2]int{prev, rows})
	}
	return ranges
}

// MulVec calcula y = H·x em paralelo percorrendo apenas os elementos não nulos.
func (m *CSR) MulVec(x, y []float64, workers int) {
	ranges := nnzRanges(m.RowPtr, workers)
	rowPtr, colIdx, vals := m.RowPtr, m.ColIdx, m.Vals

	var wg sync.WaitGroup
	for _, rg := range ranges {
		wg.Add(1)
		go func(start, end int) {
			defer wg.Done()
			for i := start; i < end; i++ {
				var s float64
				p0, p1 := rowPtr[i], rowPtr[i+1]
				for k := p0; k < p1; k++ {
					s += vals[k] * x[colIdx[k]]
				}
				y[i] = s
			}
		}(rg[0], rg[1])
	}
	wg.Wait()
}

// MulVecT calcula y = Hᵀ·x em paralelo SEM transpor nem duplicar H em memória.
// Em vez de montar Hᵀ, percorremos as linhas originais de H: cada elemento não nulo
// H[i, j] multiplica x[i] e acumula na posição da coluna j (ou seja, y[j] += H[i,j]·x[i],
// que é a definição exata de (Hᵀ·x)[j]). Cada goroutine usa um acumulador local
// (que cabe na cache L1) para evitar disputa de escrita, e os parciais são somados no fim.
func (m *CSR) MulVecT(x, y []float64, workers int) {
	ranges := nnzRanges(m.RowPtr, workers)
	rowPtr, colIdx, vals := m.RowPtr, m.ColIdx, m.Vals
	cols := m.Cols

	partials := make([][]float64, len(ranges))
	var wg sync.WaitGroup
	for w, rg := range ranges {
		wg.Add(1)
		go func(w, start, end int) {
			defer wg.Done()
			acc := make([]float64, cols)
			for i := start; i < end; i++ {
				xi := x[i]
				if xi == 0 {
					continue
				}
				p0, p1 := rowPtr[i], rowPtr[i+1]
				for k := p0; k < p1; k++ {
					// H[i, col] * x[i] acumulado em acc[col] realiza o produto pela transposta Hᵀ·x.
					acc[colIdx[k]] += vals[k] * xi
				}
			}
			partials[w] = acc
		}(w, rg[0], rg[1])
	}
	wg.Wait()

	// Redução final: soma os acumuladores parciais de cada goroutine no vetor de saída y.
	clear(y)
	for _, part := range partials {
		for j, v := range part {
			y[j] += v
		}
	}
}
