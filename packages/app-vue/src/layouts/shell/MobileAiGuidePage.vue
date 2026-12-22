<script setup lang="ts">
import { computed, inject } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { MessageSquare, Server } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { useAuthenticationStore } from '@memoflow/account-ui';
import { RUNTIME_SERVER_ADDRESS_KEY } from '../../di/keys';
import { resolveMobileServerAddress } from './mobile-me-page';
import { resolveMobileAiConnectionState, resolveMobileAiLoginTarget } from './mobile-ai-guide';
import { resolveMobileAiGuideState } from './mobile-ai-desktop';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

/** 当前服务器地址来源（切片 4 的宿主端口；打包壳的 https://localhost 不算真实服务器）。 */
const runtimeServer = inject(RUNTIME_SERVER_ADDRESS_KEY, null);

/** 会话状态来源：既有账号/认证 store，不另造状态。 */
const authStore = useAuthenticationStore();

const serverAddress = computed(() =>
  resolveMobileServerAddress({
    pageOrigin: typeof window === 'undefined' ? null : window.location.origin,
    runtimeBaseUrl: runtimeServer?.baseUrl ?? null,
  }),
);

const connectionState = computed(() =>
  resolveMobileAiConnectionState({
    serverAddress: serverAddress.value,
    hasSession: authStore.isAuthenticated,
  }),
);

const desktopGuideState = computed(() =>
  resolveMobileAiGuideState({
    hasSession: authStore.isAuthenticated,
    // 桌面配对尚未接入，服务器会话无法提供电脑状态。
    desktopState: null,
  }),
);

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
    :data-mobile-ai-desktop-state="desktopGuideState"
  >
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="mobile-ai-scroll">
      <div class="flex flex-col gap-4 px-4 py-4">
        <div data-testid="mobile-ai-desktop-guide">
          <section
            v-if="desktopGuideState === 'sign-in-required'"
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
          </section>
        </div>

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
      </div>
    </div>
  </div>
</template>
