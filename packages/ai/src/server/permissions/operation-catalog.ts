export type PermissionObject =
  | 'goal'
  | 'key_result'
  | 'task'
  | 'routine'
  | 'knowledge'
  | 'notification'
  | 'schedule'
  | 'label'
  | 'ai'
  | 'relation'
  | 'ai_permission';
export type PermissionAction = 'read' | 'create' | 'update' | 'delete';
export type PermissionRisk = 'delete_permanent' | 'bulk' | 'send_external' | 'overwrite';

export interface PermissionOperation {
  id: string;
  object: PermissionObject;
  action: PermissionAction;
  risks?: readonly PermissionRisk[];
}

export function goalPanelSubmitOperationId(isEdit: boolean): string {
  return isEdit ? 'goal.update' : 'goal.create';
}

const CRUD = [
  ['read', 'read'],
  ['create', 'create'],
  ['update', 'update'],
  ['delete', 'delete'],
] as const;
const BUSINESS_OBJECTS: readonly PermissionObject[] = [
  'goal',
  'key_result',
  'task',
  'routine',
  'knowledge',
  'notification',
  'label',
];

export const PERMISSION_OPERATIONS: readonly PermissionOperation[] = [
  ...BUSINESS_OBJECTS.flatMap((object) =>
    CRUD.map(([action]) => ({ id: `${object}.${action}`, object, action })),
  ),
  { id: 'relation.read', object: 'relation', action: 'read' },
  { id: 'relation.create', object: 'relation', action: 'create' },
  { id: 'relation.delete', object: 'relation', action: 'delete' },
  { id: 'task.plan.create', object: 'task', action: 'create' },
  { id: 'task.plan.update', object: 'task', action: 'update' },
  { id: 'task.occurrence.complete', object: 'task', action: 'update' },
  // Calendar entries are a separate owner: they are not recoverable once
  // deleted, so only `.delete_permanent` may describe their removal.
  { id: 'schedule.read', object: 'schedule', action: 'read' },
  { id: 'schedule.create', object: 'schedule', action: 'create' },
  { id: 'schedule.update', object: 'schedule', action: 'update' },
  {
    id: 'schedule.delete_permanent',
    object: 'schedule',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  { id: 'knowledge.search', object: 'knowledge', action: 'read' },
  { id: 'knowledge.get', object: 'knowledge', action: 'read' },
  // Locating the bound Vault hands the agent a real directory path, so it is
  // its own audited read rather than a side effect of search.
  { id: 'knowledge.vault.read', object: 'knowledge', action: 'read' },
  { id: 'knowledge.note.create', object: 'knowledge', action: 'create' },
  { id: 'knowledge.note.update', object: 'knowledge', action: 'update' },
  {
    id: 'notification.execute_action',
    object: 'notification',
    action: 'update',
  },
  // Recoverability contract (#762 phase 4): a plain `.delete` operation is by
  // definition recoverable — the data layer behind it must offer a recycle
  // bin or undo. An irreversible deletion may only ever be registered as
  // `.delete_permanent` carrying the delete_permanent risk; destructive work
  // that is not registered at all fails closed in evaluation.
  {
    id: 'goal.delete_permanent',
    object: 'goal',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  {
    id: 'key_result.delete_permanent',
    object: 'key_result',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  {
    id: 'task.delete_permanent',
    object: 'task',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  {
    id: 'routine.delete_permanent',
    object: 'routine',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  {
    id: 'knowledge.delete_permanent',
    object: 'knowledge',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  {
    id: 'notification.delete_permanent',
    object: 'notification',
    action: 'delete',
    risks: ['delete_permanent'],
  },
  { id: 'task.bulk_update', object: 'task', action: 'update', risks: ['bulk'] },
  {
    id: 'notification.send_external',
    object: 'notification',
    action: 'create',
    risks: ['send_external'],
  },
  // AI archive/conversation reads are owner metadata only; this scope never
  // registers a write, so no `ai.create/update/delete` operation exists.
  { id: 'workspace.active_tab', object: 'ai', action: 'read' },
  { id: 'workspace.list_tabs', object: 'ai', action: 'read' },
  { id: 'ai.read', object: 'ai', action: 'read' },
  { id: 'ai_permission.update', object: 'ai_permission', action: 'update' },
];

const byId = new Map(PERMISSION_OPERATIONS.map((operation) => [operation.id, operation]));
const TOOL_OPERATIONS: Readonly<Record<string, string>> = {
  goal_get: 'goal.read',
  goal_search: 'goal.read',
  goal_create: 'goal.create',
  goal_update: 'goal.update',
  goal_key_result_create: 'key_result.create',
  goal_key_result_update: 'key_result.update',
  task_plan_get: 'task.read',
  task_plan_search: 'task.read',
  task_plan_create: 'task.plan.create',
  task_plan_update: 'task.plan.update',
  task_occurrence_get: 'task.read',
  task_occurrence_list: 'task.read',
  task_occurrence_complete: 'task.occurrence.complete',
  task_plan_delete: 'task.delete_permanent',
  goal_delete: 'goal.delete_permanent',
  relation_neighbors: 'relation.read',
  relation_create: 'relation.create',
  relation_delete: 'relation.delete',
  knowledge_search: 'knowledge.search',
  knowledge_get: 'knowledge.get',
  knowledge_vault_locate: 'knowledge.vault.read',
  knowledge_note_bind: 'knowledge.note.update',
  routine_create: 'routine.create',
  routine_get: 'routine.read',
  routine_list: 'routine.read',
  routine_upcoming: 'routine.read',
  routine_update: 'routine.update',
  routine_delete: 'routine.delete_permanent',
  routine_pause: 'routine.update',
  routine_override: 'routine.update',
  routine_set_profile_active: 'routine.update',
  routine_set_temporary_override: 'routine.update',
  routine_clear_temporary_override: 'routine.update',
  routine_start_protocol: 'routine.create',
  routine_pause_protocol: 'routine.update',
  routine_resume_protocol: 'routine.update',
  routine_end_protocol: 'routine.update',
  workspace_overview: 'goal.read',
  planner_today_summary: 'task.read',
  planner_conflicts: 'task.read',
  planner_upcoming_tasks: 'task.read',
  notification_unread_summary: 'notification.read',
  notification_list: 'notification.read',
  notification_get: 'notification.read',
  notification_unread_count: 'notification.read',
  notification_execute_action: 'notification.execute_action',
  schedule_get: 'schedule.read',
  schedule_list: 'schedule.read',
  schedule_create: 'schedule.create',
  schedule_update: 'schedule.update',
  schedule_reschedule: 'schedule.update',
  schedule_delete: 'schedule.delete_permanent',
  label_list: 'label.read',
  label_resolve_names: 'label.read',
  notification_mark_read: 'notification.update',
  notification_mark_unread: 'notification.update',
  notification_preferences_get: 'notification.read',
  notification_preferences_update: 'notification.update',
  workspace_get_active_tab: 'workspace.active_tab',
  workspace_list_tabs: 'workspace.list_tabs',
  ai_conversation_list: 'ai.read',
  ai_conversation_get: 'ai.read',
  ai_conversation_transcript: 'ai.read',
  ai_agent_list: 'ai.read',
  ai_agent_get: 'ai.read',
  // Assisted Task workflow tools mutate (start/resume) or re-read the durable
  // run; the reviewed draft only becomes a TaskPlan on approval.
  assisted_workflow_start: 'task.plan.create',
  assisted_workflow_get: 'task.read',
  assisted_workflow_review: 'task.read',
  assisted_workflow_resume: 'task.plan.create',
  assisted_workflow_cancel: 'task.plan.update',
};

export function getPermissionOperation(id: string): PermissionOperation | undefined {
  return byId.get(id);
}

export function permissionOperationsFor(object: PermissionObject): readonly PermissionOperation[] {
  return PERMISSION_OPERATIONS.filter((operation) => operation.object === object);
}

export function permissionOperationMcpHints(
  toolName: string,
  options: { isGoalPanelEdit?: boolean } = {},
): { readOnlyHint: boolean; destructiveHint: boolean } | undefined {
  const id =
    toolName === 'goal_panel_submit'
      ? goalPanelSubmitOperationId(options.isGoalPanelEdit ?? true)
      : (TOOL_OPERATIONS[toolName] ?? toolName);
  const operation = getPermissionOperation(id);
  if (!operation) return undefined;
  return {
    readOnlyHint: operation.action === 'read',
    destructiveHint:
      operation.action === 'update' ||
      operation.action === 'delete' ||
      Boolean(operation.risks?.length),
  };
}

export function permissionOperationForTool(
  toolName: string,
  options: { isGoalPanelEdit?: boolean } = {},
): PermissionOperation | undefined {
  const id =
    toolName === 'goal_panel_submit'
      ? goalPanelSubmitOperationId(options.isGoalPanelEdit ?? false)
      : (TOOL_OPERATIONS[toolName] ?? toolName);
  return getPermissionOperation(id);
}
