<script setup lang="ts">
/**
 * 「已连接应用」 — Apps & Permissions group (#1993).
 *
 * Combines two real read models into one list without merging same-named
 * clients:
 * - the Profile's local business policy (`getAccessOverview`): built-in T3
 *   agents (`t3:*`) and outside T3 sessions (`t3-session:*`);
 * - the hosted cloud connections/PATs (`EXTERNAL_AGENT_SERVICE_KEY`): cloud
 *   OAuth apps and personal access tokens.
 *
 * Each row shows the source, effective tier, last access and (hosted) expiry;
 * the adjustable range is the local policy only. Hosted credentials are
 * read-only here — the page explains that their scope is the credential's own
 * and that re-authorizing happens in the cloud app.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button, RadioGroup, RadioGroupItem, useConfirm } from '@memoflow/ui-vue-shadcn';
import type { BusinessAccessMode, LocalApplicationAccessRow } from '@memoflow/ai-contracts';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { classifyAccessError, useLocalAgentPort } from '../composables/accessSettings';
import { useSettingUiHost } from '../setting-ui-host';

const settingHost = useSettingUiHost();
const { SettingsObjectCard, SettingsSection, SettingsStatusBlock } = settingHost.components;
const { t } = useI18n();
const local = useLocalAgentPort();
const externalAgents = inject(settingHost.EXTERNAL_AGENT_SERVICE_KEY, null);
const identityScope = useSettingIdentityScope();

const MODES: readonly BusinessAccessMode[] = ['read-only', 'auto', 'full-access'];

interface HostedRow {
  readonly id: string;
  readonly kind: 'oauth' | 'pat';
  readonly name: string;
  readonly scopes: readonly string[];
  readonly lastAccessedAt: number | null;
  readonly expiresAt: number;
  readonly state: 'active' | 'expired' | 'revoked';
}

const applications = ref<LocalApplicationAccessRow[]>([]);
const revision = ref(1);
const hosted = ref<HostedRow[]>([]);
const hostedReadOnly = ref(false);
const pending = ref<string | null>(null);
const busy = computed(() => pending.value !== null);
const loading = computed(() => pending.value === 'load');
const loadError = ref(false);
const conflict = ref(false);
const actionError = ref<string | null>(null);
let generation = 0;
let disposed = false;

const rows = computed(() => [
  ...applications.value.map((row) => ({ kind: 'local' as const, row })),
  ...hosted.value.map((row) => ({ kind: 'hosted' as const, row })),
]);

function sourceLabel(row: LocalApplicationAccessRow): string {
  return t(`setting.accessConnectedApps.sources.${row.source}`);
}

function modeLabel(mode: BusinessAccessMode | null): string {
  return mode
    ? t(`setting.accessPermissions.modes.${mode}.label`)
    : t('setting.accessConnectedApps.defaultTier');
}

function formatTime(value: number | null): string {
  return settingHost.formatProductDateTime(value, t('setting.accessConnectedApps.never'));
}

function formatHostedTime(value: string): string {
  return settingHost.formatProductDateTime(value, t('setting.accessConnectedApps.never'));
}

function hostedState(row: HostedRow): string {
  return t(`setting.accessConnectedApps.hostedState.${row.state}`);
}

async function load() {
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = 'load';
  loadError.value = false;
  conflict.value = false;
  actionError.value = null;
  try {
    if (local && typeof local.getAccessOverview === 'function') {
      const overview = await local.getAccessOverview();
      if (disposed || current !== generation || identityScope.value !== scope) return;
      applications.value = [...overview.applications];
      revision.value = overview.revision;
    }
    await loadHosted(current, scope);
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    conflict.value = classifyAccessError(cause).kind === 'conflict';
    loadError.value = true;
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = null;
  }
}

async function loadHosted(current: number, scope: string) {
  const service = externalAgents;
  if (
    !service ||
    typeof service.capabilities !== 'function' ||
    typeof service.listPats !== 'function'
  ) {
    hosted.value = [];
    hostedReadOnly.value = false;
    return;
  }
  const capabilities = await service.capabilities();
  if (disposed || current !== generation || identityScope.value !== scope) return;
  if (!capabilities.ok) {
    if (capabilities.error.code === 'EAG_SERVICE_DISABLED') {
      hosted.value = [];
      hostedReadOnly.value = false;
      return;
    }
    hostedReadOnly.value = false;
    return;
  }
  const list: HostedRow[] = [];
  const toRow = (
    kind: 'oauth' | 'pat',
    id: string,
    name: string,
    scopes: readonly string[],
    expiresAt: string,
    revokedAt: string | null,
    lastUsedAt: string | null,
  ): HostedRow => {
    const expiry = Date.parse(expiresAt);
    const state: HostedRow['state'] = revokedAt
      ? 'revoked'
      : expiry <= Date.now()
        ? 'expired'
        : 'active';
    const used = lastUsedAt ? Date.parse(lastUsedAt) : NaN;
    return {
      id,
      kind,
      name,
      scopes,
      lastAccessedAt: Number.isFinite(used) ? used : null,
      expiresAt: Number.isFinite(expiry) ? expiry : 0,
      state,
    };
  };
  if (capabilities.data.oauth && typeof service.listConnections === 'function') {
    const connections = await service.listConnections();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    if (connections.ok) {
      for (const connection of connections.data) {
        list.push(
          toRow(
            'oauth',
            connection.id,
            connection.name,
            connection.scopes,
            connection.expiresAt,
            connection.revokedAt,
            connection.lastUsedAt,
          ),
        );
      }
      hostedReadOnly.value = true;
    }
  }
  const pats = await service.listPats();
  if (disposed || current !== generation || identityScope.value !== scope) return;
  if (pats.ok) {
    for (const pat of pats.data) {
      list.push(
        toRow('pat', pat.id, pat.name, pat.scopes, pat.expiresAt, pat.revokedAt, pat.lastUsedAt),
      );
    }
    hostedReadOnly.value = true;
  }
  hosted.value = list;
}

async function changeMode(row: LocalApplicationAccessRow, mode: BusinessAccessMode) {
  if (!local || busy.value || !row.adjustable) return;
  if (mode === row.effectiveMode) return;
  if (mode === 'full-access') {
    const confirmed = await useConfirm({
      title: t('setting.accessPermissions.fullAccess.confirmTitle'),
      description: t('setting.accessPermissions.fullAccess.confirmDescription', { app: row.name }),
      confirmText: t('setting.accessPermissions.fullAccess.confirm'),
      cancelText: t('setting.accessPermissions.fullAccess.cancel'),
      variant: 'destructive',
    });
    if (!confirmed || disposed) return;
  }
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = row.applicationId;
  loadError.value = false;
  conflict.value = false;
  actionError.value = null;
  try {
    await local.permissions({
      action: 'application_access',
      applicationId: row.applicationId,
      mode,
      expectedRevision: revision.value,
    });
    if (disposed || current !== generation || identityScope.value !== scope) return;
    if (typeof local.getAccessOverview !== 'function') return;
    const overview = await local.getAccessOverview();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    applications.value = [...overview.applications];
    revision.value = overview.revision;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    const error = classifyAccessError(cause);
    conflict.value = error.kind === 'conflict';
    actionError.value = error.kind === 'conflict' ? 'conflict' : 'failed';
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = null;
  }
}

async function revoke(row: LocalApplicationAccessRow) {
  if (!local || busy.value || !row.adjustable) return;
  const confirmed = await useConfirm({
    title: t('setting.accessConnectedApps.revokeTitle', { app: row.name }),
    description: t('setting.accessConnectedApps.revokeDescription', { app: row.name }),
    confirmText: t('setting.accessConnectedApps.revoke'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (!confirmed || disposed) return;
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = row.applicationId;
  loadError.value = false;
  conflict.value = false;
  actionError.value = null;
  try {
    await local.permissions({
      action: 'application_access',
      applicationId: row.applicationId,
      mode: null,
      expectedRevision: revision.value,
    });
    if (disposed || current !== generation || identityScope.value !== scope) return;
    if (typeof local.getAccessOverview !== 'function') return;
    const overview = await local.getAccessOverview();
    if (disposed || current !== generation || identityScope.value !== scope) return;
    applications.value = [...overview.applications];
    revision.value = overview.revision;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    const error = classifyAccessError(cause);
    conflict.value = error.kind === 'conflict';
    actionError.value = error.kind === 'conflict' ? 'conflict' : 'failed';
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = null;
  }
}

watch(identityScope, () => {
  generation += 1;
  pending.value = null;
  applications.value = [];
  hosted.value = [];
  loadError.value = false;
  conflict.value = false;
  actionError.value = null;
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
    :title="t('setting.accessConnectedApps.title')"
    :description="t('setting.accessConnectedApps.description')"
    test-id="access-connected-apps-section"
  >
    <div class="space-y-5">
      <SettingsStatusBlock
        v-if="!local && !externalAgents"
        kind="info"
        :description="t('setting.accessConnectedApps.unavailable')"
        test-id="access-connected-apps-unavailable"
      />
      <SettingsStatusBlock
        v-else-if="loading && !rows.length"
        kind="loading"
        :title="t('setting.accessConnectedApps.loading')"
        test-id="access-connected-apps-loading"
      />
      <SettingsStatusBlock
        v-else-if="loadError"
        kind="error"
        :title="t('setting.accessConnectedApps.errorTitle')"
        :description="
          conflict
            ? t('setting.accessPermissions.conflict')
            : t('setting.accessConnectedApps.error')
        "
        test-id="access-connected-apps-error"
      >
        <template #actions>
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="load">
            {{ t('setting.accessPermissions.retry') }}
          </Button>
        </template>
      </SettingsStatusBlock>
      <SettingsStatusBlock
        v-if="actionError"
        kind="error"
        :title="
          actionError === 'conflict'
            ? t('setting.accessConnectedApps.conflictTitle')
            : t('setting.accessConnectedApps.actionFailedTitle')
        "
        :description="
          actionError === 'conflict'
            ? t('setting.accessPermissions.conflict')
            : t('setting.accessConnectedApps.actionFailed')
        "
        test-id="access-connected-apps-action-error"
      />

      <p
        v-if="!rows.length && !loading && !loadError"
        class="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-sm text-muted-foreground"
        data-testid="access-connected-apps-empty"
      >
        {{ t('setting.accessConnectedApps.empty') }}
      </p>

      <SettingsObjectCard
        v-for="item in rows"
        :key="
          item.kind === 'local' ? item.row.applicationId : `hosted:${item.row.kind}:${item.row.id}`
        "
        :data-testid="`access-connected-app-${item.kind === 'local' ? item.row.applicationId : item.row.id}`"
      >
        <template v-if="item.kind === 'local'">
          <div class="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <p class="truncate text-sm font-medium text-foreground">{{ item.row.name }}</p>
              <p class="text-xs text-muted-foreground">
                {{ sourceLabel(item.row) }} · {{ item.row.applicationId }}
              </p>
            </div>
            <span class="shrink-0 text-xs font-medium text-foreground">
              {{ modeLabel(item.row.effectiveMode) }}
            </span>
          </div>
          <p class="mt-2 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessConnectedApps.lastAccess') }}:
            {{ formatTime(item.row.lastAccessedAt) }} ·
            {{ t('setting.accessConnectedApps.expires') }}:
            {{ t('setting.accessConnectedApps.noExpiry') }}
          </p>
          <p
            v-if="item.row.revoked"
            class="mt-2 text-xs text-destructive"
            data-testid="access-connected-app-revoked"
          >
            {{ t('setting.accessConnectedApps.revokedNotice') }}
          </p>
          <div v-if="item.row.adjustable" class="mt-3 flex flex-wrap items-center gap-3">
            <RadioGroup
              :model-value="item.row.effectiveMode ?? 'read-only'"
              class="flex flex-wrap gap-2"
              :disabled="busy || item.row.revoked"
              :aria-label="t('setting.accessConnectedApps.modeLabel', { app: item.row.name })"
              @update:model-value="changeMode(item.row, $event as BusinessAccessMode)"
            >
              <label
                v-for="mode in MODES"
                :key="mode"
                class="flex cursor-pointer items-center gap-1.5 text-xs"
              >
                <RadioGroupItem :value="mode" class="size-3.5" />
                <span>{{ t(`setting.accessPermissions.modes.${mode}.label`) }}</span>
              </label>
            </RadioGroup>
            <Button
              v-if="!item.row.revoked"
              variant="outline"
              size="sm"
              class="ms-auto h-7 text-xs"
              :disabled="busy"
              @click="revoke(item.row)"
            >
              {{ t('setting.accessConnectedApps.revoke') }}
            </Button>
          </div>
        </template>
        <template v-else>
          <div class="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <p class="truncate text-sm font-medium text-foreground">{{ item.row.name }}</p>
              <p class="text-xs text-muted-foreground">
                {{
                  item.row.kind === 'oauth'
                    ? t('setting.accessConnectedApps.sources.hostedOAuth')
                    : t('setting.accessConnectedApps.sources.hostedPat')
                }}
              </p>
            </div>
            <span class="shrink-0 text-xs font-medium text-foreground">
              {{ hostedState(item.row) }}
            </span>
          </div>
          <p class="mt-2 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessConnectedApps.lastAccess') }}:
            {{ formatTime(item.row.lastAccessedAt) }} ·
            {{ t('setting.accessConnectedApps.expires') }}:
            {{ formatHostedTime(new Date(item.row.expiresAt).toISOString()) }}
          </p>
          <p class="mt-2 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessConnectedApps.scopes') }}:
            {{ item.row.scopes.join(' · ') || '—' }}
          </p>
        </template>
      </SettingsObjectCard>

      <div
        v-if="hostedReadOnly"
        class="space-y-1 rounded-lg bg-muted/20 px-3 py-2.5 text-xs leading-5 text-muted-foreground"
        data-testid="access-connected-apps-hosted-note"
      >
        <p>{{ t('setting.accessConnectedApps.hostedReadOnly') }}</p>
      </div>
    </div>
  </SettingsSection>
</template>
