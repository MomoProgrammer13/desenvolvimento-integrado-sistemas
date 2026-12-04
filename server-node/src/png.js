// Gravação de PNG em tons de cinza (8 bits) usando só o zlib do Node.
import fs from 'node:fs';
import zlib from 'node:zlib';

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
}

// Grava a imagem f (side×side, vetor em ordem de coluna) normalizando o
// intervalo [min, max] para [0, 255]. Cada pixel vira um quadrado scale×scale.
export function savePNG(path, f, side, scale = 1) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of f) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  const span = hi - lo || 1;
  const width = side * scale;
  const raw = Buffer.alloc((width + 1) * width); // 1 byte de filtro por linha
  for (let y = 0; y < width; y++) {
    const row = Math.floor(y / scale);
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / scale);
      raw[y * (width + 1) + 1 + x] = Math.round(((f[col * side + row] - lo) / span) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(width, 4);
  ihdr[8] = 8; // bits por amostra
  ihdr[9] = 0; // tons de cinza
  fs.writeFileSync(path, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}
