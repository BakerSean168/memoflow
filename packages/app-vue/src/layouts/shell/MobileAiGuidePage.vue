<script setup lang="ts">
/**
 * MobileAiGuidePage（Issue #1685 切片 5）— 窄屏 AI Tab 的连接引导整页。
 *
 * 形态：整页提示页（不是弹窗、不是抽屉），页面结构与间距刻度参照切片 4 的
 * MobileMePage（2/4/6/8/12/16/20/24/32/40/48/64）。
 *
 * 三态（判定见 mobile-ai-guide.ts，只投影真实来源）：
 * - 空态：没有任何可确认的服务器来源 → 仍然给连接引导，不虚构地址；
 * - 未连接态：知道当前服务器但没有会话 → 连接引导 +「连接服务器」；
 * - 已连接态：已有会话 → 展示当前服务器与准备步骤，并提供「重新检查」。
 *
 * 不误报可聊：能力未就绪就明确说未就绪，页面内没有发送框、没有任何可对话的
 * 假象（A3：首版只交付连接引导，与 #1690 中继分开交付）。server-info 成功
 * 不代表可以对话，这里不做任何「可聊」推断。
 *
 * 不新建第二套账号/同步设置：不提供独立地址输入，不改账号与同步设置；
 * 当前服务器地址复用切片 4 的 RUNTIME_SERVER_ADDRESS_KEY 与页面同源 origin，
 * 连接动作复用既有登录入口 `/auth`（打包壳的服务器选择也在同一入口里）。
 */
import { computed, inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { MessageSquare, RefreshCw, Server } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { useAuthenticationStore } from '@memoflow/account-ui';
import { RUNTIME_SERVER_ADDRESS_KEY } from '../../di/keys';
import { resolveMobileServerAddress } from './mobile-me-page';
import { resolveMobileAiConnectionState, resolveMobileAiLoginTarget } from './mobile-ai-guide';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

/** 当前服务器地址来源（切片 4 的宿主端口；打包壳的 https://localhost 不算真实服务器）。 */
const runtimeServer = inject(RUNTIME_SERVER_ADDRESS_KEY, null);

/** 会话状态来源：既有账号/认证 store，不另造状态。 */
const authStore = useAuthenticationStore();

/**
 * 重新检查的计数：让「重新检查」重新读取注入端口与页面 origin，而不是复用
 * 上一次的判断。会话状态本身是响应式的，登录成功后页面自动跟着变。
 */
const checkRevision = ref(0);

const serverAddress = computed<string | null>(() => {
  void checkRevision.value;
  return resolveMobileServerAddress({
    pageOrigin: typeof window === 'undefined' ? null : window.location.origin,
    runtimeBaseUrl: runtimeServer?.baseUrl ?? null,
  });
});

const connectionState = computed(() =>
  resolveMobileAiConnectionState({
    serverAddress: serverAddress.value,
    hasSession: authStore.isAuthenticated,
  }),
);

/** 已连接：AI 能力仍未就绪（#1690 未接入），明确说明，不展示假发送框。 */
const connected = computed(() => connectionState.value === 'connected');

function refreshConnection(): void {
  checkRevision.value += 1;
}

/** 连接动作：进入既有登录入口，并带回本页地址。 */
function connectServer(): void {
  const target = resolveMobileAiLoginTarget(route.fullPath);
  void router.push(target).catch(() => {});
}
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-ai-guide"
    :data-mobile-ai-state="connectionState"
  >
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="mobile-ai-scroll">
      <div class="flex flex-col gap-4 px-4 py-4">
        <!-- 当前服务器：只投影真实来源，读不到时明说「尚未确认」，不虚构地址 -->
        <section
          class="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
          data-testid="mobile-ai-server"
          :aria-label="t('shell.mobile.ai.serverSection')"
        >
          <div class="flex items-center gap-2">
            <Server class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="text-xs text-muted-foreground">
              {{ t('shell.mobile.ai.serverLabel') }}
            </span>
          </div>
          <p
            v-if="serverAddress"
            class="min-w-0 break-all text-sm font-medium"
            data-testid="mobile-ai-server-address"
          >
            {{ serverAddress }}
          </p>
          <p v-else class="text-sm text-muted-foreground" data-testid="mobile-ai-server-unknown">
            {{ t('shell.mobile.ai.serverUnknown') }}
          </p>
        </section>

        <!-- 未连接 / 空态：连接引导 -->
        <section
          v-if="!connected"
          class="flex flex-col gap-3"
          data-testid="mobile-ai-connect-guide"
        >
          <div class="flex flex-col gap-2">
            <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
              {{ t('shell.mobile.ai.connectTitle') }}
            </h1>
            <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
              {{ t('shell.mobile.ai.connectDescription') }}
            </p>
          </div>
          <Button
            type="button"
            class="h-12 w-full"
            data-testid="mobile-ai-connect"
            @click="connectServer"
          >
            <MessageSquare class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.connectAction') }}
          </Button>
        </section>

        <!-- 已连接：AI 能力未就绪，明确说明 + 准备步骤 + 重新检查 -->
        <section v-else class="flex flex-col gap-3" data-testid="mobile-ai-not-ready">
          <div class="flex flex-col gap-2">
            <h1 class="text-base font-semibold" data-testid="mobile-ai-title">
              {{ t('shell.mobile.ai.connectedTitle') }}
            </h1>
            <p class="text-sm text-muted-foreground" data-testid="mobile-ai-description">
              {{ t('shell.mobile.ai.notReadyDescription') }}
            </p>
          </div>
          <section
            class="flex flex-col gap-1 rounded-xl border border-border bg-card p-3"
            data-testid="mobile-ai-prepare"
          >
            <p class="text-xs font-medium" data-testid="mobile-ai-prepare-title">
              {{ t('shell.mobile.ai.prepareTitle') }}
            </p>
            <p class="text-xs text-muted-foreground" data-testid="mobile-ai-prepare-steps">
              {{ t('shell.mobile.ai.prepareSteps') }}
            </p>
          </section>
          <Button
            type="button"
            variant="outline"
            class="h-12 w-full"
            data-testid="mobile-ai-refresh"
            @click="refreshConnection"
          >
            <RefreshCw class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.refreshAction') }}
          </Button>
        </section>
      </div>
    </div>
  </div>
</template>
