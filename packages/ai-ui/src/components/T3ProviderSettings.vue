<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { T3Auth, T3Installation, T3Provider, T3RegistryAgent } from '@memoflow/ai-client';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@memoflow/ui-vue-shadcn';
import { Plus, RefreshCw } from '@lucide/vue';
import { T3_CLIENT_KEY } from '../ai-ui-host';
const connection = inject(T3_CLIENT_KEY)?.value;
if (!connection) throw new Error('Missing T3 connection');
const client = connection;
const providers = shallowRef<T3Provider[]>([]);
const auth = shallowRef<T3Auth>();
const dialog = ref(false),
  query = ref(''),
  submitted = ref(''),
  busy = ref(false),
  error = ref('');
const agents = shallowRef<T3RegistryAgent[]>([]);
let stopAuth: (() => void) | undefined;
let stopInstall: (() => void) | undefined;
const installation = shallowRef<T3Installation & { instanceId: string }>();
function streamError() {
  error.value = '提供商状态连接中断，请重新打开设置。';
}
let disposed = false;
let version = 0;
const stopProviders = client.onProviders(
  (rows) => {
    version++;
    providers.value = rows;
  },
  () => {
    error.value = '模型列表连接中断，请重新打开设置。';
  },
);
onBeforeUnmount(() => {
  stopProviders();
  disposed = true;
  stopAuth?.();
  stopInstall?.();
});
async function reload() {
  const before = version;
  const rows = await client.providers();
  if (!disposed && before === version) providers.value = rows;
}
async function perform(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await action();
  } catch {
    error.value = '操作失败，请检查本地 AI 服务和网络后重试。';
  } finally {
    busy.value = false;
  }
}
onMounted(() => perform(reload));
function search() {
  return perform(async () => {
    submitted.value = query.value.trim();
    agents.value = [];
    agents.value = (
      await client.setup<{ agents: T3RegistryAgent[] }>({
        operation: 'search',
        query: submitted.value,
      })
    ).agents;
  });
}
function add(agent: T3RegistryAgent) {
  return perform(async () => {
    const { instanceId } = await client.setup<{ instanceId: string }>({
      operation: 'registry',
      query: submitted.value,
      agentId: agent.id,
    });
    if (disposed) return;
    dialog.value = false;
    await client.setup({ operation: 'refresh', instanceId });
    await reload();
  });
}
function showInstall(instanceId: string, state: T3Installation) {
  if (disposed) return;
  installation.value = { ...state, instanceId };
  if (!['downloading', 'extracting', 'verifying'].includes(state.phase)) {
    stopInstall?.();
    stopInstall = undefined;
    void reload().catch(streamError);
  }
}
function update(instanceId: string, operation: string, operationId?: string) {
  return perform(async () => {
    if (operation === 'refresh') {
      await client.setup({ operation, instanceId });
      if (!disposed) await reload();
      return;
    }
    const state = await client.setup<T3Installation>({
      operation,
      instanceId,
      ...(operationId ? { operationId } : {}),
    });
    if (disposed) return;
    stopInstall?.();
    stopInstall = undefined;
    showInstall(instanceId, state);
    if (['downloading', 'extracting', 'verifying'].includes(state.phase))
      stopInstall = client.onInstallation(
        instanceId,
        (next) => showInstall(instanceId, next),
        streamError,
      );
  });
}
function showAuth(value: T3Auth) {
  if (disposed) return;
  auth.value = value;
  if (!['starting', 'waiting', 'verifying'].includes(value.phase)) {
    stopAuth?.();
    stopAuth = undefined;
    if (value.phase === 'succeeded') void reload().catch(streamError);
  }
}
function login(instanceId: string, operation = 'login', extra: Record<string, string> = {}) {
  return perform(async () => {
    const value = await client.setup<T3Auth>({ operation, instanceId, ...extra });
    if (disposed) return;
    stopAuth?.();
    stopAuth = undefined;
    showAuth(value);
    if (['starting', 'waiting', 'verifying'].includes(value.phase))
      stopAuth = client.onAuth(instanceId, showAuth, streamError);
  });
}
const url = computed(() => auth.value?.interaction?.url ?? auth.value?.authorizationUrl);
</script>
<template>
  <section class="mx-auto max-w-4xl space-y-5 p-4">
    <header class="flex items-center gap-2">
      <h2 class="mr-auto text-lg font-semibold">模型提供商</h2>
      <Button variant="ghost" :disabled="busy" aria-label="刷新" @click="perform(reload)"
        ><RefreshCw class="size-4" /></Button
      ><Button
        :disabled="busy"
        @click="
          dialog = true;
          search();
        "
        ><Plus class="size-4" />添加提供商</Button
      >
    </header>
    <p v-if="error && !dialog" role="alert" class="text-sm text-destructive">{{ error }}</p>
    <article v-if="installation" role="status" class="space-y-2 rounded-xl border p-4 text-sm">
      <p>{{ installation.instanceId }} · {{ installation.phase }} {{ installation.message }}</p>
      <template v-if="['downloading', 'extracting', 'verifying'].includes(installation.phase)">
        <progress
          class="w-full"
          :max="installation.totalBytes || 1"
          :value="installation.totalBytes ? installation.downloadedBytes : undefined"
        />
        <Button
          v-if="installation.operationId"
          :disabled="busy"
          @click="update(installation.instanceId, 'cancelInstall', installation.operationId)"
          >取消安装</Button
        >
      </template>
    </article>
    <article v-if="auth" class="space-y-2 rounded-xl border p-4 text-sm" role="status">
      <p>{{ auth.instanceId }} · {{ auth.phase }} {{ auth.message }}</p>
      <template
        v-if="auth.phase === 'waiting' || auth.phase === 'starting' || auth.phase === 'verifying'"
      >
        <Button
          v-if="auth.interaction?.requiresConsent && auth.flowId"
          :disabled="busy"
          @click="
            login(auth.instanceId, 'consent', {
              flowId: auth.flowId,
              interactionId: auth.interaction.id,
            })
          "
          >确认打开登录流程</Button
        >
        <template v-else-if="url"
          ><p>请在浏览器中打开以下登录地址</p>
          <code class="block select-text break-all">{{ url }}</code
          ><strong>{{ auth.interaction?.userCode }}</strong></template
        >
        <Button
          v-if="auth.flowId"
          variant="outline"
          :disabled="busy"
          @click="login(auth.instanceId, 'cancel', { flowId: auth.flowId })"
          >取消登录</Button
        >
      </template>
      <Button
        v-for="method in auth.methods"
        :key="method.id"
        variant="outline"
        :disabled="busy || method.type !== 'agent'"
        @click="login(auth.instanceId, 'login', { methodId: method.id })"
        >{{ method.name }}</Button
      >
    </article>
    <div class="divide-y rounded-xl border">
      <div
        v-for="row in providers"
        :key="row.instanceId"
        class="flex flex-wrap items-center gap-3 p-4"
      >
        <div class="mr-auto">
          <h3 class="font-medium">{{ row.displayName ?? row.driver }}</h3>
          <p class="text-xs text-muted-foreground">
            {{ row.instanceId }} · {{ row.installed ? row.status : '未安装' }} · {{ row.auth }} ·
            {{ row.models.length }} 个模型
          </p>
        </div>
        <Button
          v-if="!row.installed && row.canInstall"
          :disabled="busy"
          @click="update(row.instanceId, 'install')"
          >安装</Button
        >
        <Button
          v-if="row.canAuthenticate && row.installed"
          variant="outline"
          :disabled="busy"
          @click="login(row.instanceId)"
          >登录</Button
        >
        <Button variant="ghost" :disabled="busy" @click="update(row.instanceId, 'refresh')"
          >刷新模型</Button
        >
      </div>
    </div>
    <Dialog v-model:open="dialog"
      ><DialogContent class="max-w-2xl"
        ><DialogTitle>添加提供商</DialogTitle
        ><DialogDescription>从 ACP Registry 搜索并安装代理。仅安装你信任的代理。</DialogDescription>
        <form class="flex gap-2" @submit.prevent="search">
          <input
            v-model="query"
            class="min-w-0 flex-1 rounded-lg border bg-transparent px-3"
            placeholder="搜索代理"
          /><Button :disabled="busy">搜索</Button>
        </form>
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-else-if="busy" role="status">正在处理…</p>
        <p v-else-if="!agents.length">未找到代理</p>
        <div class="max-h-[50vh] divide-y overflow-auto">
          <div v-for="agent in agents" :key="agent.id" class="flex items-center gap-3 py-3">
            <div class="min-w-0 flex-1">
              <strong>{{ agent.name }}</strong> <span class="text-xs">{{ agent.version }}</span>
              <p class="text-sm text-muted-foreground">{{ agent.description }}</p>
            </div>
            <Button variant="outline" :disabled="busy" @click="add(agent)">安装并添加</Button>
          </div>
        </div>
      </DialogContent></Dialog
    >
  </section>
</template>
