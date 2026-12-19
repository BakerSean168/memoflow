<script setup lang="ts">
/**
 * UserSettingsView — Settings Hub composition root.
 *
 * The root owns navigation/layout only. Each section owns its own capability client,
 * loading/error/mutation state. `settings-tab-{value}` remains the stable E2E contract.
 *
 * Sections are not named here anymore: they come from the Settings Section registry
 * (`SettingUiHost.settingsSections`, Issue #1677 PR-6) assembled by the renderer
 * composition root. Ordering, labels and desktop availability live on the
 * descriptors, so adding a section never edits this view.
 *
 * The shell dialog always owns the surface: the initial section comes from the
 * `initialTab` prop (mapped from the settings deep link by the shell), the URL is
 * never read or written here, and the close action emits `close`.
 *
 * Issue #927: the shell is a two-column T3-style surface — section navigation with a
 * name filter on the left, breadcrumb + section restore + close on the right. Closing
 * (this X, the dialog's Esc, or its backdrop) emits `close`, which the shell routes
 * into `returnFromSettingsScene` so the pre-settings tab/surface/layout is restored.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { PanelLeft, RotateCcw, X } from '@lucide/vue';
import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  useConfirm,
} from '@memoflow/ui-vue-shadcn';
import type { SettingsSectionDescriptor, SettingsSectionId } from '@memoflow/ui-host-contracts';
import SettingsNavigation from '../components/SettingsNavigation.vue';
import {
  createSettingsSectionResetRegistry,
  provideSettingsSectionReset,
} from '../composables/useSettingsSectionReset';
import { settingUiHost } from '../setting-ui-host';

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    /** Section shown when the shell dialog opens the view. */
    initialTab?: string;
  }>(),
  {
    initialTab: undefined,
  },
);
const emit = defineEmits<{ close: [] }>();

const shellStore = settingUiHost.useAppShellStore();
const desktopStartupService = inject(settingUiHost.DESKTOP_STARTUP_SERVICE_KEY, null);
const desktopUpdateService = inject(settingUiHost.DESKTOP_UPDATE_SERVICE_KEY, null);
const aiLocalAgent = inject(settingUiHost.AI_LOCAL_AGENT_KEY, null);
const externalAgents = inject(settingUiHost.EXTERNAL_AGENT_SERVICE_KEY, null);

const availability = computed(() => ({
  desktopStartup: desktopStartupService !== null,
  desktopUpdate: desktopUpdateService !== null,
  aiLocalAgent: aiLocalAgent !== null,
  externalAgents: externalAgents !== null,
}));
// Registry-driven: entries, order and desktop availability are all owned by the
// descriptors assembled in the composition root.
const sections = computed(() => settingUiHost.settingsSections.list(availability.value));

const SETTINGS_NARROW_VIEWPORT = 1024;
const contentWidth = ref(
  typeof window !== 'undefined' ? window.innerWidth : SETTINGS_NARROW_VIEWPORT,
);
const isNarrow = computed(() => contentWidth.value < SETTINGS_NARROW_VIEWPORT);
const settingsContentRef = ref<HTMLElement | null>(null);
const settingsScrollRef = ref<HTMLElement | null>(null);
let settingsResizeObserver: ResizeObserver | null = null;

const accountPage = ref<'overview' | 'devices' | 'applications' | 'tokens'>('overview');
const aiPage = ref<'overview' | 'mcp-clients' | 'permissions' | 'activity'>('overview');
const aiActivityTab = ref<'mcp' | 'permissions'>('mcp');

const groups = computed(() =>
  sections.value.map((section) => ({
    value: section.id,
    label: t(section.labelKey),
    ...(section.group ? { group: section.group } : {}),
    ...(section.groupLabelKey ? { groupLabel: t(section.groupLabelKey) } : {}),
    ...(section.icon ? { icon: section.icon } : {}),
  })),
);

function normalizeGroup(value: unknown): SettingsSectionId {
  // Keep old Settings -> AI permissions deep links landing on the AI section when local agent is unavailable.
  if (
    value === 'ai-permissions' &&
    sections.value.some((section) => section.id === 'ai') &&
    !sections.value.some((section) => section.id === 'ai-permissions')
  ) {
    return 'ai';
  }
  const candidate = value as SettingsSectionId;
  return sections.value.some((section) => section.id === candidate) ? candidate : 'appearance';
}

const activeTab = ref<SettingsSectionId>(normalizeGroup(props.initialTab));
const activeSection = computed<SettingsSectionDescriptor | undefined>(
  () => sections.value.find((section) => section.id === activeTab.value) ?? sections.value[0],
);
const activeComponent = computed(() => {
  const section = activeSection.value;
  if (!section) return null;
  // A section may escalate to a richer desktop view (editable Knowledge vs. the
  // read-only web fallback); the choice stays with the owning descriptor, so the
  // hub never names a section.
  const capability = section.desktopCapability;
  if (section.desktopComponent && capability && availability.value[capability]) {
    return section.desktopComponent;
  }
  return section.component;
});
const activeSectionProps = computed<Record<string, unknown>>(() => {
  switch (activeTab.value) {
    case 'ai':
      return {
        page: aiPage.value,
        'onUpdate:page': (value: typeof aiPage.value) => {
          aiPage.value = value;
        },
        activityTab: aiActivityTab.value,
        'onUpdate:activityTab': (value: typeof aiActivityTab.value) => {
          aiActivityTab.value = value;
        },
        mode: 'providers',
      };
    case 'ai-mcp':
      return {
        onOpenActivity: () => openAiActivity('mcp'),
      };
    case 'ai-permissions':
      return {
        onOpenActivity: () => openAiActivity('permissions'),
      };
    case 'ai-activity':
      return {
        tab: aiActivityTab.value,
        'onUpdate:tab': (value: typeof aiActivityTab.value) => {
          aiActivityTab.value = value;
        },
      };
    case 'account':
      return {
        page: accountPage.value,
        'onUpdate:page': onAccountSubpage,
      };
    case 'account-devices':
      return {
        page: 'devices',
        'onUpdate:page': onAccountSubpage,
      };
    case 'account-applications':
      return {
        page: 'applications',
        standalone: true,
      };
    case 'account-tokens':
      return {
        page: 'tokens',
        standalone: true,
      };
    default:
      return {};
  }
});

const accountPageLabel = computed(() =>
  accountPage.value === 'devices'
    ? t('account.security.sessions')
    : accountPage.value === 'applications'
      ? t('account.externalAgents.oauthTitle')
      : t('account.externalAgents.patTitle'),
);
const aiPageLabel = computed(() =>
  aiPage.value === 'mcp-clients'
    ? t('setting.ai.localMcp.title')
    : aiPage.value === 'permissions'
      ? t('setting.permissions.title')
      : t('setting.ai.activity.title'),
);
const activeLabel = computed(
  () => groups.value.find((group) => group.value === activeTab.value)?.label ?? t('setting.title'),
);
const activeSubpageLabel = computed(() => {
  if (activeTab.value === 'account' && accountPage.value !== 'overview') {
    return accountPageLabel.value;
  }
  if (activeTab.value === 'ai' && aiPage.value !== 'overview') {
    return aiPageLabel.value;
  }
  return '';
});

watch(
  [activeTab, accountPage, aiPage],
  () => {
    if (settingsScrollRef.value) settingsScrollRef.value.scrollTop = 0;
  },
  { flush: 'post' },
);

function selectGroup(group: SettingsSectionId | string): void {
  activeTab.value = normalizeGroup(group);
  accountPage.value = 'overview';
  aiPage.value = 'overview';
  aiActivityTab.value = 'mcp';
  if (isNarrow.value) shellStore.setSettingsNavigationOpen(false);
}

function openAiActivity(tab: 'mcp' | 'permissions'): void {
  aiActivityTab.value = tab;
  if (sections.value.some((section) => section.id === 'ai-activity')) {
    activeTab.value = 'ai-activity';
  }
}

function onAccountSubpage(next: 'overview' | 'devices' | 'applications' | 'tokens'): void {
  const mapped: Record<'overview' | 'devices' | 'applications' | 'tokens', SettingsSectionId> = {
    overview: 'account',
    devices: 'account-devices',
    applications: 'account-applications',
    tokens: 'account-tokens',
  };
  const target = mapped[next];
  if (sections.value.some((section) => section.id === target)) {
    activeTab.value = target;
  } else {
    accountPage.value = next;
  }
}

function openNavigation(): void {
  shellStore.setSettingsNavigationOpen(true);
}

function closeSettings(): void {
  emit('close');
}

// Section-level restore defaults: sections register the action they already own, so
// the shell never re-implements a section's mutation. Sections without one hide it.
const sectionResetRegistry = createSettingsSectionResetRegistry();
provideSettingsSectionReset(sectionResetRegistry);
const canResetActiveSection = computed(() => sectionResetRegistry.has(activeTab.value));
const resetting = ref(false);

async function restoreActiveSectionDefaults(): Promise<void> {
  const action = sectionResetRegistry.action(activeTab.value);
  if (!action) return;
  const confirmed = await useConfirm({
    title: t('setting.restoreDefaults.title', { section: activeLabel.value }),
    description: t('setting.restoreDefaults.description'),
    confirmText: t('setting.restoreDefaults.confirm'),
    cancelText: t('setting.restoreDefaults.cancel'),
  });
  if (!confirmed) return;
  resetting.value = true;
  try {
    await action();
  } catch {
    // The owning section reports its own failure next to its content.
  } finally {
    resetting.value = false;
  }
}

watch(isNarrow, (narrow) => shellStore.setSettingsNavigationOpen(!narrow), {
  immediate: true,
});

onMounted(() => {
  if (typeof ResizeObserver !== 'undefined' && settingsContentRef.value) {
    settingsResizeObserver = new ResizeObserver(([entry]) => {
      if (entry) contentWidth.value = entry.contentRect.width;
    });
    settingsResizeObserver.observe(settingsContentRef.value);
  }
});

onBeforeUnmount(() => {
  settingsResizeObserver?.disconnect();
  settingsResizeObserver = null;
});
</script>

<template>
  <div
    ref="settingsContentRef"
    class="flex h-full min-h-0 min-w-0 overflow-hidden bg-background"
    data-testid="user-settings-view"
  >
    <aside
      v-if="!isNarrow && shellStore.settingsNavigationOpen"
      class="h-full w-60 shrink-0 border-r border-sidebar-border"
      data-testid="settings-group-sidebar"
    >
      <SettingsNavigation :items="groups" :active="activeTab" @select="selectGroup" />
    </aside>

    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header
        class="flex h-12 shrink-0 items-center gap-3 border-b border-[hsl(var(--border-subtle))] pe-2 ps-5"
        data-testid="settings-shell-header"
      >
        <Button
          v-if="isNarrow"
          type="button"
          variant="ghost"
          size="icon"
          class="size-8 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
          :aria-label="t('setting.nav.open')"
          data-testid="settings-nav-trigger"
          @click="openNavigation"
        >
          <PanelLeft class="size-4" aria-hidden="true" />
        </Button>

        <nav class="min-w-0" :aria-label="t('setting.breadcrumb.label')">
          <ol class="m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm">
            <li class="flex shrink-0 items-center font-medium text-muted-foreground">
              {{ t('setting.title') }}
            </li>
            <li aria-hidden="true" class="flex shrink-0 items-center text-muted-foreground/60">
              /
            </li>
            <li
              :aria-current="activeSubpageLabel ? undefined : 'page'"
              class="flex min-w-0 items-center font-medium"
            >
              <span class="truncate" data-testid="settings-breadcrumb-current">
                {{ activeLabel }}
              </span>
            </li>
            <template v-if="activeSubpageLabel">
              <li aria-hidden="true" class="text-muted-foreground">/</li>
              <li
                aria-current="page"
                class="truncate text-sm font-medium"
                data-testid="settings-breadcrumb-subpage"
              >
                {{ activeSubpageLabel }}
              </li>
            </template>
          </ol>
        </nav>

        <div class="ms-auto flex shrink-0 items-center gap-1">
          <Button
            v-if="canResetActiveSection"
            type="button"
            variant="ghost"
            size="xs"
            class="gap-1.5"
            :disabled="resetting"
            data-testid="settings-restore-defaults"
            @click="restoreActiveSectionDefaults"
          >
            <RotateCcw class="size-3.5" aria-hidden="true" />
            <span class="max-sm:sr-only">{{ t('setting.restoreDefaults.label') }}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
            :aria-label="t('common.close')"
            data-testid="settings-close"
            @click="closeSettings"
          >
            <X class="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      <main
        ref="settingsScrollRef"
        class="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable"
        data-testid="settings-content-scroll"
      >
        <div
          class="mx-auto w-full px-5 py-8 sm:px-8 sm:py-10 has-[[data-t3-surface]]:h-full has-[[data-t3-surface]]:p-0"
          :class="activeSection?.wide ? 'max-w-[1064px]' : 'max-w-4xl'"
        >
          <Transition name="content-fade-slide">
            <div :key="activeTab" class="min-w-0 space-y-8 has-[[data-t3-surface]]:h-full">
              <component :is="activeComponent" v-bind="activeSectionProps" />
            </div>
          </Transition>
        </div>
      </main>
    </div>

    <Sheet
      v-if="isNarrow"
      :open="shellStore.settingsNavigationOpen"
      @update:open="shellStore.setSettingsNavigationOpen($event)"
    >
      <SheetContent
        :close-label="t('common.close')"
        side="left"
        class="w-[min(20rem,88vw)] border-r border-sidebar-border bg-sidebar p-0"
        data-testid="settings-navigation-drawer"
      >
        <SheetTitle class="sr-only">{{ t('setting.title') }}</SheetTitle>
        <SheetDescription class="sr-only">{{ t('setting.title') }}</SheetDescription>
        <SettingsNavigation :items="groups" :active="activeTab" @select="selectGroup" />
      </SheetContent>
    </Sheet>
  </div>
</template>
