import { renderImageToDataUrl, type ColorMap } from './canvas';
import {
  fmtFullDateTime,
  fmtMs,
  fmtNum,
  fmtSci,
  fmtTimestamp,
  type DispatchRecord,
  type RunSummary,
  type ServerReport,
} from './cgnr';

function esc(str: string | number | null | undefined): string {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function niceStep(v: number): number {
  const safe = Math.max(1e-6, v);
  const p = 10 ** Math.floor(Math.log10(safe));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= safe) ?? safe;
}

function fmtAxis(v: number): string {
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '');
}

export interface ChartSeries {
  label: string;
  color: string;
  dashed?: boolean;
  samples: [number, number, number, number][];
}

export function buildServerChartsSvg(title: string, series: ChartSeries[]): string {
  const panels = [
    { col: 1 as const, title: 'CPU (% da máquina)', fixedMax: 100 },
    { col: 2 as const, title: 'Memória RSS (MB)', fixedMax: undefined },
    { col: 3 as const, title: 'Imagens na fila', fixedMax: undefined },
  ];
  const W = 760;
  const PH = 145;
  const M = { l: 58, r: 18, t: 36, gap: 36 };
  const H = M.t + panels.length * (PH + M.gap) + 20;

  const allT = series.flatMap((s) => s.samples.map((x) => x[0]));
  const tMax = Math.max(1, ...allT);
  const x = (t: number) => M.l + (t / tMax) * (W - M.l - M.r);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px;font-family:system-ui,sans-serif;font-size:11px">`;
  svg += `<rect width="${W}" height="${H}" fill="#ffffff"/>`;
  svg += `<text x="${M.l}" y="20" font-size="13" font-weight="700" fill="#0f172a">${esc(title)}</text>`;

  series.forEach((s, i) => {
    const lx = W - M.r - series.length * 80 + i * 80;
    svg += `<rect x="${lx}" y="11" width="14" height="3.5" rx="1.5" fill="${s.color}"/>`;
    svg += `<text x="${lx + 19}" y="16" fill="#334155" font-weight="600">${esc(s.label)}</text>`;
  });

  panels.forEach((p, k) => {
    const top = M.t + k * (PH + M.gap) + 24;
    const rawMax =
      p.fixedMax ??
      Math.max(1, ...series.flatMap((s) => s.samples.map((v) => v[p.col])));
    const step = niceStep(rawMax / 5);
    const yMax = step * 5;
    const y = (v: number) => top + PH - (Math.min(v, yMax) / yMax) * PH;

    svg += `<text x="${M.l}" y="${top - 8}" fill="#334155" font-weight="600">${esc(p.title)}</text>`;
    for (let g = 0; g <= 5; g++) {
      const v = step * g;
      svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${y(v)}" y2="${y(v)}" stroke="#e2e8f0"/>`;
      svg += `<text x="${M.l - 7}" y="${y(v) + 4}" text-anchor="end" fill="#64748b">${fmtAxis(v)}</text>`;
    }
    for (let g = 0; g <= 5; g++) {
      const t = (tMax * g) / 5;
      svg += `<text x="${x(t)}" y="${top + PH + 15}" text-anchor="middle" fill="#64748b">${t.toFixed(0)} s</text>`;
    }
    for (const s of series) {
      if (!s.samples.length) continue;
      const pts = s.samples
        .map((v) => `${x(v[0]).toFixed(1)},${y(v[p.col]).toFixed(1)}`)
        .join(' ');
      const dash = s.dashed ? ' stroke-dasharray="6 4"' : '';
      svg += `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="1.8"${dash} stroke-linejoin="round"/>`;
    }
  });

  svg += '</svg>';
  return svg;
}

export function buildClientReportHtml(params: {
  records: DispatchRecord[];
  summary: RunSummary | null;
  serverReport: ServerReport | null;
  colorMap?: ColorMap;
  invert?: boolean;
}): string {
  const { records, summary, serverReport, colorMap = 'grayscale', invert = false } = params;
  const doneRecords = records.filter((r) => r.state === 'done' && r.f);
  const nowStr = new Date().toLocaleString('pt-BR');

  const cardsHtml = doneRecords
    .map((r) => {
      const scale = r.lado <= 30 ? 4 : 3;
      const dataUrl = renderImageToDataUrl(r.f!, r.lado, { colorMap, invert, scale });
      return `
      <article class="card">
        <div class="thumb">
          <img src="${dataUrl}" alt="${esc(r.sinal)}" width="180" height="180" />
          <span class="badge">${r.lado}×${r.lado}</span>
        </div>
        <div class="meta">
          <div class="meta-title">
            <strong>${esc(r.cliente)}</strong> · <code>${esc(r.sinal)}</code>
          </div>
          <dl>
            <div><dt>Arquivo</dt><dd>${esc(r.arquivo)} (${r.ganho ? 'com ganho' : 'sem ganho'})</dd></div>
            <div><dt>Algoritmo</dt><dd>${esc(r.algoritmo)} · Modelo ${r.modelo}</dd></div>
            <div><dt>Início</dt><dd>${esc(fmtTimestamp(r.inicio))}</dd></div>
            <div><dt>Fim</dt><dd>${esc(fmtTimestamp(r.fim))}</dd></div>
            <div><dt>Iterações</dt><dd>${r.iteracoes ?? '—'} (ε = ${esc(fmtSci(r.epsilon))})</dd></div>
            <div><dt>Reconstrução</dt><dd>${esc(fmtMs(r.duracao_ms))} · Espera ${esc(fmtMs(r.espera_ms))}</dd></div>
            <div><dt>Tentativas</dt><dd>${r.tentativas} (${r.respostas503}× 503)</dd></div>
          </dl>
        </div>
      </article>`;
    })
    .join('\n');

  const srvChartHtml = serverReport?.amostras?.length
    ? `<section class="section">
        <h2>Desempenho do Servidor (${esc(serverReport.servidor.toUpperCase())})</h2>
        <div class="kpis">
          <div class="kpi"><span>Imagens</span><strong>${serverReport.imagens}</strong></div>
          <div class="kpi"><span>Tempo total</span><strong>${fmtNum(serverReport.tempo_total_s, 2)} s</strong></div>
          <div class="kpi"><span>Reconstrução média</span><strong>${fmtMs(serverReport.tempo_medio_reconstrucao_ms)}</strong></div>
          <div class="kpi"><span>Espera média</span><strong>${fmtMs(serverReport.tempo_medio_espera_ms)}</strong></div>
          <div class="kpi"><span>Fila média / moda</span><strong>${fmtNum(serverReport.fila_media, 1)} / ${serverReport.fila_moda}</strong></div>
          <div class="kpi"><span>CPU média / Pico RAM</span><strong>${fmtNum(serverReport.cpu_media_pct, 1)}% / ${fmtNum(serverReport.memoria_pico_mb, 0)} MB</strong></div>
        </div>
        <div class="chart-wrap">
          ${buildServerChartsSvg(`Recursos do servidor (${serverReport.servidor.toUpperCase()})`, [
            {
              label: serverReport.servidor.toUpperCase(),
              color: serverReport.servidor === 'node' ? '#d97706' : '#0891b2',
              samples: serverReport.amostras,
            },
          ])}
        </div>
      </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Relatório do Cliente CGNR — ${esc(summary?.servidor?.toUpperCase() ?? 'Execução')}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 24px; line-height: 1.45; }
    .container { max-width: 1200px; margin: 0 auto; }
    header { background: #0f172a; color: #f8fafc; padding: 20px 24px; border-radius: 12px; margin-bottom: 20px; }
    header h1 { margin: 0 0 6px; font-size: 22px; }
    header p { margin: 0; color: #cbd5e1; font-size: 13px; }
    .section { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px; margin-bottom: 20px; }
    h2 { margin: 0 0 14px; font-size: 16px; color: #0f172a; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 10px; margin-bottom: 14px; }
    .kpi { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; }
    .kpi span { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
    .kpi strong { font-size: 17px; color: #0f172a; font-variant-numeric: tabular-nums; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 14px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }
    .thumb { position: relative; background: #0b1120; display: flex; align-items: center; justify-content: center; padding: 12px; }
    .thumb img { image-rendering: pixelated; border-radius: 4px; display: block; }
    .badge { position: absolute; top: 8px; right: 8px; background: rgba(15,23,42,0.85); color: #e2e8f0; font-size: 11px; padding: 2px 7px; border-radius: 999px; }
    .meta { padding: 10px 12px; font-size: 12px; }
    .meta-title { margin-bottom: 8px; font-size: 13px; }
    .meta dl { margin: 0; display: grid; gap: 3px; }
    .meta dl > div { display: flex; justify-content: space-between; gap: 8px; border-bottom: 1px dashed #f1f5f9; padding-bottom: 2px; }
    .meta dt { color: #64748b; }
    .meta dd { margin: 0; font-weight: 500; text-align: right; font-variant-numeric: tabular-nums; }
    .chart-wrap { margin-top: 12px; }
    @media print {
      body { background: #fff; padding: 0; }
      header { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .thumb { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Relatório do Cliente — Reconstrução de Imagens CGNR</h1>
      <p>Gerado em ${esc(nowStr)} · Servidor: ${esc(summary?.servidor?.toUpperCase() ?? '—')} (${esc(summary?.url ?? '—')}) · Plano: ${esc(summary?.planName ?? 'Personalizado')} · Disciplina ICSM31 (UTFPR)</p>
    </header>

    ${
      summary
        ? `<section class="section">
            <h2>Resumo da Execução no Cliente</h2>
            <div class="kpis">
              <div class="kpi"><span>Imagens reconstruídas</span><strong>${summary.sucesso} / ${summary.envios}</strong></div>
              <div class="kpi"><span>Tempo total (parede)</span><strong>${fmtNum(summary.tempo_parede_s, 2)} s</strong></div>
              <div class="kpi"><span>Vazão</span><strong>${fmtNum(summary.imagens_por_s, 2)} img/s</strong></div>
              <div class="kpi"><span>Latência média / p95</span><strong>${fmtMs(summary.latencia_media_ms)} / ${fmtMs(summary.latencia_p95_ms)}</strong></div>
              <div class="kpi"><span>Respostas 503</span><strong>${summary.respostas_503}</strong></div>
              <div class="kpi"><span>Controle / Retry</span><strong>${summary.controle ? 'Ativo' : 'Off'} / ${summary.retry ? 'Sim' : 'Não'}</strong></div>
            </div>
          </section>`
        : ''
    }

    ${srvChartHtml}

    <section class="section">
      <h2>Galeria de Imagens Reconstruídas (${doneRecords.length})</h2>
      <div class="grid">
        ${cardsHtml}
      </div>
    </section>
  </div>
</body>
</html>`;
}

export function buildComparativeReportHtml(params: {
  title: string;
  goReport: ServerReport | null;
  nodeReport: ServerReport | null;
  goSummary?: RunSummary | null;
  nodeSummary?: RunSummary | null;
}): string {
  const { title, goReport, nodeReport, goSummary, nodeSummary } = params;
  const series: ChartSeries[] = [];
  if (goReport?.amostras?.length) {
    series.push({ label: 'Go (compilado)', color: '#0891b2', samples: goReport.amostras });
  }
  if (nodeReport?.amostras?.length) {
    series.push({ label: 'Node.js (interpretado)', color: '#d97706', dashed: true, samples: nodeReport.amostras });
  }

  const row = (label: string, goVal: string, nodeVal: string) =>
    `<tr><td>${esc(label)}</td><td>${esc(goVal)}</td><td>${esc(nodeVal)}</td></tr>`;

  const speedup =
    goReport && nodeReport && goReport.tempo_medio_reconstrucao_ms > 0
      ? `${fmtNum(nodeReport.tempo_medio_reconstrucao_ms / goReport.tempo_medio_reconstrucao_ms, 2)}× mais rápido (reconstrução)`
      : '—';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>Relatório Comparativo CGNR — ${esc(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: 24px; line-height: 1.5; }
    .container { max-width: 1080px; margin: 0 auto; }
    header { background: #0f172a; color: #f8fafc; padding: 22px 24px; border-radius: 12px; margin-bottom: 20px; }
    header h1 { margin: 0 0 6px; font-size: 22px; }
    header p { margin: 0; color: #cbd5e1; font-size: 13px; }
    .section { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px; margin-bottom: 20px; }
    h2 { margin: 0 0 12px; font-size: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #e2e8f0; font-variant-numeric: tabular-nums; }
    th { background: #f8fafc; color: #475569; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
    .tag-go { color: #2563eb; font-weight: 700; }
    .tag-node { color: #ea580c; font-weight: 700; }
    .callout { background: #eff6ff; border-left: 4px solid #2563eb; padding: 12px 14px; border-radius: 6px; margin-bottom: 16px; font-size: 13px; }
    @media print { body { background: #fff; padding: 0; } header { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Relatório Comparativo de Desempenho — Go × Node.js</h1>
      <p>Cenário: ${esc(title)} · Gerado em ${esc(fmtFullDateTime(new Date().toISOString()))} · ICSM31 (UTFPR)</p>
    </header>

    <section class="section">
      <h2>Métricas Comparativas dos Servidores</h2>
      <div class="callout"><strong>Destaque:</strong> ${esc(speedup)}</div>
      <table>
        <thead>
          <tr>
            <th>Indicador</th>
            <th class="tag-go">Servidor Go (compilado)</th>
            <th class="tag-node">Servidor Node.js (interpretado)</th>
          </tr>
        </thead>
        <tbody>
          ${row('Controle de admissão', goReport ? (goReport.controle.ativo ? 'Ativo' : 'Desativado') : '—', nodeReport ? (nodeReport.controle.ativo ? 'Ativo' : 'Desativado') : '—')}
          ${row('Imagens reconstruídas', goReport ? String(goReport.imagens) : '—', nodeReport ? String(nodeReport.imagens) : '—')}
          ${row('Requisições recusadas (503)', goReport ? String(goSummary?.respostas_503 ?? goReport.rejeitadas) : '—', nodeReport ? String(nodeSummary?.respostas_503 ?? nodeReport.rejeitadas) : '—')}
          ${row('Tempo total de processamento', goReport ? `${fmtNum(goReport.tempo_total_s, 2)} s` : '—', nodeReport ? `${fmtNum(nodeReport.tempo_total_s, 2)} s` : '—')}
          ${row('Tempo médio de reconstrução', goReport ? fmtMs(goReport.tempo_medio_reconstrucao_ms) : '—', nodeReport ? fmtMs(nodeReport.tempo_medio_reconstrucao_ms) : '—')}
          ${row('Tempo médio de espera na fila', goReport ? fmtMs(goReport.tempo_medio_espera_ms) : '—', nodeReport ? fmtMs(nodeReport.tempo_medio_espera_ms) : '—')}
          ${row('Tamanho médio da fila', goReport ? fmtNum(goReport.fila_media, 2) : '—', nodeReport ? fmtNum(nodeReport.fila_media, 2) : '—')}
          ${row('Moda da fila', goReport ? String(goReport.fila_moda) : '—', nodeReport ? String(nodeReport.fila_moda) : '—')}
          ${row('Uso médio de CPU', goReport ? `${fmtNum(goReport.cpu_media_pct, 1)}%` : '—', nodeReport ? `${fmtNum(nodeReport.cpu_media_pct, 1)}%` : '—')}
          ${row('Pico de memória RSS', goReport ? `${fmtNum(goReport.memoria_pico_mb, 1)} MB` : '—', nodeReport ? `${fmtNum(nodeReport.memoria_pico_mb, 1)} MB` : '—')}
        </tbody>
      </table>
    </section>

    ${
      series.length
        ? `<section class="section">
            <h2>Gráficos de Recursos ao Longo do Tempo (CPU, Memória e Fila)</h2>
            ${buildServerChartsSvg(`Go × Node.js — ${title}`, series)}
          </section>`
        : ''
    }
  </div>
</body>
</html>`;
}

export function buildDispatchesCsv(records: DispatchRecord[]): string {
  const cols = [
    'cliente',
    'sinal',
    'arquivo',
    'modelo',
    'algoritmo',
    'ganho',
    'status',
    'tentativas',
    'respostas503',
    'enviado_s',
    'concluido_s',
    'latencia_ms',
    'espera_ms',
    'duracao_ms',
    'iteracoes',
    'epsilon',
    'inicio',
    'fim',
  ] as const;
  const header = cols.join(',');
  const rows = records.map((r) =>
    cols
      .map((c) => {
        const v = r[c];
        return v === null || v === undefined ? '' : String(v);
      })
      .join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}
