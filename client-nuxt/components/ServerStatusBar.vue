<script setup lang="ts">
import { fmtMs, fmtNum } from '~/utils/cgnr';

const monitor = useServerMonitor();
const config = useRuntimeConfig();

const props = withDefaults(defineProps<{ pollMs?: number }>(), { pollMs: 1200 });

onMounted(() => {
  monitor.startPolling(props.pollMs);
});

onUnmounted(() => {
  monitor.stopPolling();
});

const isNode = computed(() => {
  if (monitor.status.value?.servidor === 'node') return true;
  if (monitor.status.value?.servidor === 'go') return false;
  return monitor.serverUrl.value.includes('8082');
});

async function selectPreset(url: string) {
  monitor.serverUrl.value = url;
  await monitor.refreshStatus();
}

async function handleReset() {
  try {
    await monitor.resetServer();
  } catch {
    // erro já refletido no monitor
  }
}
</script>

<template>
  <section
    class="panel status-dock no-print"
    :class="isNode ? 'glass-node' : 'glass-go'"
    aria-label="Conexão e métricas do servidor alvo"
  >
    <div class="status-top">
      <div class="server-picker">
        <span class="picker-label">TARGET</span>
        <button
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-primary': monitor.serverUrl.value === config.public.defaultGoUrl }"
          @click="selectPreset(config.public.defaultGoUrl as string)"
        >
          Go · Compilado (:8081)
        </button>
        <button
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-node': monitor.serverUrl.value === config.public.defaultNodeUrl }"
          @click="selectPreset(config.public.defaultNodeUrl as string)"
        >
          Node.js · Interpretado (:8082)
        </button>
        <input
          v-model="monitor.serverUrl.value"
          type="url"
          class="input url-input mono"
          aria-label="URL do servidor de reconstrução"
          placeholder="http://localhost:8081"
          @change="monitor.refreshStatus()"
        />
        <button type="button" class="btn btn-sm" @click="monitor.refreshStatus()">
          Ping
        </button>
        <button
          v-if="monitor.online.value"
          type="button"
          class="btn btn-sm"
          title="Zerar estatísticas e amostras no servidor"
          @click="handleReset"
        >
          POST /reset
        </button>
      </div>

      <div class="status-pill-group">
        <span
          v-if="monitor.online.value && monitor.status.value"
          class="badge"
          :class="monitor.status.value.servidor === 'node' ? 'badge-node' : 'badge-go'"
        >
          <span
            class="dot"
            :class="monitor.status.value.servidor === 'node' ? 'dot-online-node' : 'dot-online-go'"
          />
          {{ monitor.status.value.servidor.toUpperCase() }} ONLINE · {{ monitor.pingMs.value }}ms
        </span>
        <span v-else class="badge badge-err">
          <span class="dot dot-offline" />
          OFFLINE · {{ monitor.lastError.value ?? 'sem conexão' }}
        </span>

        <span
          v-if="monitor.status.value"
          class="badge"
          :class="monitor.status.value.controle.ativo ? 'badge-ok' : 'badge-warn'"
        >
          Admissão: {{ monitor.status.value.controle.ativo ? `ATIVA (fila ≤ ${monitor.status.value.controle.fila_max}, espera ≤ ${monitor.status.value.espera_max_s}s)` : 'DESATIVADA' }}
        </span>
      </div>
    </div>

    <div v-if="monitor.online.value && monitor.status.value" class="telemetry-strip tabular">
      <div class="tel-cell">
        <span>FILA / EXEC</span>
        <strong>{{ monitor.status.value.fila }} / {{ monitor.status.value.executando }}</strong>
      </div>
      <div class="tel-cell">
        <span>CONCLUÍDAS</span>
        <strong>{{ monitor.status.value.concluidas }}</strong>
      </div>
      <div class="tel-cell">
        <span>REJEIÇÕES 503</span>
        <strong>{{ monitor.status.value.rejeitadas }}</strong>
      </div>
      <div class="tel-cell">
        <span>CPU ATUAL</span>
        <strong>{{ fmtNum(monitor.status.value.cpu_pct, 1) }}%</strong>
      </div>
      <div class="tel-cell">
        <span>MEMÓRIA RSS</span>
        <strong>{{ fmtNum(monitor.status.value.rss_mb, 0) }} MB</strong>
      </div>
      <div class="tel-cell">
        <span>EWMA M1 / M2</span>
        <strong>
          {{ fmtMs(monitor.status.value.estimativa_ms['1']) }} /
          {{ fmtMs(monitor.status.value.estimativa_ms['2']) }}
        </strong>
      </div>
    </div>
  </section>
</template>

<style scoped>
.status-dock {
  padding: 12px 16px;
}

.status-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.server-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.picker-label {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--text-subtle);
  margin-right: 4px;
}

.url-input {
  width: 205px;
  height: 30px;
  font-size: 12px;
}

.status-pill-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
}

.telemetry-strip {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--glass-border);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}

.tel-cell {
  background: rgba(9, 9, 11, 0.55);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 5px;
  padding: 6px 10px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.tel-cell span {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.05em;
  color: var(--text-subtle);
}

.tel-cell strong {
  font-family: var(--font-mono);
  font-size: 12.5px;
  color: var(--text);
}
</style>
