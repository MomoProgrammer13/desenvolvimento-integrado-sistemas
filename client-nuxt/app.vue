<script setup lang="ts">
const monitor = useServerMonitor();

const isNodeContext = computed(() => {
  if (monitor.status.value?.servidor === 'node') return true;
  if (monitor.status.value?.servidor === 'go') return false;
  return monitor.serverUrl.value.includes('8082');
});

watchEffect(() => {
  if (typeof document === 'undefined') return;
  document.body.classList.toggle('theme-node', isNodeContext.value);
});
</script>

<template>
  <div>
    <a href="#main-content" class="skip-link no-print">Ir para o conteúdo principal</a>

    <header class="app-header no-print">
      <div class="app-header-inner">
        <NuxtLink to="/" class="brand">
          <span class="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M2 12h3l2.5-6 4 12 3-8 2.5 2H22" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <div>
            <span class="brand-title">CGNR // OBS</span>
            <span class="brand-sub">Reconstrução de Ultrassom · ICSM31 UTFPR</span>
          </div>
        </NuxtLink>

        <nav class="nav-links" aria-label="Navegação principal">
          <NuxtLink to="/" class="nav-link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="3" width="7" height="7" rx="1" />
              <rect x="3" y="14" width="7" height="7" rx="1" />
              <rect x="14" y="14" width="7" height="7" rx="1" />
            </svg>
            Observabilidade &amp; Carga
          </NuxtLink>
          <NuxtLink to="/individual" class="nav-link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M12 8v8M8 12h8" stroke-linecap="round" />
            </svg>
            Sinal Individual
          </NuxtLink>
          <NuxtLink to="/comparativo" class="nav-link">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <path d="M4 19V9M10 19V5M16 19v-7M22 19v-4" stroke-linecap="round" />
            </svg>
            Comparativo Go × Node
          </NuxtLink>
        </nav>
      </div>
    </header>

    <main id="main-content" class="app-main">
      <NuxtPage />
    </main>
  </div>
</template>
