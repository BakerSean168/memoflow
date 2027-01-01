<script setup lang="ts">
/**
 * 「MCP 服务」 — Apps & Permissions group (#1993).
 *
 * Shows the real state of the Profile's managed T3 MCP service and the single
 * switch that allows other apps to reach MemoFlow business tools ("允许其他应用
 * 访问 MemoFlow"). The switch only gates outside MCP sessions on discovery and
 * on every call; it never stops the T3 runtime and leaves built-in T3 threads
 * untouched. Capabilities the host does not report are not rendered as fake
 * controls.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Copy } from '@lucide/vue';
import { Button, Switch } from '@memoflow/ui-vue-shadcn';
import type { LocalMcpServiceState } from '@memoflow/ai-contracts';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { classifyAccessError, useLocalAgentPort } from '../composables/accessSettings';
import { useSettingUiHost } from '../setting-ui-host';

const settingHost = useSettingUiHost();
const { SettingsObjectCard, SettingsPropertyRow, SettingsSection, SettingsStatusBlock } =
  settingHost.components;
const { t } = useI18n();
const local = useLocalAgentPort();
const identityScope = useSettingIdentityScope();

const state = ref<LocalMcpServiceState>();
const pending = ref(false);
const loading = computed(() => !state.value && pending.value);
const loadError = ref(false);
const conflict = ref(false);
const copied = ref<'idle' | 'ok' | 'failed'>('idle');
const copyTimer = ref<ReturnType<typeof setTimeout> | null>(null);
let generation = 0;
let disposed = false;

const hasServiceState = computed(() => typeof local?.getMcpServiceState === 'function');
const hasSwitch = computed(() => typeof local?.setMcpServiceSettings === 'function');
const canCopy = computed(() => Boolean(state.value?.endpoint?.url));

function stateLabel(value: LocalMcpServiceState['serviceState'] | undefined): string {
  if (!value) return t('setting.accessMcp.unknown');
  return t(`setting.accessMcp.serviceState.${value}`);
}

async function load() {
  if (!local || typeof local.getMcpServiceState !== 'function') return;
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = true;
  loadError.value = false;
  conflict.value = false;
  try {
    const next = await local.getMcpServiceState();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    state.value = next;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    conflict.value = classifyAccessError(cause).kind === 'conflict';
    loadError.value = true;
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = false;
  }
}

async function toggle(allowed: boolean) {
  if (!local || typeof local.setMcpServiceSettings !== 'function' || pending.value) return;
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = true;
  loadError.value = false;
  conflict.value = false;
  try {
    const next = await local.setMcpServiceSettings({ externalBusinessAllowed: allowed });
    if (disposed || current !== generation || identityScope.value !== scope) return;
    state.value = next;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    conflict.value = classifyAccessError(cause).kind === 'conflict';
    loadError.value = true;
    // Roll back the visual switch: the real state is unchanged on failure.
    if (state.value) state.value = { ...state.value, externalBusinessAllowed: !allowed };
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = false;
  }
}

async function copyAddress() {
  const url = state.value?.endpoint?.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    copied.value = 'ok';
  } catch {
    copied.value = 'failed';
  }
  if (copyTimer.value) clearTimeout(copyTimer.value);
  copyTimer.value = setTimeout(() => {
    copied.value = 'idle';
  }, 2000);
}

watch(identityScope, () => {
  generation += 1;
  pending.value = false;
  state.value = undefined;
  loadError.value = false;
  conflict.value = false;
  copied.value = 'idle';
  void load();
});

onMounted(() => void load());
onBeforeUnmount(() => {
  disposed = true;
  generation += 1;
  if (copyTimer.value) clearTimeout(copyTimer.value);
});
</script>

<template>
  <SettingsSection
    :title="t('setting.accessMcp.title')"
    :description="t('setting.accessMcp.description')"
    test-id="access-mcp-section"
  >
    <div class="space-y-5">
      <SettingsStatusBlock
        v-if="!local"
        kind="info"
        :description="t('setting.accessMcp.unavailable')"
        test-id="access-mcp-unavailable"
      />
      <SettingsStatusBlock
        v-else-if="loading"
        kind="loading"
        :title="t('setting.accessMcp.loading')"
        test-id="access-mcp-loading"
      />
      <SettingsStatusBlock
        v-else-if="loadError"
        kind="error"
        :title="t('setting.accessMcp.errorTitle')"
        :description="
          conflict ? t('setting.accessPermissions.conflict') : t('setting.accessMcp.error')
        "
        test-id="access-mcp-error"
      >
        <template #actions>
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="load">
            {{ t('setting.accessPermissions.retry') }}
          </Button>
        </template>
      </SettingsStatusBlock>

      <template v-if="state">
        <SettingsObjectCard test-id="access-mcp-service">
          <SettingsPropertyRow
            :label="t('setting.accessMcp.allowLabel')"
            :description="t('setting.accessMcp.allowDescription')"
            layout="toggle"
            test-id="access-mcp-allow-row"
          >
            <Switch
              v-if="hasSwitch"
              :model-value="state.externalBusinessAllowed"
              :disabled="pending"
              :aria-label="t('setting.accessMcp.allowLabel')"
              data-testid="access-mcp-allow-switch"
              @update:model-value="toggle($event === true)"
            />
            <span v-else class="text-xs text-muted-foreground">
              {{ t('setting.accessMcp.allowUnsupported') }}
            </span>
          </SettingsPropertyRow>
          <p
            class="mt-3 border-t border-border/60 pt-3 text-xs leading-5 text-muted-foreground"
            data-testid="access-mcp-allow-note"
          >
            {{
              state.externalBusinessAllowed
                ? t('setting.accessMcp.allowOnNote')
                : t('setting.accessMcp.allowOffNote')
            }}
          </p>
          <p class="mt-1 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessMcp.runtimeUnaffected') }}
          </p>
        </SettingsObjectCard>

        <SettingsObjectCard test-id="access-mcp-status">
          <SettingsPropertyRow
            :label="t('setting.accessMcp.serviceStateLabel')"
            :description="t('setting.accessMcp.serviceStateDescription')"
            test-id="access-mcp-state-row"
          >
            <span class="text-sm font-medium" data-testid="access-mcp-state">
              {{ stateLabel(state.serviceState) }}
            </span>
          </SettingsPropertyRow>
          <SettingsPropertyRow
            v-if="hasServiceState"
            :label="t('setting.accessMcp.transportLabel')"
            :description="t('setting.accessMcp.transportDescription')"
            test-id="access-mcp-transport-row"
          >
            <span class="text-sm" data-testid="access-mcp-transport">
              {{ t('setting.accessMcp.transportValue') }}
            </span>
          </SettingsPropertyRow>
          <SettingsPropertyRow
            v-if="state.endpoint"
            :label="t('setting.accessMcp.addressLabel')"
            :description="t('setting.accessMcp.addressDescription')"
            test-id="access-mcp-address-row"
          >
            <div class="flex min-w-0 items-center gap-2">
              <code
                class="block min-w-0 truncate rounded-md bg-muted/40 px-2 py-1 text-xs text-foreground"
                data-testid="access-mcp-address"
                >{{ state.endpoint.url }}</code
              >
              <Button
                variant="ghost"
                size="icon"
                class="size-7 shrink-0"
                :aria-label="t('setting.accessMcp.copyAddress')"
                data-testid="access-mcp-copy"
                @click="copyAddress"
              >
                <Copy class="size-3.5" aria-hidden="true" />
              </Button>
            </div>
            <p
              v-if="copied !== 'idle'"
              class="mt-1 text-right text-xs"
              :class="copied === 'ok' ? 'text-muted-foreground' : 'text-destructive'"
              data-testid="access-mcp-copy-result"
            >
              {{
                copied === 'ok' ? t('setting.accessMcp.copied') : t('setting.accessMcp.copyFailed')
              }}
            </p>
          </SettingsPropertyRow>
        </SettingsObjectCard>

        <SettingsObjectCard test-id="access-mcp-guide">
          <p class="text-sm font-medium text-foreground">{{ t('setting.accessMcp.guideTitle') }}</p>
          <p class="mt-1 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessMcp.guideDescription') }}
          </p>
          <ol class="mt-2 list-decimal space-y-1 ps-5 text-xs leading-5 text-muted-foreground">
            <li>{{ t('setting.accessMcp.guideStep1') }}</li>
            <li>{{ t('setting.accessMcp.guideStep2') }}</li>
            <li>{{ t('setting.accessMcp.guideStep3') }}</li>
          </ol>
          <p
            v-if="state.serviceState !== 'ready' || !state.endpoint"
            class="mt-2 text-xs text-muted-foreground"
            data-testid="access-mcp-endpoint-unavailable"
          >
            {{ t('setting.accessMcp.addressUnavailable') }}
          </p>
          <p v-else class="mt-2 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessMcp.guideAuthNote') }}
          </p>
        </SettingsObjectCard>

        <SettingsObjectCard test-id="access-mcp-diagnostics">
          <p class="text-sm font-medium text-foreground">
            {{ t('setting.accessMcp.diagnosticsTitle') }}
          </p>
          <p class="mt-1 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessMcp.diagnosticsDescription') }}
          </p>
          <dl class="mt-2 grid gap-1 text-xs leading-5 text-muted-foreground">
            <div class="flex gap-2">
              <dt>{{ t('setting.accessMcp.serviceStateLabel') }}:</dt>
              <dd data-testid="access-mcp-diag-state">{{ stateLabel(state.serviceState) }}</dd>
            </div>
            <div class="flex gap-2">
              <dt>{{ t('setting.accessMcp.allowLabel') }}:</dt>
              <dd data-testid="access-mcp-diag-allow">
                {{
                  state.externalBusinessAllowed
                    ? t('setting.accessMcp.on')
                    : t('setting.accessMcp.off')
                }}
              </dd>
            </div>
            <div class="flex gap-2">
              <dt>{{ t('setting.accessMcp.addressLabel') }}:</dt>
              <dd data-testid="access-mcp-diag-address">
                {{
                  state.endpoint ? t('setting.accessMcp.present') : t('setting.accessMcp.absent')
                }}
              </dd>
            </div>
          </dl>
        </SettingsObjectCard>
      </template>
    </div>
  </SettingsSection>
</template>
