export const TaskChannels = {
  PLAN_LIST: 'task:plan:list',
  PLAN_GET: 'task:plan:get',
  PLAN_CREATE: 'task:plan:create',
  PLAN_UPDATE: 'task:plan:update',
  PLAN_DELETE: 'task:plan:delete',
  PLAN_ARCHIVE: 'task:plan:archive',
  PLAN_ACTIVATE: 'task:plan:activate',
  PLAN_ABANDON: 'task:plan:abandon',
  PLAN_PAUSE: 'task:plan:pause',
  PLAN_GENERATE_OCCURRENCES: 'task:plan:generate-occurrences',
  PLAN_GET_OCCURRENCES: 'task:plan:get-occurrences',
  PLAN_BIND_GOAL: 'task:plan:bind-goal',
  PLAN_UNBIND_GOAL: 'task:plan:unbind-goal',
  OCCURRENCE_LIST: 'task:occurrence:list',
  OCCURRENCE_LIST_BY_DATE_RANGE: 'task:occurrence:list-by-date-range',
  OCCURRENCE_GET: 'task:occurrence:get',
  OCCURRENCE_CREATE: 'task:occurrence:create',
  OCCURRENCE_DELETE: 'task:occurrence:delete',
  OCCURRENCE_COMPLETE: 'task:occurrence:complete',
  OCCURRENCE_UNCOMPLETE: 'task:occurrence:uncomplete',
  OCCURRENCE_SKIP: 'task:occurrence:skip',
  OCCURRENCE_MARK_MISSED: 'task:occurrence:mark-missed',
  OCCURRENCE_CHECKLIST_SET: 'task:occurrence:checklist-set',
  OCCURRENCE_RESCHEDULE: 'task:reschedule-occurrence',
} as const;

export const TaskWorkspaceChannels = {
  GET: 'task:workspace:get',
} as const;

export const RelationChannels = {
  GOAL_KNOWLEDGE_LINK: 'relation:goal-knowledge:link',
  GOAL_KNOWLEDGE_UNLINK: 'relation:goal-knowledge:unlink',
  GOAL_KNOWLEDGE_LIST: 'relation:goal-knowledge:list',
  GOAL_KNOWLEDGE_REVERSE_LIST: 'relation:goal-knowledge:reverse-list',
  GOAL_KNOWLEDGE_SUBJECTS: 'relation:goal-knowledge:subjects',
  GOAL_KNOWLEDGE_BIND: 'relation:goal-knowledge:bind',
} as const;

export const LabelChannels = {
  LIST: 'label:list',
  CREATE: 'label:create',
} as const;

export const GoalChannels = {
  LIST: 'goal:list',
  HOME_SUMMARY: 'goal:home-summary',
  GET: 'goal:get',
  CREATE: 'goal:create',
  UPDATE: 'goal:update',
  DELETE: 'goal:delete',
  ARCHIVE: 'goal:archive',
  ABANDON: 'goal:abandon',
  PLAN: 'goal:plan',
  ACTIVATE: 'goal:activate',
  COMPLETE: 'goal:complete',
  SEARCH: 'goal:search',
  AGGREGATE: 'goal:aggregate',
  CLONE: 'goal:clone',
  KEY_RESULT_ADD: 'goal:keyResult:add',
  KEY_RESULT_LIST: 'goal:keyResult:list',
  KEY_RESULT_UPDATE: 'goal:keyResult:update',
  KEY_RESULT_DELETE: 'goal:keyResult:delete',
  KEY_RESULT_BATCH_UPDATE_WEIGHTS: 'goal:keyResult:batchUpdateWeights',
  REVIEW_CREATE: 'goal:review:create',
  REVIEW_LIST: 'goal:review:list',
  REVIEW_CONTEXT: 'goal:review:context',
  REVIEW_UPDATE: 'goal:review:update',
  REVIEW_DELETE: 'goal:review:delete',
  RECORD_CREATE: 'goal:record:create',
  RECORD_UPDATE: 'goal:record:update',
  RECORD_LIST_BY_KEY_RESULT: 'goal:record:listByKeyResult',
  RECORD_LIST_BY_GOAL: 'goal:record:listByGoal',
  RECORD_DELETE: 'goal:record:delete',
} as const;

export const GoalWorkspaceChannels = {
  GET: 'goal:workspace:get',
  TASKS: 'goal:workspace:tasks',
  KNOWLEDGE: 'goal:workspace:knowledge',
} as const;

export const ScheduleChannels = {
  LIST: 'schedule:list',
  LIST_BY_DATE_RANGE: 'schedule:list-by-date-range',
  GET: 'schedule:get',
  CREATE: 'schedule:create',
  UPDATE: 'schedule:update',
  DELETE: 'schedule:delete',
  GET_CONFLICTS: 'schedule:get-conflicts',
  DETECT_CONFLICTS: 'schedule:detect-conflicts',
  CREATE_WITH_CONFLICT_DETECTION: 'schedule:create-with-conflict-detection',
  RESOLVE_CONFLICT: 'schedule:resolve-conflict',
} as const;

/** Read-only internal/dev/ops transport for canonical Scheduler diagnostics. */
export const SchedulerChannels = {
  INVOCATION_LIST: 'scheduler:invocation:list',
  INVOCATION_GET_BY_ID: 'scheduler:invocation:get-by-id',
  INVOCATION_GET_DUE: 'scheduler:invocation:get-due',
} as const;

export const AccountChannels = {
  GET_ME: 'account:get-me',
  UPDATE_PROFILE: 'account:update-profile',
  CLOSE: 'account:close',
  /** Issue #859: cloud avatar metadata / download / upload for the active profile. */
  AVATAR_META: 'account:avatar-meta',
  AVATAR_DOWNLOAD: 'account:avatar-download',
  AVATAR_UPLOAD: 'account:avatar-upload',
} as const;

export const ProfileAccessChannels = {
  GET_SNAPSHOT: 'profile-access:get-snapshot',
  REFRESH_CLOUD_STATE: 'profile-access:refresh-cloud-state',
  LIST: 'profile-access:list',
  SELECT: 'profile-access:select',
  CREATE_LOCAL_ACCOUNT: 'profile-access:create-local-account',
  RENAME: 'profile-access:rename',
  REMOVE: 'profile-access:remove',
  LOCK: 'profile-access:lock',
  PASSWORD_SET: 'profile-access:password-set',
  /** Issue #926: the launch-time automatic entry preference and its candidates. */
  AUTO_ENTER_GET: 'profile-access:auto-enter:get',
  AUTO_ENTER_SET: 'profile-access:auto-enter:set',
} as const;

export const CloudAuthChannels = {
  ACCOUNT_SECURITY: 'cloud-auth:account-security',
  SIGN_OUT: 'cloud-auth:sign-out',
  /**
   * "退出账号": the in-app action that ends the active account. It reuses the
   * SIGN_OUT cloud hand-off, then deactivates and removes the active Profile.
   */
  SIGN_OUT_ACCOUNT: 'cloud-auth:sign-out-account',
  SESSION: 'cloud-auth:session',
  /** Email/password sign-in from the identity window (no active Profile yet). */
  SIGN_IN: 'cloud-auth:sign-in',
  /** Cloud account registration from the identity window. */
  SIGN_UP: 'cloud-auth:sign-up',
  /** Opens the Web password-recovery page in the system browser. */
  FORGOT_PASSWORD: 'cloud-auth:forgot-password',
  /** GitHub sign-in through the system browser, without a Profile. */
  GITHUB_SIGN_IN_BEGIN: 'cloud-auth:github-sign-in:begin',
  GITHUB_SIGN_IN_STATUS: 'cloud-auth:github-sign-in:status',
  GITHUB_SIGN_IN_CANCEL: 'cloud-auth:github-sign-in:cancel',
  GITHUB_SIGN_IN_REOPEN: 'cloud-auth:github-sign-in:reopen',
  GITHUB_SIGN_IN_COPY_LINK: 'cloud-auth:github-sign-in:copy-link',
  CLOUD_CONNECTION_BEGIN: 'cloud-auth:connection:begin',
  CLOUD_CONNECTION_CURRENT: 'cloud-auth:connection:current',
  CLOUD_CONNECTION_STATUS: 'cloud-auth:connection:status',
  CLOUD_CONNECTION_CANCEL: 'cloud-auth:connection:cancel',
} as const;

/**
 * External Agent connection management (Issue #1030).
 *
 * Desktop keeps the Better Auth session token in the main process, so the
 * renderer manages PATs/OAuth connections through these channels instead of
 * the Web cookie session. Payloads and failures match the Web
 * `ExternalAgentClientPort`; no credential or token crosses the boundary.
 */
export const ExternalAgentChannels = {
  CAPABILITIES: 'external-agent:capabilities',
  LIST_PATS: 'external-agent:pats:list',
  CREATE_PAT: 'external-agent:pats:create',
  REVOKE_PAT: 'external-agent:pats:revoke',
  LIST_CONNECTIONS: 'external-agent:oauth:list',
  REVOKE_CONNECTION: 'external-agent:oauth:revoke',
} as const;

export const AIChannels = {
  CAPABILITIES_GET: 'ai:capabilities:get',
  PROVIDER_CATALOG_GET: 'ai:provider:catalog:get',
  PROVIDER_ONBOARDING_PROBE: 'ai:provider:onboarding:probe',
  PROVIDER_ONBOARDING_TEST_MODEL: 'ai:provider:onboarding:test-model',
  PROVIDER_ONBOARDING_COMMIT: 'ai:provider:onboarding:commit',
  PROVIDER_REPLACEMENT_PROBE: 'ai:provider:replacement:probe',
  PROVIDER_REPLACEMENT_COMMIT: 'ai:provider:replacement:commit',
  PROVIDER_LIST: 'ai:provider:list',
  PROVIDER_GET: 'ai:provider:get',
  PROVIDER_UPDATE: 'ai:provider:update',
  PROVIDER_DELETE: 'ai:provider:delete',
  PROVIDER_TEST: 'ai:provider:test',
  PROVIDER_SET_DEFAULT: 'ai:provider:set-default',
  PROVIDER_REFRESH_MODELS: 'ai:provider:refresh-models',
  CONVERSATION_CREATE: 'ai:chat:conversation:create',
  CONVERSATION_UPDATE: 'ai:chat:conversation:update',
  CONVERSATION_LIST: 'ai:chat:conversation:list',
  CONVERSATION_GET: 'ai:chat:conversation:get',
  CONVERSATION_DELETE: 'ai:chat:conversation:delete',
  /** AI vNext canonical BYOA Assistant stream start/cancel. */
  RUNTIME_ASSISTANT_START: 'ai:runtime:assistant:start',
  LOCAL_AGENT: 'ai:local-agent',
  LOCAL_AGENT_PANEL_COMMAND: 'ai:local-agent:panel:command',
  LOCAL_AGENT_PANEL_RESPONSE: 'ai:local-agent:panel:response',
  AGENT_INSTANCE: 'ai:agent-instance',
  RUNTIME_ASSISTANT_APPROVAL: 'ai:runtime:assistant:approval',
  RUNTIME_ASSISTANT_ANSWER: 'ai:runtime:assistant:answer',
  RUNTIME_ASSISTANT_ASK_USER_PENDING: 'ai:runtime:assistant:ask-user-pending',
  RUNTIME_ASSISTANT_CANCEL: 'ai:runtime:assistant:cancel',
  RUNTIME_ASSISTANT_HISTORY: 'ai:runtime:assistant:history',
  RUNTIME_ASSISTANT_DELETE: 'ai:runtime:assistant:delete',
  RUNTIME_ASSISTANT_ATTENTION_LIST: 'ai:runtime:assistant:attention:list',
  RUNTIME_ASSISTANT_ATTENTION_ACK: 'ai:runtime:assistant:attention:ack',
  /** Cross-runtime durable token/cost projection by conversation or run. */
  RUNTIME_USAGE_GET: 'ai:runtime:usage:get',
  /** AI vNext canonical Workflow request/response surface. */
  RUNTIME_WORKFLOW_START: 'ai:runtime:workflow:start',
  RUNTIME_WORKSPACE_START: 'ai:runtime:workspace:start',
  RUNTIME_WORKSPACE_ACK: 'ai:runtime:workspace:ack',
  RUNTIME_WORKSPACE_STOP: 'ai:runtime:workspace:stop',
  RUNTIME_WORKFLOW_RESUME: 'ai:runtime:workflow:resume',
  RUNTIME_WORKFLOW_GET: 'ai:runtime:workflow:get',
  RUNTIME_WORKFLOW_LIST: 'ai:runtime:workflow:list',
  RUNTIME_WORKFLOW_CANCEL: 'ai:runtime:workflow:cancel',
  RUNTIME_WORKFLOW_GOAL_SURFACE_LEASE: 'ai:runtime:workflow:goal-surface-lease',
  KNOWLEDGE_EXPAND: 'ai:knowledge:expand',
  KNOWLEDGE_QUERY: 'ai:knowledge:query',
  KNOWLEDGE_REINDEX: 'ai:knowledge:reindex',
  ANALYTICS_QUERY: 'ai:analytics:query',
  EVALUATION_OVERVIEW_GET: 'ai:evaluations:overview:get',
  /** Host-validated scoped memory management operation envelope. */
  MEMORY_OPERATION: 'ai:memory:operation',
  /** Abort one in-flight memory operation owned by the same authenticated window. */
  MEMORY_ABORT: 'ai:memory:abort',
  /**
   * External MCP memory service settings (#1673, M19): list descriptions and
   * configured services, save/remove a service, verify connection (handshake +
   * tools/list only) and bind/unbind one Agent. The credential is write-only
   * over this channel and is never echoed back.
   */
  MEMORY_SERVICE_SETTINGS: 'ai:memory:service:settings',
} as const;

export const AIStreamChannels = {
  /** AI vNext canonical runtime events plus transport-only fatal framing. */
  RUNTIME_ASSISTANT_EVENT: 'ai:runtime:assistant:event',
  RUNTIME_WORKSPACE_EVENT: 'ai:runtime:workspace:event',
  RUNTIME_WORKSPACE_END: 'ai:runtime:workspace:end',
  RUNTIME_ASSISTANT_ERROR: 'ai:runtime:assistant:error',
  /** Native Agent directory snapshot change; content-only, never account or paths. */
  LOCAL_AGENT_CATALOG: 'ai:local-agent:catalog',
} as const;

export const NotificationChannels = {
  LIST: 'notification:list',
  GET: 'notification:get',
  CREATE: 'notification:create',
  MARK_READ: 'notification:mark-read',
  MARK_UNREAD: 'notification:mark-unread',
  MARK_ALL_READ: 'notification:mark-all-read',
  CLEANUP_RESOLVED: 'notification:cleanup-resolved',
  GET_UNREAD_COUNT: 'notification:unread-count',
  GET_ATTENTION_COUNT: 'notification:attention-count',
  // Residual 196: identity-scoped preference get/update (no dual-track body identityId).
  PREFERENCES_GET: 'notification:preferences:get',
  PREFERENCES_UPDATE: 'notification:preferences:update',
  EXECUTE_ACTION: 'notification:execute-action',
  CUSTOM_RECEIVE: 'notification:custom:receive',
  CUSTOM_CLICK: 'notification:custom:click',
  CUSTOM_CLOSE: 'notification:custom:close',
  CUSTOM_RESIZE: 'notification:custom:resize',
  CUSTOM_MOUSE_ENTER: 'notification:custom:mouse-enter',
  CUSTOM_MOUSE_LEAVE: 'notification:custom:mouse-leave',
  CUSTOM_RENDERER_READY: 'notification:custom:renderer-ready',
  CUSTOM_PRESENTED: 'notification:custom:presented',
} as const;

export const RepositoryChannels = {
  // Knowledge repository + Local Vault only. Legacy resource/folder/bookmark CRUD IPC removed.
  KNOWLEDGE_CONNECTION_INSTALLATION_START: 'repository:knowledge-connection:installation:start',
  KNOWLEDGE_CONNECTION_INSTALLATION_COMPLETE:
    'repository:knowledge-connection:installation:complete',
  KNOWLEDGE_CONNECTION_INSTALLATION_STATUS: 'repository:knowledge-connection:installation:status',
  KNOWLEDGE_CONNECTION_INSTALLATION_FINALIZE:
    'repository:knowledge-connection:installation:finalize',
  KNOWLEDGE_CONNECTION_LIST: 'repository:knowledge-connection:list',
  KNOWLEDGE_CONNECTION_REFRESH_OBSERVATION: 'repository:knowledge-connection:refresh-observation',
  KNOWLEDGE_CONNECTION_CONNECT: 'repository:knowledge-connection:connect',
  KNOWLEDGE_CONNECTION_DISCONNECT: 'repository:knowledge-connection:disconnect',
  KNOWLEDGE_CONNECTION_RECONCILIATION_PREVIEW:
    'repository:knowledge-connection:reconciliation-preview',
  KNOWLEDGE_CONNECTION_RECONCILIATION_EXECUTE:
    'repository:knowledge-connection:reconciliation-execute',
  KNOWLEDGE_CONNECTION_SYNC: 'repository:knowledge-connection:sync',
  KNOWLEDGE_CONNECTION_DESKTOP_TOKEN: 'repository:knowledge-connection:desktop-token',
  KNOWLEDGE_WRITE_REQUEST_LIST: 'repository:knowledge-write-request:list',
  KNOWLEDGE_WRITE_REQUEST_REPLAY: 'repository:knowledge-write-request:replay',
  LOCAL_VAULT_GET: 'repository:local-vault:get',
  LOCAL_VAULT_SELECT: 'repository:local-vault:select',
  LOCAL_VAULT_DETACH: 'repository:local-vault:detach',
  LOCAL_VAULT_FOLDERS: 'repository:local-vault:folders',
  LOCAL_VAULT_SCAN: 'repository:local-vault:scan',
  LOCAL_VAULT_GIT_CHANGES: 'repository:local-vault:git-changes',
  LOCAL_VAULT_WRITES: 'repository:local-vault:writes',
  LOCAL_VAULT_NOTE_READ: 'repository:local-vault:note:read',
  LOCAL_VAULT_SEARCH: 'repository:local-vault:search',
  LOCAL_VAULT_OPEN_OBSIDIAN: 'repository:local-vault:open-obsidian',
  LOCAL_VAULT_NOTE_WRITE_CONFIRMED: 'repository:local-vault:note:write-confirmed',
  LOCAL_VAULT_NOTE_WRITE: 'repository:local-vault:note:write',
  LOCAL_VAULT_NOTE_COLLECTION_LIST: 'repository:local-vault:note-collection:list',
  LOCAL_VAULT_NOTE_COLLECTION_SETTINGS: 'repository:local-vault:note-collection:settings:get',
  LOCAL_VAULT_NOTE_COLLECTION_SETTINGS_UPDATE:
    'repository:local-vault:note-collection:settings:update',
  LOCAL_VAULT_NOTE_COLLECTION_SETTINGS_RESET:
    'repository:local-vault:note-collection:settings:reset',
} as const;

export const SettingChannels = {
  IMPORT: 'setting:import',
  EXPORT: 'setting:export',
  PREFERENCES_PROFILE_GET: 'setting:preferences:profile',
  PREFERENCES_RESET: 'setting:preferences:reset',
  PREFERENCE_GET: 'setting:preference:get',
  PREFERENCE_PATCH: 'setting:preference:patch',
  PREFERENCE_RESET: 'setting:preference:reset',
} as const;

/** Projected by the existing maintenance status request, never an install permission. */
export type ProviderMaintenanceStatus = { supported: boolean; stage: string };
export const ProviderMaintenanceChannels = {
  MANAGED_CODEX: 'providerMaintenance:managedCodex',
  MANAGED_OPENCODE: 'providerMaintenance:managedOpenCode',
} as const;

export const SystemChannels = {
  GET_APP_VERSION: 'system:getAppVersion',
  GET_MEMORY_USAGE: 'system:getMemoryUsage',
  GET_IPC_CACHE_STATS: 'system:getIpcCacheStats',
  OPEN_EXTERNAL_URL: 'system:openExternalUrl',
  USER_FILES_SAVE_TEXT: 'system:userFiles:saveText',
  USER_FILES_OPEN_TEXT: 'system:userFiles:openText',
  /** Renderer → main readiness signal; main flushes queued in-app notices. */
  SYSTEM_NOTICE_READY: 'system:notice:ready',
} as const;

export const DesktopFeatureChannels = {
  AUTO_LAUNCH_IS_ENABLED: 'desktop:autoLaunch:isEnabled',
  AUTO_LAUNCH_ENABLE: 'desktop:autoLaunch:enable',
  AUTO_LAUNCH_DISABLE: 'desktop:autoLaunch:disable',
  SHORTCUTS_GET_ALL: 'desktop:shortcuts:getAll',
  SHORTCUTS_UPDATE: 'desktop:shortcuts:update',
  TRAY_FLASH: 'desktop:tray:flash',
  TRAY_STOP_FLASH: 'desktop:tray:stopFlash',
} as const;

/** Device keymap IPC is registered by the Profile-aware keyboard handler. */
export const KeyboardChannels = {
  KEYMAP_GET: 'desktop:keyboard:keymap:get',
  KEYMAP_SET: 'desktop:keyboard:keymap:set',
} as const;

export const RendererEventChannels = {
  TRAY_ACTION: 'tray:action',
  SHORTCUT_TRIGGERED: 'shortcut:triggered',
  DB_CHANGED: 'db:changed',
  WINDOW_STATE_CHANGED: 'window-state:changed',
  NOTIFICATION_CLICKED: 'notification:clicked',
  /** Main → renderer in-app notice, delivered after the renderer reports readiness. */
  SYSTEM_NOTICE: 'system:notice',
} as const;

export const CacheChannels = {
  STATS: 'cache:stats',
  CLEAR: 'cache:clear',
  INVALIDATE: 'cache:invalidate',
} as const;

export const DevChannels = {
  MEMORY_STATUS: 'dev:memory:status',
  MEMORY_SNAPSHOTS: 'dev:memory:snapshots',
  MEMORY_FORCE_GC: 'dev:memory:force-gc',
} as const;

/** Canonical Desktop Update transport (ADR-114 / DU-1301). */
export const DesktopUpdateChannels = {
  GET_SNAPSHOT: 'desktop-update:get-snapshot',
  GET_DIAGNOSTICS: 'desktop-update:get-diagnostics',
  CHECK: 'desktop-update:check',
  RESTART_AND_INSTALL: 'desktop-update:restart-and-install',
  STATE_CHANGED: 'desktop-update:state-changed',
} as const;

/**
 * Profile + business sync status projection (Issue #874). The payload is a
 * sanitized snapshot; no outbox rows, tokens, error messages or row counts.
 */
export const SyncStatusChannels = {
  GET_SNAPSHOT: 'sync-status:get-snapshot',
  SYNC_NOW: 'sync-status:sync-now',
  STATE_CHANGED: 'sync-status:state-changed',
} as const;

// V3-only portable user-data surface — no server-held disclosure IPC channel.
export const DataPortabilityChannels = {
  EXPORT: 'data-portability:export',
  DRY_RUN: 'data-portability:dry-run',
  APPLY: 'data-portability:apply',
} as const;

export const WindowChannels = {
  TRANSITION_TO_PROFILE_ACCESS: 'window:transition-to-profile-access',
  /**
   * Layout-only height for the identity window. The registration state is
   * taller than the selection/login states; the persisted window height stays
   * the base height so the next launch does not open in the taller state.
   */
  SET_PROFILE_ACCESS_HEIGHT: 'window:set-profile-access-height',
  GET_TYPE: 'window:get-type',
  SYNC_CHROME_THEME: 'window:sync-chrome-theme',
  MINIMIZE: 'window:minimize',
  TOGGLE_MAXIMIZE: 'window:toggle-maximize',
  CLOSE: 'window:close',
  GET_CONTROLS_STATE: 'window:get-controls-state',
  FOCUS_MAIN_WINDOW: 'window:focus-main-window',
} as const;

/** Routine-owned dedicated-window IPC. */
export const RoutineChannels = {
  CONFIGURATION_GET: 'routine:configuration:get',
  LIST: 'routine:list',
  GET: 'routine:get',
  CREATE: 'routine:create',
  UPDATE: 'routine:update',
  DELETE: 'routine:delete',
  TOGGLE_ENABLED: 'routine:toggle-enabled',
  PROFILE_CREATE: 'routine:profile:create',
  PROFILE_UPDATE: 'routine:profile:update',
  PROFILE_DELETE: 'routine:profile:delete',
  PROFILE_SET_ACTIVE: 'routine:profile:set-active',
  REPLACE_PROFILES: 'routine:replace-profiles',
  MEMBERSHIP_SET_ENABLED: 'routine:membership:set-enabled',
  OVERRIDE_SET: 'routine:override:set',
  OVERRIDE_CLEAR: 'routine:override:clear',
  UPCOMING_GET: 'routine:upcoming:get',
  TODAY_SCHEDULE_GET: 'routine:today-schedule:get',
  PREFERENCES_GET: 'routine:preferences:get',
  PREFERENCES_UPDATE: 'routine:preferences:update',
} as const;

export const RoutineWindowChannels = {
  INTERVENTION_WINDOW_GET: 'routine:intervention-window:get',
  INTERVENTION_WINDOW_COMMAND: 'routine:intervention-window:command',
  INTERVENTION_WINDOW_PROJECTION: 'routine:intervention-window:projection',
  FOCUS_WINDOW_GET: 'routine:focus-window:get',
  FOCUS_WINDOW_COMMAND: 'routine:focus-window:command',
  FOCUS_WINDOW_PROJECTION: 'routine:focus-window:projection',
} as const;

/** Host renderer ↔ Main bridge for the sandboxed plugin UI session. */
export const PluginChannels = {
  UI_OPEN_SESSION: 'plugin:ui:open-session',
  UI_CLOSE_SESSION: 'plugin:ui:close-session',
  UI_REQUEST: 'plugin:ui:request',
  /** Renderer → Main push: the plugin left the enabled state; drop the frame. */
  UI_SESSION_CLOSED: 'plugin:ui:session-closed',
  /** Renderer → Main: current composer references plus the open panel object. */
  SELECTION_UPDATE: 'plugin:selection:update',
  /** Main → renderer push: the effective host selection changed. */
  SELECTION_CHANGED: 'plugin:selection:changed',
  /** Renderer → Main: host-native summary cards for one plugin surface. */
  CARDS_READ: 'plugin:cards:read',
  /** Renderer → Main: one surface aggregated across every enabled plugin. */
  CARDS_READ_ALL: 'plugin:cards:read-all',
  /** Renderer → Main: installed plugins with declaration and effective grants. */
  MANAGEMENT_INSTALL: 'plugin:management:install',
  MANAGEMENT_LIST: 'plugin:management:list',
  /** Main -> renderer: refresh host projections after a lifecycle transition. */
  MANAGEMENT_CHANGED: 'plugin:management:changed',
  MANAGEMENT_ENABLE: 'plugin:management:enable',
  MANAGEMENT_DISABLE: 'plugin:management:disable',
  MANAGEMENT_UNINSTALL: 'plugin:management:uninstall',
  MANAGEMENT_UPDATE: 'plugin:management:update',
  /** Renderer → Main: write the explicit grant subset for one plugin. */
  MANAGEMENT_GRANTS_WRITE: 'plugin:management:grants:write',
} as const;
