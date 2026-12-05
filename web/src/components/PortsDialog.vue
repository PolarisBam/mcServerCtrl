<script setup lang="ts">
import { ref, watch } from 'vue';
import { api } from '../lib/api.ts';
import { toast, toastError } from '../lib/toast.ts';
import Modal from './Modal.vue';

const props = defineProps<{ open: boolean; instanceId: string; name: string }>();
const emit = defineEmits<{ close: []; changed: [] }>();

interface Ports {
  local: number;
  rcon: number;
  remote: number | null;
  remoteMode: 'auto' | 'pinned';
  template: 'standard' | 'sakura';
  frpEnabled: boolean;
  connectPublic: string | null;
  range: [number, number];
}
const ports = ref<Ports | null>(null);
const remoteInput = ref<number | null>(null);
const busy = ref(false);

watch(
  () => props.open,
  async (v) => {
    if (!v) return;
    ports.value = null;
    try {
      ports.value = await api.get<Ports>(`/api/instances/${props.instanceId}/ports`);
      remoteInput.value = ports.value.remote;
    } catch (err) {
      toastError(err, '读取端口失败');
    }
  },
);

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast('ok', '已复制', text);
  } catch {
    toast('warn', '复制失败', '浏览器拒绝了剪贴板权限');
  }
}

async function reassign() {
  busy.value = true;
  try {
    const r = await api.post<{ port: number; remotePort: number | null }>(`/api/instances/${props.instanceId}/ports/reassign`);
    toast('ok', '端口已重新分配', r.remotePort === null
      ? `本地 ${r.port} · SakuraFrp 请单独固定远端端口`
      : `本地 ${r.port} · 公网 ${r.remotePort}`);
    ports.value = await api.get<Ports>(`/api/instances/${props.instanceId}/ports`);
    remoteInput.value = ports.value.remote;
    emit('changed');
  } catch (err) {
    toastError(err, '重新分配失败');
  } finally {
    busy.value = false;
  }
}

async function saveRemote() {
  if (remoteInput.value === null) return;
  busy.value = true;
  try {
    const r = await api.put<{ remotePort: number; mode: string }>(`/api/instances/${props.instanceId}/frp/remote-port`, {
      remotePort: remoteInput.value,
    });
    toast('ok', '远端端口已固定', `公网端口 ${r.remotePort}`);
    ports.value = await api.get<Ports>(`/api/instances/${props.instanceId}/ports`);
    remoteInput.value = ports.value.remote;
    emit('changed');
  } catch (err) {
    toastError(err, '保存远端端口失败');
  } finally {
    busy.value = false;
  }
}

async function autoRemote() {
  busy.value = true;
  try {
    const r = await api.put<{ remotePort: number }>(`/api/instances/${props.instanceId}/frp/remote-port`, { auto: true });
    toast('ok', '已恢复自动分配', `公网端口 ${r.remotePort}`);
    ports.value = await api.get<Ports>(`/api/instances/${props.instanceId}/ports`);
    remoteInput.value = ports.value.remote;
    emit('changed');
  } catch (err) {
    toastError(err, '恢复自动分配失败');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal v-if="open" :title="`${name} · 端口`" size="sm" @close="emit('close')">
    <div v-if="!ports" class="ports-dialog-skeleton" role="status" aria-label="正在读取端口信息" aria-busy="true">
      <div v-for="field in 2" :key="field" class="field" aria-hidden="true">
        <span class="skeleton ports-skeleton-label" />
        <div class="row gap-2">
          <span class="skeleton ports-skeleton-address" />
          <span class="skeleton ports-skeleton-button" />
        </div>
        <span class="skeleton ports-skeleton-hint" />
      </div>
      <div class="kv" aria-hidden="true">
        <div v-for="row in 2" :key="row" class="kv-row">
          <span class="skeleton ports-skeleton-kv-key" />
          <span class="skeleton ports-skeleton-kv-value" />
        </div>
      </div>
    </div>
    <div v-else class="col gap-3">
      <div class="field">
        <label class="field-label">游戏端口（本地）</label>
        <div class="row gap-2">
          <div class="mono-block grow">{{ ports.local }}</div>
          <button class="btn btn-sm" @click="copy(String(ports.local))">复制</button>
        </div>
      </div>
      <div class="field">
        <label class="field-label">公网地址（经 FRP）</label>
        <div class="row gap-2">
          <div class="mono-block grow">{{ ports.connectPublic ?? '未启用或未分配' }}</div>
          <button v-if="ports.connectPublic" class="btn btn-sm" @click="copy(ports.connectPublic)">复制</button>
        </div>
        <span class="field-hint">把它发给朋友就能进服；世界停止时这个地址会连不上，但端口保持不变</span>
      </div>
      <div class="kv">
        <div class="kv-row"><span class="kv-key">RCON 端口（不对公网开放）</span><span class="kv-val mono">{{ ports.rcon }}</span></div>
        <div class="kv-row"><span class="kv-key">远端端口段</span><span class="kv-val mono">{{ ports.range[0] }}–{{ ports.range[1] }}</span></div>
      </div>
      <div class="field">
        <label class="field-label">固定远端端口</label>
        <div class="row gap-2">
          <input v-model.number="remoteInput" class="input mono grow" type="number" :min="ports.template === 'sakura' ? 1 : ports.range[0]" max="65535" />
          <button class="btn btn-sm" :disabled="busy || remoteInput === null" @click="saveRemote">保存</button>
        </div>
        <span class="field-hint">
          {{ ports.template === 'sakura'
            ? 'SakuraFrp：填隧道列表里的远程端口；固定后启停世界不会自动改它。'
            : '固定后启停世界不会自动重分配；可随时恢复自动分配。' }}
        </span>
        <span v-if="ports.template === 'sakura' && !ports.remote" class="field-hint">
          当前世界还没有远端端口，SakuraFrp 模板不会为它生成 [[proxies]]（隧道）；请填入樱花后台该隧道的远程端口后保存。
        </span>
        <button v-if="ports.remoteMode === 'pinned' && ports.template !== 'sakura'" class="btn btn-ghost btn-sm" :disabled="busy" @click="autoRemote">恢复自动分配</button>
      </div>
    </div>
    <template #footer>
      <button class="btn" :disabled="busy" @click="reassign">重新分配端口</button>
      <button class="btn btn-primary" @click="emit('close')">关闭</button>
    </template>
  </Modal>
</template>

<style scoped>
.ports-dialog-skeleton { display: flex; flex-direction: column; gap: var(--sp-4); }
.ports-skeleton-label { width: 152px; height: 12px; border-radius: 5px; }
.ports-skeleton-address { width: 100%; height: 38px; border-radius: var(--r-sm); }
.ports-skeleton-button { width: 52px; height: 29px; flex: none; border-radius: var(--r-xs); }
.ports-skeleton-hint { width: 88%; height: 11px; border-radius: 5px; }
.ports-skeleton-kv-key, .ports-skeleton-kv-value { height: 12px; border-radius: 5px; }
.ports-skeleton-kv-key { width: 158px; }
.ports-skeleton-kv-value { width: 74px; }
</style>
