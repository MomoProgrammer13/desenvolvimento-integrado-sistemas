import fs from 'node:fs';
import path from 'node:path';

export interface SignalDefinition {
  file: string;
  modelo: 1 | 2;
  rows: number;
  S: number;
  N: number;
  side: number;
  available: boolean;
  sizeBytes: number;
}

const KNOWN_SIGNALS: Array<Omit<SignalDefinition, 'available' | 'sizeBytes'>> = [
  { file: 'G-1.csv', modelo: 1, rows: 50816, S: 794, N: 64, side: 60 },
  { file: 'G-2.csv', modelo: 1, rows: 50816, S: 794, N: 64, side: 60 },
  { file: 'A-60x60-1.csv', modelo: 1, rows: 50816, S: 794, N: 64, side: 60 },
  { file: 'g-30x30-1.csv', modelo: 2, rows: 27904, S: 436, N: 64, side: 30 },
  { file: 'g-30x30-2.csv', modelo: 2, rows: 27904, S: 436, N: 64, side: 30 },
  { file: 'A-30x30-1.csv', modelo: 2, rows: 27904, S: 436, N: 64, side: 30 },
];

export default defineEventHandler(() => {
  const config = useRuntimeConfig();
  const dataDir = config.dataDir as string;

  const signals: SignalDefinition[] = KNOWN_SIGNALS.map((sig) => {
    const fullPath = path.join(dataDir, sig.file);
    let available = false;
    let sizeBytes = 0;
    try {
      const stat = fs.statSync(fullPath);
      available = stat.isFile();
      sizeBytes = stat.size;
    } catch {
      available = false;
    }
    return { ...sig, available, sizeBytes };
  });

  return {
    dataDir,
    signals,
  };
});
