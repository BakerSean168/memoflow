<template>
  <section class="flex flex-col gap-6" data-testid="plugin-settings-section">
    <div class="flex flex-col gap-2">
      <h2 class="text-lg font-semibold">{{ t('setting.plugins.title') }}</h2>
      <p class="text-sm text-muted-foreground">{{ t('setting.plugins.description') }}</p>
    </div>
    <div class="flex flex-col gap-4">
      <h3 class="text-sm font-medium">{{ t('pluginManagement.installed') }}</h3>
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
        class="text-sm text-muted-foreground"
        data-testid="plugin-management-empty"
      >
        {{ t('pluginManagement.empty.description') }}
      </div>

      <ul v-else class="flex flex-col gap-3" data-testid="plugin-management-list">
        <li
          v-for="plugin in plugins"
          :key="plugin.id"
          class="rounded-lg border border-border bg-[hsl(var(--surface-raised)/0.35)]"
          :data-testid="`plugin-row-${plugin.id}`"
        >
          <div class="flex flex-wrap items-center gap-3 px-4 py-3">
            <span
              class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-sm"
              aria-hidden="true"
              >{{ (plugin.name || plugin.id).slice(0, 1).toUpperCase() }}</span
            >
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate font-medium" :data-testid="`plugin-id-${plugin.id}`">
                  {{ plugin.name || plugin.id }}
                </span>
                <Badge variant="outline" :data-state="displayState(plugin)">
                  {{ t(`pluginManagement.state.${displayState(plugin)}`) }}
                </Badge>
                <span class="text-xs text-muted-foreground">{{ plugin.version }}</span>
              </div>
              <p class="text-xs text-muted-foreground">
                {{
                  plugin.id === 'bodysense.body'
                    ? t('pluginManagement.bodySenseDescription')
                    : t('pluginManagement.summary.imports', { count: plugin.imports.length })
                }}
                · {{ t('pluginManagement.summary.exports', { count: plugin.exports.length }) }} ·
                {{ t('pluginManagement.summary.pages', { count: plugin.pages.length }) }} ·
                {{ t('pluginManagement.summary.cards', { count: plugin.cards.length }) }}
              </p>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <Switch
                :model-value="plugin.desiredEnabled ?? plugin.state === 'enabled'"
                :disabled="isBusy(plugin) || (!canEnable(plugin) && plugin.state !== 'enabled')"
                :aria-label="t('pluginManagement.actions.enable')"
                :data-testid="`plugin-toggle-${plugin.id}`"
                @update:model-value="
                  runAction(
                    plugin,
                    (plugin.desiredEnabled ?? plugin.state === 'enabled')
                      ? PluginChannels.MANAGEMENT_DISABLE
                      : PluginChannels.MANAGEMENT_ENABLE,
                  )
                "
              />
              <Button
                variant="ghost"
                size="xs"
                :disabled="isBusy(plugin) || plugin.state === 'enabling'"
                :aria-busy="updating.has(plugin.id)"
                :data-testid="`plugin-update-${plugin.id}`"
                @click="runUpdate(plugin)"
              >
                {{
                  t(
                    updating.has(plugin.id)
                      ? 'pluginManagement.actions.updating'
                      : 'pluginManagement.actions.update',
                  )
                }}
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
            v-if="plugin.startFailed && !rowErrors[plugin.id]"
            class="flex items-center gap-2 px-4 pb-3"
            role="alert"
          >
            <p class="text-sm text-destructive">{{ t('pluginManagement.errors.START_FAILED') }}</p>
            <Button
              size="xs"
              variant="outline"
              :disabled="isBusy(plugin)"
              @click="runAction(plugin, PluginChannels.MANAGEMENT_ENABLE)"
              >{{ t('pluginManagement.retry') }}</Button
            >
          </div>
          <div v-if="rowErrors[plugin.id]" class="flex items-center gap-2 px-4 pb-3" role="alert">
            <p class="text-sm text-destructive">{{ rowErrors[plugin.id] }}</p>
            <Button size="xs" variant="outline" @click="retries[plugin.id]?.()">{{
              t('pluginManagement.retry')
            }}</Button>
          </div>
          <div
            v-if="expanded === plugin.id"
            class="flex flex-col gap-3 border-t border-[hsl(var(--border-subtle))] p-4"
            :data-testid="`plugin-grants-${plugin.id}`"
          >
            <p class="text-sm font-medium">{{ t('pluginManagement.grants.title') }}</p>
            <p class="text-xs text-muted-foreground">
              {{ t('pluginManagement.grants.description') }}
            </p>
            <div class="grid gap-4 sm:grid-cols-2">
              <fieldset class="flex min-w-0 flex-col gap-2">
                <legend class="text-xs font-medium text-muted-foreground">
                  {{ t('pluginManagement.grants.imports') }}
                </legend>
                <p v-if="plugin.imports.length === 0" class="text-xs text-muted-foreground">
                  {{ t('pluginManagement.grants.none') }}
                </p>
                <label
                  v-for="capability in plugin.imports"
                  :key="`imports:${capability}`"
                  class="flex items-start gap-2 text-sm"
                >
                  <Checkbox
                    class=""
                    :model-value="isGranted(plugin, 'imports', capability)"
                    :disabled="isGrantSaving(plugin) || isBusy(plugin)"
                    :aria-label="capability"
                    @update:model-value="onGrantChecked(plugin, 'imports', capability, $event)"
                  />
                  <span class="break-all">{{ capability }}</span>
                </label>
              </fieldset>

              <fieldset class="flex min-w-0 flex-col gap-2">
                <legend class="text-xs font-medium text-muted-foreground">
                  {{ t('pluginManagement.grants.exports') }}
                </legend>
                <p v-if="plugin.exports.length === 0" class="text-xs text-muted-foreground">
                  {{ t('pluginManagement.grants.none') }}
                </p>
                <label
                  v-for="capability in plugin.exports"
                  :key="`exports:${capability}`"
                  class="flex items-start gap-2 text-sm"
                >
                  <Checkbox
                    class=""
                    :model-value="isGranted(plugin, 'exports', capability)"
                    :disabled="isGrantSaving(plugin) || isBusy(plugin)"
                    :aria-label="capability"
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
    <section class="flex flex-col gap-4" data-testid="official-plugins">
      <h3 class="text-sm font-medium">{{ t('pluginManagement.official') }}</h3>
      <div
        v-for="plugin in officialPlugins"
        :key="plugin.id"
        class="flex flex-col gap-3 rounded-lg border border-border p-4"
      >
        <div class="flex items-center gap-3">
          <span
            class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-sm"
            aria-hidden="true"
            >B</span
          >
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <div class="flex items-center gap-2">
              <span class="font-medium">{{ plugin.name }} · {{ t('pluginManagement.body') }}</span
              ><span class="text-xs text-muted-foreground">{{ plugin.version }}</span>
            </div>
            <p class="text-sm text-muted-foreground">{{ t(plugin.descriptionKey) }}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            :disabled="
              plugins.some((item) => item.id === plugin.id) || installing.has(plugin.source)
            "
            :aria-busy="installing.has(plugin.source)"
            :data-testid="`plugin-install-${plugin.id}`"
            @click="install(plugin.source)"
            >{{
              t(
                plugins.some((item) => item.id === plugin.id)
                  ? 'pluginManagement.installed'
                  : installing.has(plugin.source)
                    ? 'pluginManagement.installing'
                    : installErrors[plugin.source]
                      ? 'pluginManagement.retry'
                      : 'pluginManagement.install',
              )
            }}</Button
          >
        </div>
        <p v-if="installErrors[plugin.source]" class="text-sm text-destructive" role="alert">
          {{ t('pluginManagement.installFailed') }}: {{ installErrors[plugin.source] }}
        </p>
      </div>
    </section>
    <section class="flex flex-col gap-4" data-testid="repository-install">
      <div class="flex flex-col gap-1">
        <h3 class="text-sm font-medium">{{ t('pluginManagement.fromRepository') }}</h3>
        <p class="text-sm text-muted-foreground">{{ t('pluginManagement.repositoryHint') }}</p>
      </div>
      <form class="flex items-center gap-2" @submit.prevent="install(repository)">
        <Input
          v-model="repository"
          :aria-label="t('pluginManagement.fromRepository')"
          placeholder="owner/repo@1.0.0"
          data-testid="plugin-repository"
        /><Button
          type="submit"
          size="sm"
          :disabled="!repository.trim() || installing.has(repository.trim())"
          :aria-busy="installing.has(repository.trim())"
          >{{
            t(
              installing.has(repository.trim())
                ? 'pluginManagement.installing'
                : installErrors[repository.trim()]
                  ? 'pluginManagement.retry'
                  : 'pluginManagement.install',
            )
          }}</Button
        >
      </form>
      <p v-if="installErrors[repository.trim()]" class="text-sm text-destructive" role="alert">
        {{ t('pluginManagement.installFailed') }}: {{ installErrors[repository.trim()] }}
      </p>
    </section>
  </section>
</template>

<script setup lang="ts">
import { inject, onMounted, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { Badge, Button, Checkbox, Input, Switch, useConfirm } from '@memoflow/ui-vue-shadcn';
import type {
  PluginGrantSet,
  PluginManagementCommandResponse,
  PluginManagementErrorCode,
  PluginManagementListResponse,
  PluginManagementSummary,
} from '@memoflow/plugin-contracts';
import {
  PluginManagementCommandResponseSchema,
  PluginManagementInstallResponseSchema,
  PluginManagementListResponseSchema,
} from '@memoflow/plugin-contracts';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { DESKTOP_BRIDGE_KEY } from '../../di/keys';

/**
 * Host-native plugin manager: one row per installed plugin with lifecycle
 * actions and an inline grant editor. The page never renders plugin-authored
 * markup; the only plugin data shown is its manifest declaration and the
 * host-owned effective grant set.
 */
const { t } = useI18n();

const bridge = inject(DESKTOP_BRIDGE_KEY);
const rowErrors = reactive<Record<string, string>>({});
const retries = reactive<Record<string, () => Promise<void>>>({});

const officialPlugins = [
  {
    id: 'bodysense.body',
    name: 'BodySense',
    version: '0.2.0',
    source: 'BakerSean168/bodysense@bodysense-plugin-v0.2.0',
    descriptionKey: 'pluginManagement.bodySenseDescription',
  },
];
const repository = ref('');
const installing = reactive(new Set<string>());
const installErrors = reactive<Record<string, string>>({});
async function install(source: string): Promise<void> {
  source = source.trim();
  if (!source || installing.has(source)) return;
  installing.add(source);
  delete installErrors[source];
  try {
    const parsed = PluginManagementInstallResponseSchema.safeParse(
      await bridge!.invoke(PluginChannels.MANAGEMENT_INSTALL, { source }),
    );
    if (!parsed.success) installErrors[source] = t('pluginManagement.errors.INVALID_RESPONSE');
    else if (!parsed.data.ok) installErrors[source] = parsed.data.error.message;
    else await load();
  } catch {
    installErrors[source] = t('pluginManagement.errors.INTERNAL');
  } finally {
    installing.delete(source);
  }
}

const plugins = ref<PluginManagementSummary[]>([]);
const loading = ref(true);
const loadError = ref(false);
const expanded = ref<string | null>(null);
const pending = reactive(new Set<string>());
const updating = reactive(new Set<string>());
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

function syncDraft(plugin: PluginManagementSummary): void {
  drafts[plugin.id] = cloneGrants(plugin.grants);
}

async function load(): Promise<void> {
  const current = ++sequence;
  if (plugins.value.length === 0) loading.value = true;
  try {
    const raw = (await bridge!.invoke(PluginChannels.MANAGEMENT_LIST, {})) as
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
  delete rowErrors[plugin.id];
  retries[plugin.id] = () => runAction(plugin, channel);
  pending.add(plugin.id);
  if (channel === PluginChannels.MANAGEMENT_ENABLE) enabling.add(plugin.id);
  try {
    const raw = (await bridge!.invoke(channel, { pluginId: plugin.id })) as
      | PluginManagementCommandResponse
      | undefined;
    const parsed = PluginManagementCommandResponseSchema.safeParse(raw);
    if (!parsed.success) {
      rowErrors[plugin.id] = t('pluginManagement.errors.INVALID_RESPONSE');
      return;
    }
    if (!parsed.data.ok) {
      rowErrors[plugin.id] = errorText(parsed.data.error.code);
      return;
    }
    await load();
  } catch {
    rowErrors[plugin.id] = t('pluginManagement.errors.INTERNAL');
  } finally {
    pending.delete(plugin.id);
    enabling.delete(plugin.id);
  }
}

/** Update checks the installed repository for a newer release in place:
 * grants and data are preserved, the row stays busy, failures land in the
 * row error slot with retry, success refreshes the list version. */
async function runUpdate(plugin: PluginManagementSummary): Promise<void> {
  if (isBusy(plugin) || pending.has(plugin.id)) return;
  delete rowErrors[plugin.id];
  retries[plugin.id] = () => runUpdate(plugin);
  pending.add(plugin.id);
  updating.add(plugin.id);
  try {
    const parsed = PluginManagementInstallResponseSchema.safeParse(
      await bridge!.invoke(PluginChannels.MANAGEMENT_UPDATE, { pluginId: plugin.id }),
    );
    if (!parsed.success) rowErrors[plugin.id] = t('pluginManagement.errors.INVALID_RESPONSE');
    else if (!parsed.data.ok) rowErrors[plugin.id] = parsed.data.error.message;
    else await load();
  } catch {
    rowErrors[plugin.id] = t('pluginManagement.errors.INTERNAL');
  } finally {
    pending.delete(plugin.id);
    updating.delete(plugin.id);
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
  delete rowErrors[plugin.id];
  retries[plugin.id] = () => onGrantChecked(plugin, group, capability, checked);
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
    const raw = (await bridge!.invoke(PluginChannels.MANAGEMENT_GRANTS_WRITE, {
      pluginId: plugin.id,
      grants: next,
    })) as PluginManagementCommandResponse | undefined;
    const parsed = PluginManagementCommandResponseSchema.safeParse(raw);
    if (!parsed.success) {
      drafts[plugin.id] = previous;
      rowErrors[plugin.id] = t('pluginManagement.errors.INVALID_RESPONSE');
      return;
    }
    if (!parsed.data.ok) {
      drafts[plugin.id] = previous;
      rowErrors[plugin.id] = errorText(parsed.data.error.code);
      return;
    }
    await load();
  } catch {
    drafts[plugin.id] = previous;
    rowErrors[plugin.id] = t('pluginManagement.errors.INTERNAL');
  } finally {
    saving.delete(plugin.id);
  }
}

onMounted(() => {
  void load();
});
</script>
