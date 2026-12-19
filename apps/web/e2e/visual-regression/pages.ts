import { bootstrapVisualApp } from './app-environment';
// The harness mounts App-vue surfaces directly, so it must also run the
// renderer composition root that binds the @memoflow/schedule-ui host; the real
// app gets this from packages/app-vue/src/index.ts.
import { installScheduleUiHost } from '@memoflow/app-vue/di/schedule-ui-host';
import {
  installAccountUiHost,
  installAiUiHost,
  installNotificationUiHost,
  installRepositoryUiHost,
  installRoutineUiHost,
} from '@memoflow/app-vue/di';

installScheduleUiHost();
import { createApp, defineComponent, h } from 'vue';
import { createPinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import type {
  CreateRoutineRequest,
  CreateRoutineProfileRequest,
} from '@memoflow/routine-contracts';
import type { CreateTaskPlanReq } from '@memoflow/task-contracts';
import { RoutineConfigurationSnapshotSchema } from '@memoflow/routine-contracts';
import { AIWorkflowRunViewSchema } from '@memoflow/ai-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { DEFAULT_USER_PREFERENCE_PROFILE } from '@memoflow/setting-contracts';
import * as keys from '@memoflow/app-vue/di/keys';
import { productionLocaleMessages } from '@memoflow/app-vue/locales/production-messages';
import { installServerStateRuntime } from '@memoflow/app-vue/platform/server-state';
import { providePanelWidth } from '@memoflow/app-vue/layouts/shell/usePanelWidth';
import { useAuthenticationStore } from '@memoflow/account-ui';
import { useAppShellStore } from '@memoflow/app-vue/layouts/shell/useAppShellStore';
import RoutineConfigurationView from '@memoflow/routine-ui/views/RoutineConfigurationView';
import { NotificationListPage } from '@memoflow/notification-ui';
import { KnowledgeSourceConnections, LocalVaultWorkspaceView } from '@memoflow/repository-ui';
import { UserSettingsView } from '@memoflow/app-vue';
import { TaskManagementView } from '@memoflow/task-ui';
import GlobalConfirmDialog from '@memoflow/app-vue/shared/components/GlobalConfirmDialog.vue';
import AppShell from '@memoflow/app-vue/layouts/shell/AppShell.vue';
import ListPageShell from '@memoflow/app-vue/components/shared/ListPageShell.vue';
import { template, instance } from '@memoflow/task-ui/components/task-quick-test-fixtures';
import '../../src/styles/index.css';

const params = new URLSearchParams(location.search);
const { locale, profile } = bootstrapVisualApp(params);
const surface = params.get('surface') ?? 'routine';
const scopedAcceptance = params.get('acceptance') === '459';
const writes: { owner: string; name: string }[] = [];
let taskAttempts = 0;
let routineAttempts = 0;
const stamp = Date.parse('2026-09-30T09:00:00Z');
const routineSnapshot = RoutineConfigurationSnapshotSchema.parse({
  definitions: [
    {
      id: 'routine-1',
      name: 'Stand & Move / 起身活动',
      description: 'Move after focused work.',
      enabled: true,
      trigger: {
        type: 'WallClock',
        timingOwner: 'scheduler',
        localTime: '10:00',
        timeZone: 'UTC',
        recurrence: {
          startDate: '2026-09-30',
          frequency: 'daily',
          interval: 1,
          byWeekday: [],
          count: null,
          until: null,
        },
      },
      version: 1,
      createdAt: '2026-09-30T00:00:00.000Z',
      updatedAt: '2026-09-30T00:00:00.000Z',
    },
  ],
  profiles: [
    {
      id: 'profile-1',
      name: 'Work / 工作',
      description: null,
      enabled: true,
      active: true,
      version: 1,
      createdAt: '2026-09-30T00:00:00.000Z',
      updatedAt: '2026-09-30T00:00:00.000Z',
    },
  ],
  preferences: { globalEnabled: true, version: 0 },
  memberships: [{ routineId: 'routine-1', profileId: 'profile-1', enabled: true, version: 1 }],
  runtimeContext: { activeProfileIds: ['profile-1'] },
  capabilities: { localRuntime: false },
  overrides: [],
});
const note = {
  id: 'projection-1',
  connectionId: 'binding-1',
  knowledgeDocumentId: null,
  relativePath: 'notes/review.md',
  title: 'Review practice / 复盘实践',
  commitSha: 'b'.repeat(40),
  blobSha: 'c'.repeat(40),
  contentHash: 'd'.repeat(64),
  frontmatter: {},
  markdownContent:
    '# Review practice\n\nA read-only GitHub projection.\n\n## Weekly rhythm\n\n- Record measured outcomes\n- Review progress\n- Adjust the next plan',
  createdAt: stamp,
  updatedAt: stamp,
  deletedAt: null,
};
const binding = {
  id: 'binding-1',
  knowledgeSpaceId: 'space-1',
  identityId: 'visual',
  provider: 'GitHub',
  installationId: 'installation-1',
  repositoryId: 'repository-1',
  repositoryFullNameSnapshot: 'memoflow/knowledge',
  connectedAt: stamp,
  disconnectedAt: null,
  observation: {
    bindingId: 'binding-1',
    observedAt: stamp,
    accountId: '42',
    repositoryFullName: 'memoflow/knowledge',
    defaultBranch: 'main',
    private: true,
    archived: false,
    eligibility: { state: 'Ready' },
  },
  projectionCheckpoint: {
    bindingId: 'binding-1',
    targetCommitSha: 'b'.repeat(40),
    projectedCommitSha: 'b'.repeat(40),
    state: 'Ready',
    failure: null,
    lastAttemptAt: stamp,
    projectedAt: stamp,
  },
};
const localBinding = {
  id: 'local-1',
  knowledgeSpaceId: 'space-1',
  localProfileId: 'profile-1',
  rootPath: 'D:\\home\\baker\\projects\\thought-forest',
  displayName: 'Thought Forest',
  boundAt: stamp,
  detachedAt: null,
};
const localHealth = {
  bindingId: 'local-1',
  state: 'Available',
  observedAt: stamp,
  detail: null,
};
const localNotes = [
  {
    relativePath: 'Notes/Engineering/obsidian-integration.md',
    title: 'Obsidian integration',
    knowledgeDocumentId: null,
    excerpt: '',
    contentHash: 'e'.repeat(64),
    aliases: [],
    tags: [],
    outgoingLinks: [],
    size: 128,
    updatedAt: stamp,
  },
  {
    relativePath: 'Notes/Journal/weekly-reflection.md',
    title: 'Weekly reflection',
    knowledgeDocumentId: null,
    excerpt: '',
    contentHash: 'f'.repeat(64),
    aliases: [],
    tags: [],
    outgoingLinks: [],
    size: 128,
    updatedAt: stamp - 86400000,
  },
];
const localChanges = [
  { relativePath: 'Notes/Engineering/obsidian-integration.md', status: 'modified' },
  { relativePath: 'Notes/Journal/weekly-reflection.md', status: 'added' },
];
const repository = {
  getLocalVaultBinding: async () => ok({ binding: localBinding, health: localHealth }),
  scanLocalVault: async () =>
    ok({ binding: localBinding, health: localHealth, notes: localNotes, scannedAt: stamp }),
  getLocalVaultGitChanges: async () =>
    ok({ bindingId: 'local-1', state: 'ready', changes: localChanges, observedAt: stamp }),
  // The workspace reads the collection, not the legacy scan; both notes stay
  // discovery-only (no adopted identity), which is the normal unbound state.
  listKnowledgeNotes: async () =>
    ok({
      items: localNotes.map((note) => ({
        sourceKind: 'LocalVault',
        bindingId: localBinding.id,
        knowledgeSpaceId: localBinding.knowledgeSpaceId,
        relativePath: note.relativePath,
        contentHash: note.contentHash,
        documentId: note.knowledgeDocumentId,
        title: note.title,
        updatedAt: note.updatedAt,
      })),
      complete: true,
    }),
  listLocalVaultWrites: async () =>
    ok([
      {
        documentId: 'doc-1',
        title: 'Obsidian integration / Obsidian 连接方案',
        relativePath: 'Notes/Engineering/obsidian-integration.md',
        createdAt: stamp,
      },
      {
        documentId: 'doc-2',
        title: 'Weekly reflection / 每周复盘',
        relativePath: 'Notes/Journal/weekly-reflection.md',
        createdAt: stamp - 86400000,
      },
    ]),
  listKnowledgeRepositoryConnections: async () => ok({ connections: [binding] }),
  listKnowledgeNoteProjections: async () => ok({ notes: [note], total: 1, nextCursor: null }),
  listKnowledgeNoteTree: async () =>
    ok({
      parent: '',
      nodes: [
        {
          kind: 'note',
          name: 'review',
          title: note.title,
          relativePath: note.relativePath,
          projectionId: note.id,
          knowledgeDocumentId: null,
          contentHash: note.contentHash,
          updatedAt: stamp,
        },
      ],
      metadata: { total: 1, visibleTotal: 1, hiddenNoteCount: 0, hiddenDirectories: [] },
    }),
  getKnowledgeNoteProjection: async () => ok(note),
  resolveKnowledgeNoteReference: async () => ok(note),
  listReferenceableKnowledgeDocuments: async () => ok({ documents: [] }),
};
const task = {
  async createPlan(request: CreateTaskPlanReq) {
    if (!scopedAcceptance) throw new Error('Unexpected fixture write');
    writes.push({ owner: 'task', name: request.name });
    if (params.has('failCreate') && taskAttempts++ === 0)
      return fail({ code: 'INTERNAL_ERROR', message: 'Offline: retry the same draft' });
    const created = { ...template, name: request.name, schedule: request.schedule };
    return ok({ plan: created, occurrenceCount: 1, todayOccurrenceCreated: true });
  },
  listPlans: async () => ok({ plans: [template], total: 1 }),
  listOccurrencesByDateRange: async () => ok([instance()]),
  getPlan: async (id: string) =>
    id === String(template.id)
      ? ok(template)
      : fail({ code: 'NOT_FOUND', message: 'Fixture owner has not been created' }),
};
const notifications = [
  {
    id: 'notification-1',
    identityId: 'visual',
    title: 'Review your progress / 查看进度',
    content: 'Your weekly goal review is ready.',
    type: 'Info',
    category: 'Goal',
    isRead: false,
    needsAttention: true,
    isArchived: false,
    createdAt: stamp,
    updatedAt: stamp,
    actions: [],
    metadata: {},
    version: 1,
  },
];
const components = {
  routine: RoutineConfigurationView,
  notification: NotificationListPage,
  knowledge: KnowledgeSourceConnections,
  'knowledge-local': LocalVaultWorkspaceView,
  settings: UserSettingsView,
};
const SharedListFixture = defineComponent({
  setup() {
    return () =>
      h(
        ListPageShell,
        { title: 'Shared list shell', description: 'Scrollbar gutter fixture' },
        {
          default: () =>
            h(
              'div',
              { 'data-testid': 'shared-list-content' },
              Array.from({ length: 24 }, (_, index) =>
                h('p', { class: 'py-4', key: index }, `List item ${index + 1}`),
              ),
            ),
        },
      );
  },
});
const shell = surface.startsWith('shell') || surface === 'ai';
const router = createRouter({
  history: createMemoryHistory(),
  routes: shell
    ? [
        {
          path: '/',
          component: AppShell,
          children: [
            { path: 'tasks', name: 'task-list', component: TaskManagementView },
            { path: 'routines', name: 'routine-list', component: RoutineConfigurationView },
            {
              path: 'settings',
              name: 'settings',
              components: { settings: UserSettingsView },
              meta: { shellScene: 'settings' },
            },
          ],
        },
      ]
    : [
        {
          path: '/:pathMatch(.*)*',
          name: surface.startsWith('knowledge') ? 'repository' : undefined,
          // The settings shell maps its deep link to `initialTab`; the fixture mounts
          // the view directly, so it must hand over the same prop.
          props:
            surface === 'settings'
              ? () => ({ initialTab: params.get('tab') ?? undefined })
              : undefined,
          component:
            surface === 'shared-list'
              ? SharedListFixture
              : (components[surface as keyof typeof components] ?? RoutineConfigurationView),
        },
      ],
});
const pinia = createPinia();
if (params.has('accountName')) {
  useAuthenticationStore(pinia).account = {
    id: 'visual-account',
    email: 'visual@example.test',
    name: params.get('accountName')!,
    emailVerified: true,
  };
}
const app = createApp(
  defineComponent({
    setup() {
      const { width } = providePanelWidth();
      width.value = Number(params.get('panelWidth'));
      return () =>
        h('main', { class: '@container/panel h-screen w-full bg-background text-foreground' }, [
          h(RouterView),
          h(GlobalConfirmDialog),
        ]);
    },
  }),
);
app
  .use(pinia)
  .use(router)
  .use(
    createI18n({
      legacy: false,
      locale,
      fallbackLocale: 'en-US',
      messages: productionLocaleMessages,
    }),
  );
installServerStateRuntime(app, 'web', { identityScope: 'visual-matrix' });
installAccountUiHost(app);
installAiUiHost(app);
installRoutineUiHost(app);
installNotificationUiHost(app);
installRepositoryUiHost(app);
// Fixture doubles expose supported reads and explicitly gated #459 writes; unexpected writes fail closed.
app.provide(keys.ROUTINE_SERVICE_KEY, {
  getConfigurationSnapshot: async () => ok(routineSnapshot),
  getUpcomingOccurrences: async () => ok({ occurrences: [] }),
  async createRoutine(request: CreateRoutineRequest) {
    if (!scopedAcceptance) throw new Error('Unexpected fixture write');
    writes.push({ owner: 'routine', name: request.name });
    if (params.has('failCreate') && routineAttempts++ === 0)
      return fail({ code: 'INTERNAL_ERROR', message: 'Offline: retry the same draft' });
    return ok({ id: 'routine-created', version: 1 });
  },
  async createProfile(request: CreateRoutineProfileRequest) {
    if (!scopedAcceptance) throw new Error('Unexpected fixture write');
    writes.push({ owner: 'profile', name: request.name });
    return ok({ id: 'profile-created', version: 1 });
  },
} as never);
app.provide(keys.REPOSITORY_SERVICE_KEY, repository as never);
app.provide(keys.TASK_SERVICE_KEY, task as never);
// The shell capsules read the Schedule owner surface through its DI key; the
// visual fixture has no schedule rows, so reads resolve to an empty window and
// any write fails closed like the other fixtures.
app.provide(keys.SCHEDULE_SERVICE_KEY, {
  getSchedulesByAccount: async () => ok([]),
  createSchedule: async () => {
    throw new Error('Unexpected fixture write');
  },
  updateSchedule: async () => {
    throw new Error('Unexpected fixture write');
  },
  deleteSchedule: async () => {
    throw new Error('Unexpected fixture write');
  },
} as never);
app.provide(keys.GOAL_SERVICE_KEY, {
  listGoals: async () => ok({ goals: [], pagination: { hasMore: false } }),
} as never);
app.provide(keys.LABEL_SERVICE_KEY, { listLabels: async () => ok([]) } as never);
app.provide(keys.GOAL_KNOWLEDGE_SERVICE_KEY, {} as never);
let notificationPreferences = {
  globalChannels: { Desktop: true },
  workflowOverrides: { 'task.general': { Desktop: false } },
};
app.provide(keys.NOTIFICATION_SERVICE_KEY, {
  findNotifications: async () =>
    ok({
      notifications,
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
      nextAttentionAt: null,
      cleanupEligibleCount: 0,
    }),
  getUnreadCount: async () => ok({ count: 1 }),
  getAttentionCount: async () => ok({ count: 1, nextAttentionAt: null }),
  getPreferences: async () => ok(notificationPreferences),
  updatePreferences: async (patch: Partial<typeof notificationPreferences>) => {
    notificationPreferences = {
      globalChannels: { ...notificationPreferences.globalChannels, ...patch.globalChannels },
      workflowOverrides: {
        ...notificationPreferences.workflowOverrides,
        ...patch.workflowOverrides,
      },
    };
    return ok(notificationPreferences);
  },
} as never);
const preferenceRevisions = { presentation: 1, regional: 1 };
app.provide(keys.SETTING_SERVICE_KEY, {
  getPreferenceProfile: async () => ok(profile),
  getPreferenceNamespace: async (namespace: 'presentation' | 'regional') =>
    ok({
      namespace,
      preferences: { ...profile[namespace] },
      revision: preferenceRevisions[namespace],
    }),
  patchPreferenceNamespace: async (
    namespace: 'presentation' | 'regional',
    patch: Record<string, unknown>,
  ) => {
    Object.assign(profile[namespace], patch);
    return ok({
      namespace,
      revision: ++preferenceRevisions[namespace],
      changedKeys: Object.keys(patch),
    });
  },
  resetUserPreferences: async () => {
    Object.assign(profile.presentation, DEFAULT_USER_PREFERENCE_PROFILE.presentation);
    Object.assign(profile.regional, DEFAULT_USER_PREFERENCE_PROFILE.regional);
    return ok({
      presentation: { revision: ++preferenceRevisions.presentation, changedKeys: [] },
      regional: { revision: ++preferenceRevisions.regional, changedKeys: [] },
    });
  },
} as never);
// AppShell also mounts the edit-profile dialog (#857), whose setup strict-injects
// the account service production provides at app level. The fixture has no
// account: profile reads fail closed and any write is unexpected.
app.provide(keys.ACCOUNT_SERVICE_KEY, {
  getMyProfile: async () => fail({ code: 'NOT_FOUND', message: 'Fixture has no account profile' }),
  updateMyProfile: async () => {
    throw new Error('Unexpected fixture write');
  },
  closeAccount: async () => {
    throw new Error('Unexpected fixture write');
  },
} as never);
const nativeRun = AIWorkflowRunViewSchema.parse({
  runId: 'visual-run',
  conversationId: 'visual-conversation',
  kind: 'task.create',
  status: 'suspended',
  createdAt: stamp,
  updatedAt: stamp,
  suspension: {
    type: 'task_draft_review',
    revision: 1,
    ownerCreate: {
      taskId: 'ITaskPlanId_550e8400-e29b-41d4-a716-446655440001',
      draftRef: 'task:review',
    },
    draft: {
      revision: 1,
      task: {
        draftRef: 'task:review',
        title: 'Review measured progress',
        description: 'Plan drafted with AI; the Task owner owns editing and confirmation.',
        importance: 'Moderate',
        schedule: { kind: 'OneTime', date: '2026-10-02', timing: { kind: 'At', time: '09:00' } },
        reminderConfig: null,
        goalBinding: null,
        labels: [],
      },
      rationale: 'A bounded review practice.',
      warnings: [],
    },
    warnings: [],
  },
});
if (surface === 'ai') {
  localStorage.setItem(
    'ai:conversation-workflow-map:v3',
    JSON.stringify({ 'visual-conversation': { activeRunId: nativeRun.runId } }),
  );
  localStorage.setItem('ai:last-conversation-id', 'visual-conversation');
}
app.provide(keys.AI_CLIENT_KEY, {
  listProviders: async () => ok([]),
  listConversations: async () =>
    ok({
      data:
        surface === 'ai'
          ? [
              {
                id: 'visual-conversation',
                name: 'Native Task review',
                createdAt: stamp,
                updatedAt: stamp,
                metadata: { mode: 'task-create' },
              },
            ]
          : scopedAcceptance
            ? ['conversation-a', 'conversation-b'].map((id) => ({
                id,
                name: id,
                createdAt: stamp,
                updatedAt: stamp,
                metadata: { mode: 'chat' },
              }))
            : [],
    }),
} as never);
app.provide(keys.AI_ASSISTANT_RUNTIME_KEY, {
  listMessages: async () => ({ messages: [] }),
} as never);
app.provide(keys.AI_RUNTIME_USAGE_KEY, { get: async () => null } as never);
app.provide(keys.AI_WORKFLOW_RUNTIME_KEY, { get: async () => nativeRun } as never);
app.provide(keys.ASSISTANT_SURFACE_KEY, 'web');
if (params.get('acceptance') === '484') {
  app.provide(keys.AI_AGENT_REGISTRY_KEY, {
    list: async () => ({
      instances: [
        {
          instanceId: 'codex',
          driver: 'codex',
          name: 'Layout acceptance',
          accentColor: '#6366f1',
          enabled: true,
          revision: 0,
          createdAt: stamp,
          updatedAt: stamp,
        },
      ],
      bindings: [],
    }),
    execute: async () => {
      throw new Error('Unexpected fixture write');
    },
  });
}
const route = shell
  ? '/tasks'
  : surface === 'settings'
    ? `/settings?tab=${params.get('tab') ?? 'appearance'}`
    : surface.startsWith('knowledge')
      ? '/repository'
      : '/routines';
await router.push(route);
await router.isReady();
if (shell) {
  const store = useAppShellStore(pinia);
  store.setSidebarCollapsed(true);
  store.setPanelWidth(surface === 'shell-split' ? 720 : 520);
  if (params.get('tabs') === '8') {
    for (let index = 0; index < 8; index++) {
      store.openTab({
        module: 'task',
        route: `/tasks?context=${index}`,
        title: `Task ${index}`,
        intent: 'deeplink',
      });
    }
  }
  if (surface === 'shell-focus') store.setLayout('focus', 'user');
}
app.mount('#app');
if (scopedAcceptance)
  Object.assign(window, {
    scopedEditorEvidence: () => ({
      writes: structuredClone(writes),
      route: router.currentRoute.value.fullPath,
    }),
  });
