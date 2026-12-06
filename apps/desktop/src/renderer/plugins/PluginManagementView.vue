<template>
  <section
    class="flex h-full min-h-0 flex-col overflow-y-auto"
    data-testid="plugin-management-view"
  >
    <header class="flex items-start gap-3 border-b border-[hsl(var(--border-subtle))] px-6 py-5">
      <Button
        variant="ghost"
        size="icon-sm"
        class="mt-0.5 shrink-0"
        :aria-label="t('pluginManagement.back')"
        data-testid="plugin-management-back"
        @click="goBack"
      >
        <ArrowLeft class="size-4" aria-hidden="true" />
      </Button>
      <div class="min-w-0">
        <h1 class="text-lg font-semibold">{{ t('pluginManagement.title') }}</h1>
        <p class="mt-1 text-sm text-muted-foreground">{{ t('pluginManagement.subtitle') }}</p>
      </div>
    </header>

    <div class="flex-1 px-6 py-5">
      <p
        v-if="loading && plugins.length === 0"
        class="text-sm text-muted-foreground"
        data-testid="plugin-management-loading"
      >
        {{ t('pluginManagement.loading') }}
      </p>

      <div
        v-else-if="loadError && plugins.length === 0"
        class="flex flex-col items-start gap-3 rounded-lg border border-border p-5"
        data-testid="plugin-management-load-error"
      >
        <p class="text-sm text-destructive">{{ t('pluginManagement.errors.LOAD_FAILED') }}</p>
        <Button variant="outline" size="sm" @click="load()">
          {{ t('pluginManagement.retry') }}
        </Button>
      </div>

      <div
        v-else-if="plugins.length === 0"
        class="rounded-lg border border-dashed border-border p-8 text-center"
        data-testid="plugin-management-empty"
      >
        <p class="font-medium">{{ t('pluginManagement.empty.title') }}</p>
        <p class="mt-1 text-sm text-muted-foreground">
          {{ t('pluginManagement.empty.description') }}
        </p>
      </div>

      <ul v-else class="space-y-3" data-testid="plugin-management-list">
        <li
          v-for="plugin in plugins"
          :key="plugin.id"
          class="rounded-lg border border-border bg-[hsl(var(--surface-raised)/0.35)]"
          :data-testid="`plugin-row-${plugin.id}`"
        >
          <div class="flex flex-wrap items-center gap-3 px-4 py-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate font-medium" :data-testid="`plugin-id-${plugin.id}`">
                  {{ plugin.id }}
                </span>
                <Badge variant="outline" :data-state="displayState(plugin)">
                  {{ t(`pluginManagement.state.${displayState(plugin)}`) }}
                </Badge>
                <span class="text-xs text-muted-foreground">{{ plugin.version }}</span>
              </div>
              <p class="mt-1 text-xs text-muted-foreground">
                {{ t('pluginManagement.summary.imports', { count: plugin.imports.length }) }} ·
                {{ t('pluginManagement.summary.exports', { count: plugin.exports.length }) }} ·
                {{ t('pluginManagement.summary.pages', { count: plugin.pages.length }) }} ·
                {{ t('pluginManagement.summary.cards', { count: plugin.cards.length }) }}
              </p>
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              <Button
                v-if="canEnable(plugin)"
                variant="outline"
                size="xs"
                :disabled="isBusy(plugin)"
                :data-testid="`plugin-enable-${plugin.id}`"
                @click="runAction(plugin, PluginChannels.MANAGEMENT_ENABLE)"
              >
                {{ t('pluginManagement.actions.enable') }}
              </Button>
              <Button
                v-if="plugin.state === 'enabled'"
                variant="outline"
                size="xs"
                :disabled="isBusy(plugin)"
                :data-testid="`plugin-disable-${plugin.id}`"
                @click="runAction(plugin, PluginChannels.MANAGEMENT_DISABLE, 'disable')"
              >
                {{ t('pluginManagement.actions.disable') }}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                :disabled="isBusy(plugin) || plugin.state === 'enabling'"
                :data-testid="`plugin-uninstall-${plugin.id}`"
                @click="runAction(plugin, PluginChannels.MANAGEMENT_UNINSTALL, 'uninstall')"
              >
                {{ t('pluginManagement.actions.uninstall') }}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                :data-testid="`plugin-grants-toggle-${plugin.id}`"
                @click="toggleExpanded(plugin)"
              >
                {{
                  t(
                    expanded === plugin.id
                      ? 'pluginManagement.actions.hideGrants'
                      : 'pluginManagement.actions.grants',
                  )
                }}
              </Button>
            </div>
          </div>

          <div
            v-if="expanded === plugin.id"
            class="border-t border-[hsl(var(--border-subtle))] px-4 py-4"
            :data-testid="`plugin-grants-${plugin.id}`"
          >
            <p class="text-sm font-medium">{{ t('pluginManagement.grants.title') }}</p>
            <p class="mt-0.5 text-xs text-muted-foreground">
              {{ t('pluginManagement.grants.description') }}
            </p>
            <div class="mt-3 grid gap-4 sm:grid-cols-2">
              <fieldset class="min-w-0">
                <legend class="text-xs font-medium text-muted-foreground">
                  {{ t('pluginManagement.grants.imports') }}
                </legend>
                <p v-if="plugin.imports.length === 0" class="mt-2 text-xs text-muted-foreground">
                  {{ t('pluginManagement.grants.none') }}
                </p>
                <label
                  v-for="capability in plugin.imports"
                  :key="`imports:${capability}`"
                  class="mt-2 flex items-start gap-2 text-sm"
                >
                  <Checkbox
                    class="mt-0.5"
                    :model-value="isGranted(plugin, 'imports', capability)"
                    :disabled="isGrantSaving(plugin) || isBusy(plugin)"
                    @update:model-value="onGrantChecked(plugin, 'imports', capability, $event)"
                  />
                  <span class="break-all">{{ capability }}</span>
                </label>
              </fieldset>

              <fieldset class="min-w-0">
                <legend class="text-xs font-medium text-muted-foreground">
                  {{ t('pluginManagement.grants.exports') }}
                </legend>
                <p v-if="plugin.exports.length === 0" class="mt-2 text-xs text-muted-foreground">
                  {{ t('pluginManagement.grants.none') }}
                </p>
                <label
                  v-for="capability in plugin.exports"
                  :key="`exports:${capability}`"
                  class="mt-2 flex items-start gap-2 text-sm"
                >
                  <Checkbox
                    class="mt-0.5"
                    :model-value="isGranted(plugin, 'exports', capability)"
                    :disabled="isGrantSaving(plugin) || isBusy(plugin)"
                    @update:model-value="onGrantChecked(plugin, 'exports', capability, $event)"
                  />
                  <span class="break-all">{{ capability }}</span>
                </label>
              </fieldset>
            </div>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ArrowLeft } from '@lucide/vue';
import { toast } from 'vue-sonner';
import { Badge, Button, Checkbox, useConfirm } from '@memoflow/ui-vue-shadcn';
import type {
  PluginGrantSet,
  PluginManagementCommandResponse,
  PluginManagementErrorCode,
  PluginManagementListResponse,
  PluginManagementSummary,
} from '@memoflow/plugin-contracts';
import {
  PluginManagementCommandResponseSchema,
  PluginManagementListResponseSchema,
} from '@memoflow/plugin-contracts';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { requireElectronBridge } from '../platform/electron-bridge';

/**
 * Host-native plugin manager: one row per installed plugin with lifecycle
 * actions and an inline grant editor. The page never renders plugin-authored
 * markup; the only plugin data shown is its manifest declaration and the
 * host-owned effective grant set.
 */
const { t } = useI18n();
const router = useRouter();
const bridge = requireElectronBridge('PluginManagementView');

const plugins = ref<PluginManagementSummary[]>([]);
const loading = ref(true);
const loadError = ref(false);
const expanded = ref<string | null>(null);
const pending = reactive(new Set<string>());
const enabling = reactive(new Set<string>());
const saving = reactive(new Set<string>());
const drafts = reactive<Record<string, PluginGrantSet>>({});
let sequence = 0;

const cloneGrants = (grants: PluginGrantSet): PluginGrantSet => ({
  imports: [...grants.imports],
  exports: [...grants.exports],
});

function errorText(code: PluginManagementErrorCode): string {
  return t(`pluginManagement.errors.${code}`);
}

/** Standalone scene: leave through history, or home when this was the first entry. */
function goBack(): void {
  if (window.history.length > 1) router.back();
  else void router.push('/');
}

function syncDraft(plugin: PluginManagementSummary): void {
  drafts[plugin.id] = cloneGrants(plugin.grants);
}

async function load(): Promise<void> {
  const current = ++sequence;
  if (plugins.value.length === 0) loading.value = true;
  try {
    const raw = (await bridge.invoke(PluginChannels.MANAGEMENT_LIST, {})) as
      | PluginManagementListResponse
      | undefined;
    if (current !== sequence) return;
    const parsed = PluginManagementListResponseSchema.safeParse(raw);
    if (!parsed.success) {
      loadError.value = true;
      toast.error(t('pluginManagement.errors.INVALID_RESPONSE'));
      return;
    }
    if (!parsed.data.ok) {
      loadError.value = true;
      toast.error(t(`pluginManagement.errors.${parsed.data.error.code}`));
      return;
    }
    plugins.value = parsed.data.plugins;
    loadError.value = false;
    for (const plugin of parsed.data.plugins) syncDraft(plugin);
    if (expanded.value && !plugins.value.some((plugin) => plugin.id === expanded.value)) {
      expanded.value = null;
    }
  } catch {
    if (current !== sequence) return;
    loadError.value = true;
    toast.error(t('pluginManagement.errors.LOAD_FAILED'));
  } finally {
    if (current === sequence) loading.value = false;
  }
}

function canEnable(plugin: PluginManagementSummary): boolean {
  return plugin.state === 'installed' || plugin.state === 'disabled';
}

/** The persisted state is `enabling` only on another renderer's view; this one shows it immediately. */
function displayState(plugin: PluginManagementSummary): PluginManagementSummary['state'] {
  return enabling.has(plugin.id) ? 'enabling' : plugin.state;
}

function isBusy(plugin: PluginManagementSummary): boolean {
  return pending.has(plugin.id) || plugin.state === 'enabling';
}

function isGrantSaving(plugin: PluginManagementSummary): boolean {
  return saving.has(plugin.id);
}

function toggleExpanded(plugin: PluginManagementSummary): void {
  if (expanded.value === plugin.id) {
    expanded.value = null;
    return;
  }
  expanded.value = plugin.id;
  syncDraft(plugin);
}

async function runAction(
  plugin: PluginManagementSummary,
  channel: string,
  confirm?: 'disable' | 'uninstall',
): Promise<void> {
  if (isBusy(plugin) || pending.has(plugin.id)) return;
  if (confirm) {
    const confirmed = await useConfirm({
      title: t(`pluginManagement.confirm.${confirm}Title`),
      description: t(`pluginManagement.confirm.${confirm}Description`),
      confirmText: t('pluginManagement.confirm.confirm'),
      cancelText: t('pluginManagement.confirm.cancel'),
      variant: confirm === 'uninstall' ? 'destructive' : 'default',
    });
    if (!confirmed) return;
  }
  pending.add(plugin.id);
  if (channel === PluginChannels.MANAGEMENT_ENABLE) enabling.add(plugin.id);
  try {
    const raw = (await bridge.invoke(channel, { pluginId: plugin.id })) as
      | PluginManagementCommandResponse
      | undefined;
    const parsed = PluginManagementCommandResponseSchema.safeParse(raw);
    if (!parsed.success) {
      toast.error(t('pluginManagement.errors.INVALID_RESPONSE'));
      return;
    }
    if (!parsed.data.ok) {
      toast.error(errorText(parsed.data.error.code));
      return;
    }
    await load();
  } catch {
    toast.error(t('pluginManagement.errors.INTERNAL'));
  } finally {
    pending.delete(plugin.id);
    enabling.delete(plugin.id);
  }
}

function isGranted(
  plugin: PluginManagementSummary,
  group: keyof PluginGrantSet,
  capability: string,
): boolean {
  return (drafts[plugin.id]?.[group] ?? plugin.grants[group]).includes(capability);
}

async function onGrantChecked(
  plugin: PluginManagementSummary,
  group: keyof PluginGrantSet,
  capability: string,
  checked: boolean | 'indeterminate',
): Promise<void> {
  if (saving.has(plugin.id) || isBusy(plugin)) return;
  const previous = cloneGrants(drafts[plugin.id] ?? plugin.grants);
  const importSet = new Set(previous.imports);
  const exportSet = new Set(previous.exports);
  const target = group === 'imports' ? importSet : exportSet;
  if (checked === true) target.add(capability);
  else target.delete(capability);
  const next: PluginGrantSet = {
    imports: plugin.imports.filter((entry) => importSet.has(entry)),
    exports: plugin.exports.filter((entry) => exportSet.has(entry)),
  };
  drafts[plugin.id] = next;
  saving.add(plugin.id);
  try {
    const raw = (await bridge.invoke(PluginChannels.MANAGEMENT_GRANTS_WRITE, {
      pluginId: plugin.id,
      grants: next,
    })) as PluginManagementCommandResponse | undefined;
    const parsed = PluginManagementCommandResponseSchema.safeParse(raw);
    if (!parsed.success) {
      drafts[plugin.id] = previous;
      toast.error(t('pluginManagement.errors.INVALID_RESPONSE'));
      return;
    }
    if (!parsed.data.ok) {
      drafts[plugin.id] = previous;
      toast.error(errorText(parsed.data.error.code));
      return;
    }
    await load();
  } catch {
    drafts[plugin.id] = previous;
    toast.error(t('pluginManagement.errors.INTERNAL'));
  } finally {
    saving.delete(plugin.id);
  }
}

onMounted(() => {
  void load();
});
</script>
