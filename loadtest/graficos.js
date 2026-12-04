// Gera gráficos SVG (CPU, memória e fila ao longo do tempo) comparando os
// servidores Go e Node em cada cenário do teste de saturação, e uma tabela
// resumo em Markdown.
// Uso: node graficos.js [../results/saturacao]
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? '../results/saturacao';
const SERVERS = [
  { key: 'go', label: 'Go', color: '#2563eb' },
  { key: 'node', label: 'Node', color: '#ea580c' },
];
const PANELS = [
  { col: 1, title: 'CPU (% da máquina)', fixedMax: 100 },
  { col: 2, title: 'Memória RSS (MB)' },
  { col: 3, title: 'Imagens na fila' },
];

const scenarios = [...new Set(fs.readdirSync(dir)
  .filter((d) => /^(go|node)-[A-Z]-/.test(d))
  .map((d) => d.replace(/^(go|node)-/, '')))].sort();

const rows = [];
for (const sc of scenarios) {
  const series = SERVERS.map((s) => {
    const file = path.join(dir, `${s.key}-${sc}`, 'relatorio-servidor.json');
    const resumo = path.join(dir, `${s.key}-${sc}`, 'resumo.json');
    if (!fs.existsSync(file)) return null;
    const rep = JSON.parse(fs.readFileSync(file, 'utf8'));
    rows.push({ cenario: sc, ...JSON.parse(fs.readFileSync(resumo, 'utf8')) });
    return { ...s, samples: rep.amostras };
  }).filter(Boolean);
  fs.writeFileSync(path.join(dir, `grafico-${sc}.svg`), chart(sc, series));
}
fs.writeFileSync(path.join(dir, 'resumo.md'), table(rows));
console.log(`${scenarios.length} gráficos e resumo.md em ${dir}`);

function chart(title, series) {
  const W = 720;
  const PH = 150; // altura de cada painel
  const M = { l: 56, r: 16, t: 34, gap: 34 };
  const H = M.t + PANELS.length * (PH + M.gap) + 24;
  const tMax = Math.max(1, ...series.flatMap((s) => s.samples.map((x) => x[0])));
  const x = (t) => M.l + (t / tMax) * (W - M.l - M.r);
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif" font-size="11">`;
  svg += `<rect width="${W}" height="${H}" fill="#ffffff"/>`;
  svg += `<text x="${M.l}" y="18" font-size="13" font-weight="600" fill="#111827">${title}</text>`;
  series.forEach((s, i) => {
    const lx = W - M.r - 130 + i * 65;
    svg += `<rect x="${lx}" y="9" width="14" height="3" fill="${s.color}"/><text x="${lx + 18}" y="14" fill="#374151">${s.label}</text>`;
  });
  PANELS.forEach((p, k) => {
    const top = M.t + k * (PH + M.gap) + 24;
    const step = niceStep((p.fixedMax ?? Math.max(1, ...series.flatMap((s) => s.samples.map((v) => v[p.col])))) / 5);
    const yMax = step * 5;
    // Limita ao topo do painel (a CPU amostrada às vezes passa um pouco de 100%).
    const y = (v) => top + PH - (Math.min(v, yMax) / yMax) * PH;
    svg += `<text x="${M.l}" y="${top - 8}" fill="#374151" font-weight="600">${p.title}</text>`;
    for (let g = 0; g <= 5; g++) {
      const v = step * g;
      svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/>`;
      svg += `<text x="${M.l - 6}" y="${y(v) + 4}" text-anchor="end" fill="#6b7280">${fmt(v)}</text>`;
    }
    for (let g = 0; g <= 5; g++) {
      const t = (tMax * g) / 5;
      svg += `<text x="${x(t)}" y="${top + PH + 14}" text-anchor="middle" fill="#6b7280">${t.toFixed(0)} s</text>`;
    }
    for (const s of series) {
      const pts = s.samples.map((v) => `${x(v[0]).toFixed(1)},${y(v[p.col]).toFixed(1)}`).join(' ');
      svg += `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="1.5" stroke-linejoin="round"/>`;
    }
  });
  return svg + '</svg>\n';
}

// Menor passo "redondo" (1, 2, 5 × 10ⁿ) que seja >= v.
function niceStep(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v);
}

function fmt(v) {
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
}

function table(rows) {
  const n = (v, d = 0) => (v ?? 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
  const lines = [
    '| Cenário | Servidor | Imagens | 503 | Tempo total (s) | Reconstrução média (ms) | Espera média (ms) | Latência p95 (s) | Fila média | Fila moda | CPU média | Memória pico (MB) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of rows) {
    lines.push(`| ${r.cenario} | ${r.servidor} | ${r.sucesso}/${r.envios} | ${r.respostas_503} | ${n(r.servidor_tempo_total_s, 1)} | ` +
      `${n(r.servidor_reconstrucao_media_ms)} | ${n(r.servidor_espera_media_ms)} | ${n(r.latencia_p95_ms / 1000, 1)} | ` +
      `${n(r.fila_media, 1)} | ${r.fila_moda} | ${n(r.cpu_media_pct)}% | ${n(r.memoria_pico_mb)} |`);
  }
  return lines.join('\n') + '\n';
}
