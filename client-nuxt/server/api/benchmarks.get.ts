import fs from 'node:fs';
import path from 'node:path';

export default defineEventHandler(() => {
  const config = useRuntimeConfig();
  const resultsDir = config.resultsDir as string;

  if (!fs.existsSync(resultsDir)) {
    return { scenarios: [] };
  }

  const entries = fs.readdirSync(resultsDir);
  const scenarioKeys = [
    ...new Set(
      entries
        .filter((d) => /^(go|node)-[A-Z]-/.test(d))
        .map((d) => d.replace(/^(go|node)-/, '')),
    ),
  ].sort();

  const scenarios = scenarioKeys.map((key) => {
    const loadSide = (srv: 'go' | 'node') => {
      const folder = path.join(resultsDir, `${srv}-${key}`);
      const reportPath = path.join(folder, 'relatorio-servidor.json');
      const summaryPath = path.join(folder, 'resumo.json');
      if (!fs.existsSync(reportPath)) return null;
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      const summary = fs.existsSync(summaryPath)
        ? JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
        : null;
      return { report, summary };
    };

    return {
      key,
      go: loadSide('go'),
      node: loadSide('node'),
    };
  });

  return { scenarios };
});
