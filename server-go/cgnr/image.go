package cgnr

import (
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
)

// SavePNG grava a imagem f (Side×Side, vetor em ordem de coluna) em tons de
// cinza, normalizando o intervalo [min, max] de f para [0, 255]. Cada pixel
// vira um quadrado scale×scale para facilitar a visualização.
func SavePNG(path string, f []float64, side, scale int) error {
	lo, hi := math.Inf(1), math.Inf(-1)
	for _, v := range f {
		lo, hi = math.Min(lo, v), math.Max(hi, v)
	}
	span := hi - lo
	if span == 0 {
		span = 1
	}
	img := image.NewGray(image.Rect(0, 0, side*scale, side*scale))
	for col := 0; col < side; col++ {
		for row := 0; row < side; row++ {
			v := (f[col*side+row] - lo) / span
			gray := color.Gray{Y: uint8(math.Round(v * 255))}
			for dx := 0; dx < scale; dx++ {
				for dy := 0; dy < scale; dy++ {
					img.SetGray(col*scale+dx, row*scale+dy, gray)
				}
			}
		}
	}
	out, err := os.Create(path)
	if err != nil {
		return err
	}
	defer out.Close()
	if err := png.Encode(out, img); err != nil {
		return err
	}
	return out.Close()
}
