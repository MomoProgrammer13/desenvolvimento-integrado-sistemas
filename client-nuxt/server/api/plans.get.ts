import fs from 'node:fs';
import path from 'node:path';

export default defineEventHandler(() => {
  const config = useRuntimeConfig();
  const plansDir = config.plansDir as string;

  if (!fs.existsSync(plansDir)) {
    return { plans: [] };
  }

  const files = fs
    .readdirSync(plansDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const plans = files
    .map((file) => {
      try {
        const content = JSON.parse(fs.readFileSync(path.join(plansDir, file), 'utf8'));
        return {
          name: file.replace(/\.json$/i, ''),
          file,
          plan: content,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return { plans };
});
