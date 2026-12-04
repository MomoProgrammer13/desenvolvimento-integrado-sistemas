export type ColorMap = 'grayscale' | 'ultrasound' | 'inferno';

function mapColor(t: number, cmap: ColorMap): [number, number, number] {
  const v = Math.max(0, Math.min(1, t));
  if (cmap === 'grayscale') {
    const g = Math.round(v * 255);
    return [g, g, g];
  }
  if (cmap === 'ultrasound') {
    // Escala médica azul-escuro -> ciano -> branco
    const r = Math.round(Math.pow(v, 2.2) * 245);
    const g = Math.round(Math.pow(v, 1.05) * 248);
    const b = Math.round(Math.min(1, v * 1.45) * 255);
    return [r, g, b];
  }
  // Inferno simplificado: preto -> roxo -> laranja -> amarelo-claro
  const r = Math.round(Math.min(1, v * 1.9) * 255);
  const g = Math.round(Math.pow(v, 1.8) * 240);
  const b = Math.round(Math.sin(v * Math.PI) * 140 + Math.pow(v, 4) * 190);
  return [r, Math.min(255, g), Math.min(255, b)];
}

/**
 * Renderiza o vetor f (side×side em ordem de coluna: f[col * side + row])
 * normalizando [min, max] para [0, 255] diretamente no canvas.
 */
export function renderImageToCanvas(
  canvas: HTMLCanvasElement,
  f: number[],
  side: number,
  options: { colorMap?: ColorMap; invert?: boolean; scale?: number } = {},
): void {
  const colorMap = options.colorMap ?? 'grayscale';
  const invert = options.invert ?? false;
  const scale = options.scale ?? 1;

  const width = side * scale;
  canvas.width = width;
  canvas.height = width;

  const ctx = canvas.getContext('2d');
  if (!ctx || !f.length) return;

  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < f.length; i++) {
    const val = f[i]!;
    if (val < lo) lo = val;
    if (val > hi) hi = val;
  }
  const span = hi - lo || 1;

  const imgData = ctx.createImageData(width, width);
  const data = imgData.data;

  for (let y = 0; y < width; y++) {
    const row = Math.floor(y / scale);
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / scale);
      const raw = f[col * side + row] ?? lo;
      let norm = (raw - lo) / span;
      if (invert) norm = 1 - norm;
      const [r, g, b] = mapColor(norm, colorMap);
      const p = (y * width + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

export function renderImageToDataUrl(
  f: number[],
  side: number,
  options: { colorMap?: ColorMap; invert?: boolean; scale?: number } = {},
): string {
  const canvas = document.createElement('canvas');
  renderImageToCanvas(canvas, f, side, options);
  return canvas.toDataURL('image/png');
}

export function downloadDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

export function downloadTextFile(content: string, filename: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
