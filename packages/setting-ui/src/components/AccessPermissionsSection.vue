<script setup lang="ts">
/**
 * 「访问权限」 — Apps & Permissions group, first entry (#1993).
 *
 * Shows only the three business access tiers (read-only / auto / full-access),
 * one behaviour sentence each, for the Profile's built-in applications that
 * have no explicit grant. Selecting a tier writes the profile default through
 * the trusted settings channel (`default_access`), so the value shown and the
 * real call result stay the same policy (`resolveApplicationAccess`).
 *
 * An explicit per-application grant is never changed here: the page says so,
 * and the connected-apps page owns those overrides.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ShieldCheck } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { Button, Label, RadioGroup, RadioGroupItem, useConfirm } from '@memoflow/ui-vue-shadcn';
import type {
  BusinessAccessMode,
  LocalApplicationAccessOverview,
  PermissionCommand,
} from '@memoflow/ai-contracts';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { classifyAccessError, useLocalAgentPort } from '../composables/accessSettings';
import { useSettingUiHost } from '../setting-ui-host';

const settingHost = useSettingUiHost();
const { SettingsObjectCard, SettingsSection, SettingsStatusBlock } = settingHost.components;
const { t } = useI18n();
const local = useLocalAgentPort();
const identityScope = useSettingIdentityScope();

const MODES: readonly BusinessAccessMode[] = ['read-only', 'auto', 'full-access'];

const overview = ref<LocalApplicationAccessOverview>();
const pending = ref<PermissionCommand['action'] | null>(null);
const busy = computed(() => pending.value !== null);
const loading = computed(() => pending.value === 'snapshot' && !overview.value);
const conflict = ref(false);
const loadError = ref(false);
let generation = 0;
let disposed = false;

/** The selected tier is the stored default, or the fresh-identity default. */
const selectedMode = computed<BusinessAccessMode>(() => {
  const value = overview.value;
  if (!value) return 'auto';
  return value.defaultBuiltInMode ?? value.newBuiltInDefault;
});
const hasStoredDefault = computed(() => overview.value?.defaultBuiltInMode != null);

function errorText(): string {
  if (conflict.value) return t('setting.accessPermissions.conflict');
  return t('setting.accessPermissions.error');
}

async function load() {
  if (!local || typeof local.getAccessOverview !== 'function') return;
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = 'snapshot';
  loadError.value = false;
  conflict.value = false;
  try {
    const next = await local.getAccessOverview();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    overview.value = next;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    const error = classifyAccessError(cause);
    conflict.value = error.kind === 'conflict';
    loadError.value = true;
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = null;
  }
}

async function applyMode(mode: BusinessAccessMode) {
  if (!local || busy.value || !overview.value || mode === selectedMode.value) return;
  if (mode === 'full-access') {
    const confirmed = await useConfirm({
      title: t('setting.accessPermissions.fullAccess.confirmTitle'),
      description: t('setting.accessPermissions.fullAccess.confirmDescription', {
        app: t('setting.accessPermissions.fullAccess.appName'),
      }),
      confirmText: t('setting.accessPermissions.fullAccess.confirm'),
      cancelText: t('setting.accessPermissions.fullAccess.cancel'),
      variant: 'destructive',
    });
    if (!confirmed || disposed) return;
  }
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = 'default_access';
  loadError.value = false;
  conflict.value = false;
  try {
    const command = {
      action: 'default_access' as const,
      mode,
      expectedRevision: overview.value.revision,
    };
    if (typeof local.permissions !== 'function')
      throw Object.assign(new Error('unsupported'), { code: 'VALIDATION_ERROR' });
    await local.permissions(command);
    if (disposed || current !== generation || identityScope.value !== scope) return;
    if (typeof local.getAccessOverview !== 'function') return;
    const next = await local.getAccessOverview();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    overview.value = next;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    const error = classifyAccessError(cause);
    conflict.value = error.kind === 'conflict';
    loadError.value = true;
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = null;
  }
}

watch(identityScope, () => {
  generation += 1;
  pending.value = null;
  overview.value = undefined;
  loadError.value = false;
  conflict.value = false;
  void load();
});

onMounted(() => void load());
onBeforeUnmount(() => {
  disposed = true;
  generation += 1;
});
</script>

<template>
  <SettingsSection
    :title="t('setting.accessPermissions.title')"
    :description="t('setting.accessPermissions.description')"
    test-id="access-permissions-section"
  >
    <div class="space-y-5">
      <SettingsStatusBlock
        v-if="!local"
        kind="info"
        :description="t('setting.accessPermissions.unavailable')"
        test-id="access-permissions-unavailable"
      />
      <SettingsStatusBlock
        v-else-if="loading"
        kind="loading"
        :title="t('setting.accessPermissions.loading')"
        test-id="access-permissions-loading"
      />
      <SettingsStatusBlock
        v-else-if="loadError"
        kind="error"
        :title="t('setting.accessPermissions.errorTitle')"
        :description="errorText()"
        test-id="access-permissions-error"
      >
        <template #actions>
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="load">
            {{ t('setting.accessPermissions.retry') }}
          </Button>
        </template>
      </SettingsStatusBlock>

      <template v-if="overview">
        <SettingsObjectCard test-id="access-permissions-modes">
          <RadioGroup
            :model-value="selectedMode"
            class="gap-2"
            :aria-label="t('setting.accessPermissions.modesLabel')"
            :disabled="busy"
            @update:model-value="applyMode($event as BusinessAccessMode)"
          >
            <Label
              v-for="mode in MODES"
              :key="mode"
              class="flex cursor-pointer items-start gap-3 rounded-xl border border-border/70 px-3 py-3 transition-colors hover:bg-muted/40 has-[:checked]:border-primary/65 has-[:checked]:bg-primary/5 focus-within:ring-2 focus-within:ring-primary"
              :data-testid="`access-permissions-mode-${mode}`"
            >
              <RadioGroupItem :id="`access-mode-${mode}`" :value="mode" class="mt-0.5" />
              <span class="min-w-0 space-y-1">
                <span class="block text-sm font-medium text-foreground">
                  {{ t(`setting.accessPermissions.modes.${mode}.label`) }}
                </span>
                <span class="block text-xs leading-5 text-muted-foreground">
                  {{ t(`setting.accessPermissions.modes.${mode}.hint`) }}
                </span>
              </span>
            </Label>
          </RadioGroup>
          <p
            class="mt-3 flex items-start gap-2 border-t border-border/60 pt-3 text-xs leading-5 text-muted-foreground"
            data-testid="access-permissions-effective"
          >
            <ShieldCheck class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            {{
              hasStoredDefault
                ? t('setting.accessPermissions.effectiveStored', {
                    mode: t(`setting.accessPermissions.modes.${selectedMode}.label`),
                  })
                : t('setting.accessPermissions.effectiveDefault', {
                    mode: t(`setting.accessPermissions.modes.${selectedMode}.label`),
                  })
            }}
          </p>
        </SettingsObjectCard>

        <div
          class="space-y-1 rounded-lg bg-muted/20 px-3 py-2.5 text-xs leading-5 text-muted-foreground"
          data-testid="access-permissions-scope"
        >
          <p>{{ t('setting.accessPermissions.scopeLocation') }}</p>
          <p>{{ t('setting.accessPermissions.scopeDefaults') }}</p>
          <p>{{ t('setting.accessPermissions.scopeExplicitGrants') }}</p>
          <p data-testid="access-permissions-local-only">
            {{ t('setting.accessPermissions.localOnly') }}
          </p>
        </div>
      </template>
    </div>
  </SettingsSection>
</template>
