import {
  GatewayRoutineReceiptSchema,
  GatewayRoutineUpdateReceiptSchema,
  GatewayRoutineDeleteReceiptSchema,
  GatewayRoutineOverrideReceiptSchema,
  GatewayGoalReceiptSchema,
  GatewayTaskReceiptSchema,
  NotificationMarkReadOutputSchema,
  NotificationMarkUnreadOutputSchema,
  NotificationPreferencesOutputSchema,
  ScheduleWriteReceiptSchema,
  ScheduleRescheduleReceiptSchema,
  ScheduleDeleteReceiptSchema,
} from '../contracts';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { writeToolDescriptors } from '../write-tool-descriptors';
import type { GatewayWritePort, GatewayWriteAuthority } from '../ports';
import type { ReadToolCall } from './register-read-tools';
export function registerWriteTools(
  server: Pick<McpServer, 'registerTool'>,
  writes: Partial<GatewayWritePort>,
  context: ExecutionContext,
  authority: GatewayWriteAuthority,
  call: ReadToolCall,
) {
  const d = writeToolDescriptors;
  const relationCreate = writes.relationCreate;
  const relationDelete = writes.relationDelete;
  if (relationCreate)
    server.registerTool('relation_create', d.relation_create.definition, (input) =>
      call('relation_create', d.relation_create.requiredScope, () =>
        relationCreate(input, context, authority),
      ),
    );
  if (relationDelete)
    server.registerTool('relation_delete', d.relation_delete.definition, (input) =>
      call('relation_delete', d.relation_delete.requiredScope, () =>
        relationDelete(input, context, authority),
      ),
    );
  const routineCreate = writes.routineCreate;
  const routineUpdate = writes.routineUpdate;
  const routineDelete = writes.routineDelete;
  const routinePause = writes.routinePause;
  const routineOverride = writes.routineOverride;
  if (routineCreate) {
    server.registerTool('routine_create', d.routine_create.definition, (input) =>
      call('routine_create', d.routine_create.requiredScope, () =>
        routineCreate(input, context, authority).then((result) =>
          GatewayRoutineReceiptSchema.parse(result),
        ),
      ),
    );
  }
  if (routineUpdate) {
    server.registerTool('routine_update', d.routine_update.definition, (input) =>
      call('routine_update', d.routine_update.requiredScope, () =>
        routineUpdate(input, context, authority).then((result) =>
          GatewayRoutineUpdateReceiptSchema.parse(result),
        ),
      ),
    );
  }
  if (routineDelete) {
    server.registerTool('routine_delete', d.routine_delete.definition, (input) =>
      call('routine_delete', d.routine_delete.requiredScope, () =>
        routineDelete(input, context, authority).then((result) =>
          GatewayRoutineDeleteReceiptSchema.parse(result),
        ),
      ),
    );
  }
  if (routinePause) {
    server.registerTool('routine_pause', d.routine_pause.definition, (input) =>
      call('routine_pause', d.routine_pause.requiredScope, () =>
        routinePause(input, context, authority).then((result) =>
          GatewayRoutineOverrideReceiptSchema.parse(result),
        ),
      ),
    );
  }
  if (routineOverride) {
    server.registerTool('routine_override', d.routine_override.definition, (input) =>
      call('routine_override', d.routine_override.requiredScope, () =>
        routineOverride(input, context, authority).then((result) =>
          GatewayRoutineOverrideReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const goalCreate = writes.goalCreate;
  if (goalCreate) {
    server.registerTool('goal_create', d.goal_create.definition, (input) =>
      call('goal_create', d.goal_create.requiredScope, () =>
        goalCreate(input, context, authority).then((result) =>
          GatewayGoalReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const goalUpdate = writes.goalUpdate;
  if (goalUpdate) {
    server.registerTool('goal_update', d.goal_update.definition, (input) =>
      call('goal_update', d.goal_update.requiredScope, () =>
        goalUpdate(input, context, authority).then((result) =>
          GatewayGoalReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const keyResultCreate = writes.keyResultCreate;
  if (keyResultCreate) {
    server.registerTool('goal_key_result_create', d.goal_key_result_create.definition, (input) =>
      call('goal_key_result_create', d.goal_key_result_create.requiredScope, () =>
        keyResultCreate(input, context, authority).then((result) =>
          GatewayGoalReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const keyResultUpdate = writes.keyResultUpdate;
  if (keyResultUpdate) {
    server.registerTool('goal_key_result_update', d.goal_key_result_update.definition, (input) =>
      call('goal_key_result_update', d.goal_key_result_update.requiredScope, () =>
        keyResultUpdate(input, context, authority).then((result) =>
          GatewayGoalReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const taskCreate = writes.taskCreate;
  if (taskCreate) {
    server.registerTool('task_plan_create', d.task_plan_create.definition, (input) =>
      call('task_plan_create', d.task_plan_create.requiredScope, () =>
        taskCreate(input, context, authority).then((result) =>
          GatewayTaskReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const taskUpdate = writes.taskUpdate;
  if (taskUpdate) {
    server.registerTool('task_plan_update', d.task_plan_update.definition, (input) =>
      call('task_plan_update', d.task_plan_update.requiredScope, () =>
        taskUpdate(input, context, authority).then((result) =>
          GatewayTaskReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const taskComplete = writes.taskComplete;
  if (taskComplete) {
    server.registerTool(
      'task_occurrence_complete',
      d.task_occurrence_complete.definition,
      (input) =>
        call('task_occurrence_complete', d.task_occurrence_complete.requiredScope, () =>
          taskComplete(input, context, authority).then((result) =>
            GatewayTaskReceiptSchema.parse(result),
          ),
        ),
    );
  }
  const markRead = writes.notificationMarkRead;
  if (markRead) {
    server.registerTool('notification_mark_read', d.notification_mark_read.definition, (input) =>
      call('notification_mark_read', d.notification_mark_read.requiredScope, () =>
        markRead(input, context, authority).then((result) =>
          NotificationMarkReadOutputSchema.parse(result),
        ),
      ),
    );
  }
  const markUnread = writes.notificationMarkUnread;
  if (markUnread) {
    server.registerTool(
      'notification_mark_unread',
      d.notification_mark_unread.definition,
      (input) =>
        call('notification_mark_unread', d.notification_mark_unread.requiredScope, () =>
          markUnread(input, context, authority).then((result) =>
            NotificationMarkUnreadOutputSchema.parse(result),
          ),
        ),
    );
  }
  const preferencesUpdate = writes.notificationPreferencesUpdate;
  if (preferencesUpdate) {
    server.registerTool(
      'notification_preferences_update',
      d.notification_preferences_update.definition,
      (input) =>
        call(
          'notification_preferences_update',
          d.notification_preferences_update.requiredScope,
          () =>
            preferencesUpdate(input, context, authority).then((result) =>
              NotificationPreferencesOutputSchema.parse(result),
            ),
        ),
    );
  }
  const scheduleCreate = writes.scheduleCreate;
  if (scheduleCreate) {
    server.registerTool('schedule_create', d.schedule_create.definition, (input) =>
      call('schedule_create', d.schedule_create.requiredScope, () =>
        scheduleCreate(input, context, authority).then((result) =>
          ScheduleWriteReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const scheduleUpdate = writes.scheduleUpdate;
  if (scheduleUpdate) {
    server.registerTool('schedule_update', d.schedule_update.definition, (input) =>
      call('schedule_update', d.schedule_update.requiredScope, () =>
        scheduleUpdate(input, context, authority).then((result) =>
          ScheduleWriteReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const scheduleReschedule = writes.scheduleReschedule;
  if (scheduleReschedule) {
    server.registerTool('schedule_reschedule', d.schedule_reschedule.definition, (input) =>
      call('schedule_reschedule', d.schedule_reschedule.requiredScope, () =>
        scheduleReschedule(input, context, authority).then((result) =>
          ScheduleRescheduleReceiptSchema.parse(result),
        ),
      ),
    );
  }
  const scheduleDelete = writes.scheduleDelete;
  if (scheduleDelete) {
    server.registerTool('schedule_delete', d.schedule_delete.definition, (input) =>
      call('schedule_delete', d.schedule_delete.requiredScope, () =>
        scheduleDelete(input, context, authority).then((result) =>
          ScheduleDeleteReceiptSchema.parse(result),
        ),
      ),
    );
  }
}
