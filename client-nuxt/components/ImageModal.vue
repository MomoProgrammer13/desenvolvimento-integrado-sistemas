<script setup lang="ts">
import { downloadDataUrl, renderImageToDataUrl, type ColorMap } from '~/utils/canvas';
import { fmtFullDateTime, fmtMs, fmtSci, type DispatchRecord } from '~/utils/cgnr';

const props = defineProps<{
  record: DispatchRecord | null;
  colorMap: ColorMap;
  invert: boolean;
}>();

const emit = defineEmits<{
  close: [];
  'update:colorMap': [value: ColorMap];
  'update:invert': [value: boolean];
}>();

const pixelated = ref(true);

function downloadPng() {
  if (!props.record?.f) return;
  const scale = props.record.lado <= 30 ? 8 : 5;
  const url = renderImageToDataUrl(props.record.f, props.record.lado, {
    colorMap: props.colorMap,
    invert: props.invert,
    scale,
  });
  downloadDataUrl(url, `${props.record.cliente}-${props.record.sinal}-${props.record.algoritmo}.png`);
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close');
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div v-if="record && record.f" class="modal-backdrop no-print" @click.self="emit('close')">
      <div class="modal-box" role="dialog" aria-modal="true" :aria-label="`Inspeção de ${record.sinal}`">
        <div class="modal-header">
          <div>
            <h3>{{ record.cliente }} · <span class="mono">{{ record.sinal }}</span></h3>
            <p class="modal-sub mono">
              {{ record.arquivo }} · Modelo {{ record.modelo }} ({{ record.lado }}×{{ record.lado }}) ·
              {{ record.ganho ? 'Ganho γ_l ativo' : 'Sem ganho' }}
            </p>
          </div>
          <button type="button" class="btn btn-sm" @click="emit('close')">Fechar (Esc)</button>
        </div>

        <div class="modal-body">
          <div class="modal-canvas-col">
            <div class="modal-canvas-wrap">
              <ImageCanvas
                :f="record.f"
                :side="record.lado"
                :size="340"
                :color-map="colorMap"
                :invert="invert"
                :pixelated="pixelated"
              />
            </div>

            <div class="btn-row" style="margin-top: 12px; justify-content: center">
              <select
                class="select"
                style="width: auto; height: 32px"
                aria-label="Paleta de cores"
                :value="colorMap"
                @change="emit('update:colorMap', ($event.target as HTMLSelectElement).value as ColorMap)"
              >
                <option value="grayscale">Tons de cinza</option>
                <option value="ultrasound">Ultrassom (Ciano)</option>
                <option value="inferno">Inferno (Térmico)</option>
              </select>
              <label class="checkbox-row">
                <input
                  type="checkbox"
                  :checked="invert"
                  @change="emit('update:invert', ($event.target as HTMLInputElement).checked)"
                />
                Inverter
              </label>
              <label class="checkbox-row">
                <input v-model="pixelated" type="checkbox" />
                Pixelado
              </label>
              <button type="button" class="btn btn-primary btn-sm" @click="downloadPng">Baixar PNG</button>
            </div>
          </div>

          <div class="modal-meta-col">
            <h4>Telemetria da Reconstrução</h4>
            <dl class="meta-list">
              <div class="meta-row"><dt>Cliente</dt><dd>{{ record.cliente }}</dd></div>
              <div class="meta-row"><dt>Sinal</dt><dd>{{ record.sinal }}</dd></div>
              <div class="meta-row"><dt>Arquivo de entrada</dt><dd>{{ record.arquivo }}</dd></div>
              <div class="meta-row"><dt>Ganho (no cliente)</dt><dd>{{ record.ganho ? 'Sim (γ_l = 100 + l√l/20)' : 'Não' }}</dd></div>
              <div class="meta-row"><dt>Algoritmo</dt><dd>{{ record.algoritmo }}</dd></div>
              <div class="meta-row"><dt>Modelo / Dimensão</dt><dd>Modelo {{ record.modelo }} ({{ record.lado }}×{{ record.lado }})</dd></div>
              <div class="meta-row"><dt>Chegada no servidor</dt><dd>{{ fmtFullDateTime(record.chegada) }}</dd></div>
              <div class="meta-row"><dt>Início</dt><dd>{{ fmtFullDateTime(record.inicio) }}</dd></div>
              <div class="meta-row"><dt>Término</dt><dd>{{ fmtFullDateTime(record.fim) }}</dd></div>
              <div class="meta-row"><dt>Iterações executadas</dt><dd>{{ record.iteracoes }}</dd></div>
              <div class="meta-row"><dt>Critério ε final</dt><dd>{{ fmtSci(record.epsilon) }}</dd></div>
              <div class="meta-row"><dt>Norma do resíduo ‖r‖</dt><dd>{{ fmtSci(record.residuo) }}</dd></div>
              <div class="meta-row"><dt>Duração reconstrução</dt><dd>{{ fmtMs(record.duracao_ms) }}</dd></div>
              <div class="meta-row"><dt>Espera na fila</dt><dd>{{ fmtMs(record.espera_ms) }}</dd></div>
              <div class="meta-row"><dt>Latência total (cliente)</dt><dd>{{ fmtMs(record.latencia_ms) }}</dd></div>
              <div class="meta-row"><dt>Fila na chegada</dt><dd>{{ record.fila_na_chegada ?? '—' }}</dd></div>
              <div class="meta-row"><dt>Tentativas / 503s</dt><dd>{{ record.tentativas }} ({{ record.respostas503 }}× 503)</dd></div>
              <div v-if="record.traceId" class="meta-row"><dt>OTel Trace ID</dt><dd class="mono">{{ record.traceId }}</dd></div>
            </dl>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(5, 6, 8, 0.82);
  backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.modal-box {
  background: rgba(16, 18, 24, 0.96);
  border: 1px solid var(--go-border);
  border-radius: 12px;
  max-width: 880px;
  width: 100%;
  max-height: 92vh;
  overflow: auto;
  box-shadow: var(--go-glow), 0 28px 60px rgba(0, 0, 0, 0.75);
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--glass-border);
}

.modal-header h3 {
  margin: 0;
  font-size: 15.5px;
  color: var(--text);
}

.modal-sub {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--text-muted);
}

.modal-body {
  display: grid;
  grid-template-columns: 1.05fr 1fr;
  gap: 20px;
  padding: 18px 20px;
}

.modal-canvas-wrap {
  background: var(--viewport-bg);
  border: 1px solid var(--glass-border);
  border-radius: 8px;
  padding: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-meta-col h4 {
  margin: 0 0 10px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--go-cyan);
}

@media (max-width: 780px) {
  .modal-body {
    grid-template-columns: 1fr;
  }
}
</style>
