<script setup lang="ts">
/**
 * 「活动记录」 — Apps & Permissions group (#1993).
 *
 * Reads the Profile's real business-permission audit (`permission_audit`
 * command → `ai_permission_audit_local`): operation, decision, who decided it,
 * whether it executed and the risk class. Rows never carry a token, a full
 * request, a prompt or note content — the audit schema only stores ids and
 * decision metadata.
 *
 * Filters narrow by application, time window and result. A denied row can
 * jump to the settings that own that application identity (`access-apps` for
 * an explicit grant, or `access-permissions` for the built-in default).
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  SETTINGS_SECTION_NAVIGATION_KEY,
  type SettingsSectionId,
} from '@memoflow/ui-host-contracts';
import type { PermissionAuditRecord } from '@memoflow/ai-contracts';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { classifyAccessError, useLocalAgentPort } from '../composables/accessSettings';
import { useSettingUiHost } from '../setting-ui-host';

const settingHost = useSettingUiHost();
const { SettingsObjectCard, SettingsSection, SettingsStatusBlock } = settingHost.components;
const { t } = useI18n();
const local = useLocalAgentPort();
const identityScope = useSettingIdentityScope();
const navigation = inject(SETTINGS_SECTION_NAVIGATION_KEY, null);

type ResultFilter = 'all' | 'allowed' | 'denied';
type TimeFilter = 'all' | '1h' | '24h' | '7d';

const audit = ref<PermissionAuditRecord[]>([]);
const pending = ref(false);
const loading = computed(() => pending.value && !audit.value.length);
const loadError = ref(false);
const conflict = ref(false);
const appFilter = ref('all');
const resultFilter = ref<ResultFilter>('all');
const timeFilter = ref<TimeFilter>('all');
let generation = 0;
let disposed = false;

const hasAudit = computed(() => typeof local?.listPermissionAudit === 'function');

/** Application identity an audit row belongs to, matching the policy keys. */
function applicationIdOf(record: PermissionAuditRecord): string {
  if (record.agentId.startsWith('external-mcp:')) {
    const id = record.agentId.slice('external-mcp:'.length);
    return record.conversationId?.startsWith('external:') ? `t3-session:${id}` : `gateway:${id}`;
  }
  return `t3:${record.agentId}`;
}

const appOptions = computed(() => {
  const ids = new Set<string>();
  for (const record of audit.value) ids.add(applicationIdOf(record));
  return [...ids].sort();
});

const timeThreshold = computed(() => {
  const now = Date.now();
  switch (timeFilter.value) {
    case '1h':
      return now - 60 * 60 * 1000;
    case '24h':
      return now - 24 * 60 * 60 * 1000;
    case '7d':
      return now - 7 * 24 * 60 * 60 * 1000;
    default:
      return 0;
  }
});

const visible = computed(() =>
  audit.value.filter((record) => {
    if (appFilter.value !== 'all' && applicationIdOf(record) !== appFilter.value) return false;
    if (timeFilter.value !== 'all' && record.occurredAt < timeThreshold.value) return false;
    if (resultFilter.value === 'allowed' && record.decision !== 'allow') return false;
    if (resultFilter.value === 'denied' && record.decision === 'allow') return false;
    return true;
  }),
);

function decisionLabel(record: PermissionAuditRecord): string {
  return t(`setting.accessActivity.decisions.${record.decision}`);
}

function decidedByLabel(record: PermissionAuditRecord): string {
  return t(`setting.accessActivity.decidedBy.${record.decidedBy}`);
}

function executionLabel(record: PermissionAuditRecord): string {
  return t(`setting.accessActivity.execution.${record.execution}`);
}

function failureReason(record: PermissionAuditRecord): string {
  if (record.decision !== 'allow') {
    const reason = t(`setting.accessActivity.reasons.${record.decidedBy}`);
    return record.ruleId ? `${reason} (${record.ruleId})` : reason;
  }
  if (record.execution === 'failed') return t('setting.accessActivity.reasons.executionFailed');
  return '';
}

function formatTime(value: number): string {
  return settingHost.formatProductDateTime(value);
}

function locateSetting(record: PermissionAuditRecord) {
  if (!navigation) return;
  const applicationId = applicationIdOf(record);
  const target: SettingsSectionId = applicationId.startsWith('t3:')
    ? 'access-permissions'
    : 'access-apps';
  navigation.navigate(target);
}

async function load() {
  if (!local || typeof local.listPermissionAudit !== 'function') return;
  const current = ++generation;
  const scope = identityScope.value;
  pending.value = true;
  loadError.value = false;
  conflict.value = false;
  try {
    const rows = await local.listPermissionAudit(200);
    if (disposed || current !== generation || identityScope.value !== scope) return;
    audit.value = rows;
  } catch (cause) {
    if (disposed || current !== generation || identityScope.value !== scope) return;
    conflict.value = classifyAccessError(cause).kind === 'conflict';
    loadError.value = true;
  } finally {
    if (!disposed && current === generation && identityScope.value === scope) pending.value = false;
  }
}

watch(identityScope, () => {
  generation += 1;
  pending.value = false;
  audit.value = [];
  loadError.value = false;
  conflict.value = false;
  appFilter.value = 'all';
  resultFilter.value = 'all';
  timeFilter.value = 'all';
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
    :title="t('setting.accessActivity.title')"
    :description="t('setting.accessActivity.description')"
    test-id="access-activity-section"
  >
    <div class="space-y-5">
      <SettingsStatusBlock
        v-if="!hasAudit"
        kind="info"
        :description="t('setting.accessActivity.unavailable')"
        test-id="access-activity-unavailable"
      />
      <SettingsStatusBlock
        v-else-if="loading"
        kind="loading"
        :title="t('setting.accessActivity.loading')"
        test-id="access-activity-loading"
      />
      <SettingsStatusBlock
        v-else-if="loadError"
        kind="error"
        :title="t('setting.accessActivity.errorTitle')"
        :description="
          conflict ? t('setting.accessPermissions.conflict') : t('setting.accessActivity.error')
        "
        test-id="access-activity-error"
      >
        <template #actions>
          <Button variant="outline" size="sm" class="h-7 text-xs" @click="load">
            {{ t('setting.accessPermissions.retry') }}
          </Button>
        </template>
      </SettingsStatusBlock>

      <template v-if="hasAudit && !loadError">
        <div class="flex flex-wrap items-end gap-3" data-testid="access-activity-filters">
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('setting.accessActivity.filters.app') }}
            <select
              v-model="appFilter"
              class="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              data-testid="access-activity-filter-app"
            >
              <option value="all">{{ t('setting.accessActivity.filters.allApps') }}</option>
              <option v-for="id in appOptions" :key="id" :value="id">{{ id }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('setting.accessActivity.filters.time') }}
            <select
              v-model="timeFilter"
              class="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              data-testid="access-activity-filter-time"
            >
              <option value="all">{{ t('setting.accessActivity.filters.allTime') }}</option>
              <option value="1h">{{ t('setting.accessActivity.filters.lastHour') }}</option>
              <option value="24h">{{ t('setting.accessActivity.filters.lastDay') }}</option>
              <option value="7d">{{ t('setting.accessActivity.filters.lastWeek') }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-xs text-muted-foreground">
            {{ t('setting.accessActivity.filters.result') }}
            <select
              v-model="resultFilter"
              class="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              data-testid="access-activity-filter-result"
            >
              <option value="all">{{ t('setting.accessActivity.filters.allResults') }}</option>
              <option value="allowed">{{ t('setting.accessActivity.decisions.allow') }}</option>
              <option value="denied">{{ t('setting.accessActivity.decisions.deny') }}</option>
            </select>
          </label>
        </div>

        <p
          v-if="!visible.length && !pending"
          class="rounded-lg border border-dashed border-border/70 px-4 py-6 text-center text-sm text-muted-foreground"
          data-testid="access-activity-empty"
        >
          {{ t('setting.accessActivity.empty') }}
        </p>

        <SettingsObjectCard
          v-for="record in visible"
          :key="record.id"
          :data-testid="`access-activity-row-${record.id}`"
        >
          <div class="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 space-y-1">
              <p class="truncate text-sm font-medium text-foreground">
                {{ record.operationId }}
              </p>
              <p class="text-xs text-muted-foreground">
                {{ applicationIdOf(record) }} · {{ formatTime(record.occurredAt) }}
              </p>
            </div>
            <span
              class="shrink-0 text-xs font-medium"
              :class="record.decision === 'allow' ? 'text-foreground' : 'text-destructive'"
              data-testid="access-activity-decision"
            >
              {{ decisionLabel(record) }}
            </span>
          </div>
          <p class="mt-2 text-xs leading-5 text-muted-foreground">
            {{ t('setting.accessActivity.approvalSource') }}: {{ decidedByLabel(record) }} ·
            {{ t('setting.accessActivity.executionLabel') }}: {{ executionLabel(record) }}
          </p>
          <p
            v-if="failureReason(record)"
            class="mt-1 text-xs leading-5 text-destructive"
            data-testid="access-activity-reason"
          >
            {{ failureReason(record) }}
          </p>
          <Button
            v-if="record.decision !== 'allow' && navigation"
            variant="outline"
            size="sm"
            class="mt-2 h-7 text-xs"
            data-testid="access-activity-locate"
            @click="locateSetting(record)"
          >
            {{ t('setting.accessActivity.locateSetting') }}
          </Button>
        </SettingsObjectCard>
      </template>
    </div>
  </SettingsSection>
</template>
