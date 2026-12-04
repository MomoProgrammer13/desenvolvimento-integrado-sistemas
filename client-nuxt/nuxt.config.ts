import path from 'node:path';

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-01-01',
  devtools: { enabled: false },
  ssr: false,
  css: ['~/assets/css/main.css'],
  app: {
    head: {
      htmlAttrs: { lang: 'pt-BR' },
      title: 'CGNR // OBS — Observabilidade & Reconstrução de Ultrassom',
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'theme-color', content: '#09090B' },
        {
          name: 'description',
          content: 'Console de observabilidade e cliente Nuxt para reconstrução CGNR/CGNE e comparativo Go vs Node.js (ICSM31 - UTFPR).',
        },
      ],
      link: [
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600;700&display=swap',
        },
      ],
    },
  },
  runtimeConfig: {
    dataDir: path.resolve(process.cwd(), '../data'),
    plansDir: path.resolve(process.cwd(), '../loadtest/planos'),
    resultsDir: path.resolve(process.cwd(), '../results/saturacao'),
    public: {
      defaultGoUrl: 'http://localhost:8081',
      defaultNodeUrl: 'http://localhost:8082',
    },
  },
});
