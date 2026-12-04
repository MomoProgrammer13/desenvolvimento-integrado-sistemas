<script setup lang="ts">
import { renderImageToCanvas, type ColorMap } from '~/utils/canvas';

const props = withDefaults(
  defineProps<{
    f: number[];
    side: number;
    size?: number;
    colorMap?: ColorMap;
    invert?: boolean;
    pixelated?: boolean;
  }>(),
  {
    size: 180,
    colorMap: 'grayscale',
    invert: false,
    pixelated: true,
  },
);

const canvasEl = ref<HTMLCanvasElement | null>(null);

function draw() {
  if (!canvasEl.value || !props.f?.length) return;
  renderImageToCanvas(canvasEl.value, props.f, props.side, {
    colorMap: props.colorMap,
    invert: props.invert,
    scale: 1,
  });
}

onMounted(draw);
watch(() => [props.f, props.side, props.colorMap, props.invert], draw);
</script>

<template>
  <canvas
    ref="canvasEl"
    :style="{
      width: `${size}px`,
      height: `${size}px`,
      imageRendering: pixelated ? 'pixelated' : 'auto',
      display: 'block',
      borderRadius: '4px',
      background: '#000',
    }"
  />
</template>
