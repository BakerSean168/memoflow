import {
  createGatewayPermissionCheckpoint,
  PermissionPrismaRepository,
} from '@memoflow/ai/agent-gateway';
/**
 * API Server Runtime
 * API 服务运行时
 *
 * 使用 ApiBootstrapper 的白名单注册机制启动服务，
 * 每个模块实现 IApiModule 接口。
 *
 * 模块注册策略：
 * - 每个模块实现 IApiModule 接口
 * - 宿主（本文件 runtime 层）负责 feature 装配：各真实业务 owner 的 adapter/application
 *   由对应 runtime composer 组装，模块只注册 transport 与生命周期
 * - 故障模块：注释掉即可，不影响其他模块启动
 *
 * RefArch Phase 6: this module is imported dynamically from the preflight entry
 * (`main.ts`) AFTER the logger provider is initialized, so every module-level
 * `createLogger()` in this graph is provider-backed. `initializeLogger()` must
 * not be called again here.
 *
 * RefArch 阶段 6：本模块由 preflight 入口（`main.ts`）在 logger provider 初始化
 * 之后动态导入，因此本依赖图中所有模块级 `createLogger()` 都是 provider-backed。
 * 此处不得再次调用 `initializeLogger()`。
 */

// 环境配置必须最先加载（包含 dotenv 加载逻辑）
import {
  env,
  getCorsOrigins,
  getJwtConfig,
  getGithubOAuthConfig,
  getGithubAppConfig,
} from './shared/infrastructure/config/env.js';
import { createExternalAgentScopePolicy } from '@memoflow/agent-gateway';
import { createScopedPatService } from '@memoflow/cloud-auth/server';
import { createGoalPrismaPageQuery } from '@memoflow/goal';
import { bindGatewayWrites } from './modules/agent-gateway/write.port';
import { composeAgentGatewayModule } from './modules/agent-gateway/module';
import { createPilotAdmission } from './modules/agent-gateway/pilot-admission';
import { createApiRedisClient } from './shared/infrastructure/redis/create-redis-client';
import { createSettingPrismaTimeQuery } from '@memoflow/setting';
import { createTaskPrismaReadQueries } from '@memoflow/task';
import { bindTaskReadPort } from './modules/agent-gateway/task-read.port';
import { bindGoalReadPort } from './modules/agent-gateway/goal-read.port';
import { bindRelationReadPort } from './modules/agent-gateway/relation-read.port';
import { bindLabelReadPort } from './modules/agent-gateway/label-read.port.js';
import {
  bindNotificationMarkRead,
  bindNotificationMarkUnread,
  bindNotificationPreferencesUpdate,
  bindNotificationReadPort,
} from './modules/agent-gateway/notification.port';
import { bindScheduleWrites } from './modules/agent-gateway/schedule.port';
import {
  bindAgentArchiveReadPort,
  bindAssistantConversationReadPort,
} from './modules/agent-gateway/ai-read.port';
import { bindRoutineReadPort } from './modules/agent-gateway/routine-read.port';
import { getTrustedWebOrigins } from './shared/infrastructure/config/web-origin.js';
import {
  prisma,
  connectDatabase,
  disconnectDatabase,
  createExternalAgentAuditQuery,
  createExternalAgentAuditStore,
  type ExternalAgentAuditStore,
} from '@memoflow/database';
import { getStartupInfo } from './shared/infrastructure/config/logger.config';
import { createLogger } from '@memoflow/utils/logger';
import { createAccountPrismaActiveQuery } from '@memoflow/account';
import { createGatewayAudit, createGatewayDiagnostics } from './modules/agent-gateway/audit';
import { createRuntimeOwnership } from '@memoflow/shared-primitives';
import { ApiBootstrapper } from './bootstrap';
import type { TraceRuntime } from './shared/infrastructure/observability/trace-runtime';
import { ensurePowerSyncPublication } from './shared/infrastructure/database/ensure-powersync-publication.js';

// === 模块导入 ===
// 新模块（来自独立包，完全自治）
import { composeAccount } from './runtime/compose-account';
import { composeNotification } from './runtime/compose-notification';
import { createGoalReminderCloudFence } from './runtime/goal-reminder-cutover';
import { createGoalReminderConsumptionUpload } from './runtime/goal-reminder-consumption-upload';
import { createTaskReminderCloudFence } from './runtime/task-reminder-cutover';
import { createTaskReminderConsumptionUpload } from './runtime/task-reminder-consumption-upload';
import { composeRoutine } from './runtime/compose-routine';
import { composeRepository } from './runtime/compose-repository';
import { composeSchedule } from './runtime/compose-schedule';
import { composeSetting } from './runtime/compose-setting';
import { composeDataPortability } from './runtime/compose-data-portability';
import { composeAI } from './runtime/compose-ai';
import {
  AccountClosedWorker,
  PrismaAccountClosureOperationRepository,
  createCloudAccountProvisioner,
} from '@memoflow/account';
import {
  isRetiredRoutineReminderRequest,
  RoutineAccountClosedConsumer,
} from '@memoflow/routine/server';
import { registerRoutineNotificationOwnerCommands } from '@memoflow/routine';
import { NotificationAccountClosedConsumer } from '@memoflow/notification/server';
import { RepositoryAccountClosedConsumer } from '@memoflow/repository/server';
import {
  createCloudAuth,
  createCloudAuthEmailDelivery,
  createCloudAuthEmailLinkCapture,
} from '@memoflow/cloud-auth/server';
import { composeGoal } from './runtime/compose-goal';
import { PrismaTaskBindingReadPort } from '@memoflow/task';
import { createGoalTaskProgressPrismaHandler, GoalWorkspaceQueryService } from '@memoflow/goal';
import { createGoalPrismaReminderFireHandler } from '@memoflow/goal/schedule-execution';
import { createGoalPrismaScheduleProjectionSource } from '@memoflow/goal/schedule-projection';
import { resolveRepositoryStorageBaseDir } from '@memoflow/repository';
import { createSchedulePrismaRepositories } from '@memoflow/schedule';
import { createSchedulerPrismaRepositories } from '@memoflow/scheduler';
import { createScheduleOrchestrationModule } from '@memoflow/schedule-orchestration';
import { createTaskReminderScheduledHandlerRegistration } from '@memoflow/task/schedule-execution';
import { ok } from '@memoflow/transport-contracts/result';
import { toGoalReference, toKeyResultReference } from '@memoflow/goal-contracts';
import { TaskWorkspaceQueryService } from '@memoflow/task';
import { GetTaskDashboardUseCase } from '@memoflow/task/analytics';
import { createTaskPrismaScheduleProjectionSource } from '@memoflow/task/schedule-projection';
import { composeTask } from './runtime/compose-task';
import { composeTaskWorkspaceApiModule } from './modules/task/task-workspace.module.js';
import { composeRoutineApiModule } from './modules/routine/module.js';
import { createRoutineScheduleChangedNotifier } from '@memoflow/routine/routine-runtime';
// 基础设施模块（直接在 API 内部定义）
import { composePowerSyncApiModule } from './modules/powersync/module.js';
import { composeLabelApiModule } from './modules/label/module.js';
import {
  LabelService,
  PrismaLabelRepository,
  createLabelPortableCapability,
} from '@memoflow/label';
import {
  RelationService,
  GoalKnowledgeService,
  TaskKnowledgeService,
  PrismaRelationRepository,
  PrismaGoalRelationCleanupCapability,
} from '@memoflow/relation';
import { composeGoalKnowledgeApiModule } from './modules/relation/module.js';
import { composeGoalWorkspaceApiModule } from './modules/goal/goal-workspace.module.js';
import { createSystemClock } from '@memoflow/time';
import { RepositoryKnowledgeCloudDataPurgerAdapter } from './modules/ai/repository-knowledge-cloud-data-purger.adapter';
import { createCronScheduler } from './shared/infrastructure/cron/index.js';
import type { CronSchedulerManager } from './shared/infrastructure/cron/index.js';

const logger = createLogger('API');

let bootstrapper: ApiBootstrapper | null = null;
let scheduler: CronSchedulerManager | null = null;
let traceRuntime: TraceRuntime | null = null;
let auditStore: ExternalAgentAuditStore | null = null;
const repositoryStorageBaseDir = resolveRepositoryStorageBaseDir();

async function bootstrap(): Promise<void> {
  // R0-1：runtime ownership —— 明确"哪个宿主在运行、当前进程是谁"，
  // 为双宿主对账与 R3 的 scheduler 单宿主租约打底。
  const ownership = createRuntimeOwnership('cloud-api', undefined, () => new Date());
  logger.info('[runtime-ownership] API host ownership', {
    ...ownership,
    nodeEnv: env.NODE_ENV,
    port: env.API_PORT,
  });

  logger.info('Starting MemoFlow API server...', {
    ...getStartupInfo(),
    port: env.API_PORT,
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
  });

  // 1. 数据库连接
  let databaseConnected = false;
  try {
    await connectDatabase();
    databaseConnected = true;
    logger.info('Database connected successfully');
  } catch (dbError) {
    logger.warn('Database connection failed, starting in limited mode', dbError);
  }

  if (databaseConnected) {
    logger.info('Ensuring PowerSync publication exists');
    await ensurePowerSyncPublication();
  }

  const jwtConfig = getJwtConfig();
  const githubOAuthConfig = getGithubOAuthConfig();
  const baseEmailDelivery = createCloudAuthEmailDelivery();
  const testEmailLinks = env.LOCAL_VALIDATION
    ? createCloudAuthEmailLinkCapture(baseEmailDelivery)
    : undefined;
  const closureRepo = new PrismaAccountClosureOperationRepository(prisma);
  const accountActiveChecker = async (identityId: string) =>
    (await closureRepo.findActiveByIdentityId(identityId)) !== null;
  // Audit keeps the synchronous structured log and appends a durable, queryable
  // copy through a bounded batch writer; request paths never await PostgreSQL.
  // Created before Cloud Auth so consent/revocation facts can share the sink.
  auditStore = createExternalAgentAuditStore(prisma, {
    onDrop: (count) => logger.warn('External agent audit rows dropped', { count }),
  });
  const externalAgentAudit = createGatewayAudit(createLogger('ExternalAgentAudit'), auditStore);
  const scopePolicy = createExternalAgentScopePolicy({
    writeEnabled: env.EAG_WRITE_ENABLED,
    routineWriteEnabled: env.EAG_ROUTINE_WRITE_ENABLED,
    oauthWriteEnabled: env.EAG_OAUTH_ENABLED && env.EAG_OAUTH_WRITE_ENABLED,
  });
  const cloudAuth = createCloudAuth({
    externalAgents: env.EAG_OAUTH_ENABLED
      ? {
          resource: env.EAG_AUDIENCE!,
          webOrigin: env.MEMOFLOW_WEB_URL!,
          allowedClientIds: env.EAG_OAUTH_CLIENT_IDS,
          accountIsActive: createAccountPrismaActiveQuery(prisma),
          readQuotaPerMinute: env.EAG_RATE_LIMIT_CREDENTIAL_PER_MIN,
          scopePolicy,
          audit: externalAgentAudit,
          requireEmailVerified: env.AUTH_REQUIRE_EMAIL_VERIFICATION,
        }
      : undefined,
    database: prisma,
    secret: jwtConfig.secret,
    baseUrl:
      env.AUTH_BASE_URL ??
      `http://${env.API_HOST === '0.0.0.0' ? 'localhost' : env.API_HOST}:${env.API_PORT}/api/auth`,
    deviceVerificationUrl: new URL(
      '/auth/device',
      env.MEMOFLOW_WEB_URL ?? 'http://localhost:5173',
    ).toString(),
    trustedOrigins: getTrustedWebOrigins(
      env.CORS_ORIGIN.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
      env.MEMOFLOW_WEB_URL,
    ),
    github: githubOAuthConfig ?? undefined,
    userProvisioner: createCloudAccountProvisioner(prisma, createSystemClock()),
    emailDelivery: testEmailLinks?.delivery ?? baseEmailDelivery,
    closureChecker: accountActiveChecker,
    requireEmailVerification: env.AUTH_REQUIRE_EMAIL_VERIFICATION,
    rateLimit: env.LOCAL_VALIDATION
      ? {
          enabled: true,
          customRules: {
            // Better Auth's glob treats `*` as one path segment; `/**` is
            // required to override nested endpoints such as `/sign-in/email`.
            '/**': { window: 10, max: 100 },
          },
        }
      : undefined,
  });

  // 2. 白名单注册 & 启动
  bootstrapper = new ApiBootstrapper(
    prisma,
    cloudAuth,
    testEmailLinks,
    traceRuntime?.trace,
    {
      github: Boolean(githubOAuthConfig),
    },
    env.API_TRUST_PROXY_HOPS,
    externalAgentAudit,
    env.AUTH_REQUIRE_EMAIL_VERIFICATION,
  );

  // Step C：宿主 runtime 负责 feature 装配。所有 remaining 模块（account /
  // notification / reminder / repository / schedule / setting / data-portability）
  // 都通过 runtime composer 组装成已绑定实例的 module handle，再按原注册顺序注册。
  const settingApiModule = composeSetting({ db: prisma });
  const accountApiModule = composeAccount({
    db: prisma,
    cloudAuth,
    clock: createSystemClock(),
    userTimeContextPort: settingApiModule.userTimeContextPort,
  });
  const taskReminderFence = createTaskReminderCloudFence(prisma);
  const goalReminderFence = createGoalReminderCloudFence(prisma);
  const notificationApiModule = composeNotification({
    runRequestedMaterialization: (envelope, materialize) => {
      // Routine reminders are desktop-local; queued legacy Routine requests are
      // retired instead of becoming cloud Facts. Task and Goal keep their fences.
      if (isRetiredRoutineReminderRequest(envelope)) return Promise.resolve();
      return taskReminderFence.runRequestedMaterialization(envelope, () =>
        goalReminderFence.runRequestedMaterialization(envelope, materialize),
      );
    },
    db: prisma,
    closureChecker: accountActiveChecker,
    userTimeContextPort: settingApiModule.userTimeContextPort,
    channelCapabilities: [
      {
        channelType: 'InApp',
        status: 'available',
        requiredInProduction: true,
      },
    ],
  });
  const routineComposed = composeRoutine({
    db: prisma,
    onRoutineDeleted: ({ identityId }) =>
      notificationApiModule.inbox.withdrawOrphanedNotifications(identityId),
  });
  registerRoutineNotificationOwnerCommands(
    notificationApiModule.ownerCommandRegistry,
    routineComposed.routineCommandPort,
    routineComposed.notificationAttentionReader,
  );
  const routineApiModule = composeRoutineApiModule({
    commandPort: routineComposed.routineCommandPort,
    queryPort: routineComposed.routineQueryPort,
  });
  const repositoryApiModule = composeRepository({
    db: prisma,
    storageBaseDir: repositoryStorageBaseDir,
    closureChecker: accountActiveChecker,
    githubApp: getGithubAppConfig() ?? undefined,
    knowledgeRepositoryCloudDataPurger: new RepositoryKnowledgeCloudDataPurgerAdapter(prisma),
  });
  const labelService = new LabelService(new PrismaLabelRepository(prisma), {
    clock: createSystemClock(),
  });
  // CLEAN-6304: Calendar and Temporal Engine own separate repository sets.
  // Orchestration shares canonical ScheduledInvocation persistence through the neutral
  // SchedulingPort; Calendar receives only the Scheduler lease coordinator.
  const calendarRepositorySet = createSchedulePrismaRepositories(prisma);
  const schedulerRepositorySet = createSchedulerPrismaRepositories(prisma);
  // Routine cloud generation is retired (routine-local slice 6): the cloud keeps
  // storing definitions and completion facts but no longer projects, repairs,
  // materializes or delivers Routine reminders. Task and Goal keep independent cloud fences.
  const scheduleOrchestrationModule = createScheduleOrchestrationModule({
    scheduler: {
      invocationRepository: schedulerRepositorySet.scheduledInvocationRepository,
    },
    taskProjection: {
      scopeCloudReconcile: taskReminderFence.scopeCloudReconcile,
      source: taskReminderFence.scopeCloudProjection(
        createTaskPrismaScheduleProjectionSource(prisma, settingApiModule.userTimeContextPort),
      ),
    },
    goalProjection: {
      scopeCloudReconcile: goalReminderFence.scopeCloudReconcile,
      source: goalReminderFence.scopeCloudProjection(
        createGoalPrismaScheduleProjectionSource(prisma, settingApiModule.userTimeContextPort),
      ),
    },
  });
  scheduleOrchestrationModule.handlerRegistry.register(
    createGoalPrismaReminderFireHandler(
      prisma,
      notificationApiModule.requestedWriter,
      goalReminderFence.runCloudReminder,
    ),
  );
  const scheduleApiModule = composeSchedule({
    calendarRepositories: calendarRepositorySet,
    schedulerRepositories: schedulerRepositorySet,
    handlerRegistry: scheduleOrchestrationModule.handlerRegistry,
  });
  const taskComposed = composeTask({
    db: prisma,
    runtimeContributions: scheduleOrchestrationModule.projectionRuntime,
    goalProgressHandler: createGoalTaskProgressPrismaHandler(prisma),
    userTimeContextPort: settingApiModule.userTimeContextPort,
    onTaskDeleted: ({ identityId }) =>
      notificationApiModule.inbox.withdrawOrphanedNotifications(identityId),
    goalReadPort: {
      getKeyResultMeasurementContext: (goalId, keyResultId, identityId) =>
        goalComposed.applicationPort.getKeyResultMeasurementContext(
          goalId,
          keyResultId,
          identityId,
        ),
    },
  });
  notificationApiModule.ownerCommandRegistry.registerAttentionReader(
    'task.reminder',
    taskComposed.notificationAttentionReader,
  );
  const taskDashboardUseCase = new GetTaskDashboardUseCase(
    taskComposed.taskPlanRepository,
    taskComposed.taskOccurrenceRepository,
    settingApiModule.userTimeContextPort,
  );
  const taskDashboardReadPort = {
    getDashboard: async (identityId: string) => {
      const result = await taskDashboardUseCase.execute(identityId);
      return result.ok ? result.data : undefined;
    },
  };
  // Register the Task reminder fire handler so scheduled `task.reminder` work
  // (e.g. a one-time task + relative reminder) is executed by the registry-based
  // canonical handler registry owned by schedule orchestration.
  scheduleOrchestrationModule.handlerRegistry.register(
    createTaskReminderScheduledHandlerRegistration({
      taskOccurrenceRepository: taskComposed.taskOccurrenceRepository,
      taskPlanRepository: taskComposed.taskPlanRepository,
      notificationRequestedWriter: notificationApiModule.repositories.requestedWriter,
      runCloudReminder: taskReminderFence.runCloudReminder,
    }),
  );
  const taskGoalContextReadPort = new PrismaTaskBindingReadPort(
    prisma,
    settingApiModule.userTimeContextPort,
  );
  const relationRepository = new PrismaRelationRepository(prisma);
  const relationService = new RelationService(relationRepository);
  const goalKnowledgeService = new GoalKnowledgeService(
    relationRepository,
    repositoryApiModule.knowledgeDocumentRefResolver,
  );
  const taskKnowledgeService = new TaskKnowledgeService(relationRepository);
  const goalComposed = composeGoal({
    db: prisma,
    taskBindingReadPort: taskGoalContextReadPort,
    userTimeContextPort: settingApiModule.userTimeContextPort,
    relationCleanupFactory: (tx) => new PrismaGoalRelationCleanupCapability(tx),
    onGoalDeleted: ({ identityId }) =>
      notificationApiModule.inbox.withdrawOrphanedNotifications(identityId),
  });
  notificationApiModule.ownerCommandRegistry.registerAttentionReader(
    'goal.reminder',
    goalComposed.notificationAttentionReader,
  );

  const goalWorkspaceService = new GoalWorkspaceQueryService({
    goalRepository: goalComposed.repositories.goalRepository,
    goalRecordRepository: goalComposed.repositories.goalRecordRepository,
    taskContextReadPort: taskGoalContextReadPort,
    knowledgeRelationReadPort: goalKnowledgeService,
    knowledgeContextReadPort: repositoryApiModule.knowledgeDocumentWorkspaceResolver,
  });
  const aiComposed = composeAI({
    db: prisma,
    repositoryApiPort: repositoryApiModule.getApplicationPort(),
    repositoryStorageBaseDir,
    goalApplicationPort: goalComposed.applicationPort,
    taskApplicationPort: taskComposed.applicationPort,
    taskDashboardReadPort,
    goalKnowledgeService,
    knowledgeDocumentRefResolver: repositoryApiModule.knowledgeDocumentRefResolver,
    routineCommandPort: routineComposed.routineCommandPort,
    scheduleEventApi: scheduleApiModule.eventApi,
    notificationInbox: notificationApiModule.inbox,
    scheduleRepository: scheduleApiModule.repositories.scheduleRepository,
    userTimeContextPort: settingApiModule.userTimeContextPort,
    labelService,
    workspaceEventsDatabase: env.DATABASE_URL ? { connectionString: env.DATABASE_URL } : undefined,
  });
  const dataPortabilityApiModule = composeDataPortability({
    db: prisma,
    reconcileImportedProfile: scheduleOrchestrationModule.reconcileImportedProfile,
    portableCapabilities: [
      accountApiModule.portableCapability,
      settingApiModule.portableCapability,
      notificationApiModule.module.portableCapability,
      routineComposed.portableCapability,
      scheduleApiModule.portableCapability,
      notificationApiModule.portableFactCapability,
      createLabelPortableCapability(labelService),
      goalComposed.portableCapability,
      taskComposed.portableCapability,
      aiComposed.portableCapability,
    ],
  });
  // App-local infrastructure modules: DB-backed dependencies are bound by the
  // runtime composer/factory closure BEFORE registration; register() only
  // mounts routes against the transport-only context.
  const powerSyncApiModule = composePowerSyncApiModule({
    db: prisma,
    onRoutineScheduleChanged: createRoutineScheduleChangedNotifier(),
    onGoalReminderConsumption: createGoalReminderConsumptionUpload(
      notificationApiModule.requestedWriter,
    ),
    onTaskReminderConsumption: createTaskReminderConsumptionUpload(
      notificationApiModule.requestedWriter,
    ),
  });
  const labelApiModule = composeLabelApiModule({ service: labelService });
  // oxfmt-ignore: ownership governance audit requires this canonical composition token.
  const goalKnowledgeApiModule = composeGoalKnowledgeApiModule({ service: goalKnowledgeService });
  // oxfmt-ignore: ownership governance audit requires this canonical composition token.
  const goalWorkspaceApiModule = composeGoalWorkspaceApiModule({ port: goalWorkspaceService });
  const taskWorkspaceService = new TaskWorkspaceQueryService({
    taskPlanRepository: taskComposed.taskPlanRepository,
    taskOccurrenceRepository: taskComposed.taskOccurrenceRepository,
    userTimeContextPort: settingApiModule.userTimeContextPort,
    goalReadPort: {
      getGoalReference: async (goalId, keyResultId, identityId) => {
        const goal = await goalComposed.applicationPort.getGoal(goalId, identityId, true);
        if (!goal.ok) return goal;
        const boundKeyResult = keyResultId
          ? (goal.data.keyResults?.find((item) => String(item.id) === keyResultId) ?? null)
          : null;
        return ok({
          goal: toGoalReference(goal.data),
          keyResult: boundKeyResult ? toKeyResultReference(boundKeyResult) : null,
        });
      },
    },
    knowledgeRelationReadPort: taskKnowledgeService,
    knowledgeContextReadPort: repositoryApiModule.knowledgeDocumentWorkspaceResolver,
  });
  const taskWorkspaceApiModule = composeTaskWorkspaceApiModule(taskWorkspaceService);
  const goalPageQuery = createGoalPrismaPageQuery(prisma);
  const agentGatewayModule = composeAgentGatewayModule({
    toolCheckpoint: createGatewayPermissionCheckpoint(new PermissionPrismaRepository(prisma)),
    admission: createPilotAdmission(createApiRedisClient({ fresh: true, commandTimeout: 5000 }), {
      ipPerMinute: env.EAG_RATE_LIMIT_IP_PER_MIN,
      ownerPerMinute: env.EAG_RATE_LIMIT_OWNER_PER_MIN,
    }),
    enabled: env.EAG_READ_PILOT_ENABLED,
    writes:
      scopePolicy.patWriteScopes.length > 0
        ? {
            ...bindGatewayWrites(prisma, settingApiModule.userTimeContextPort, {
              routineWriteEnabled: scopePolicy.patWriteScopes.includes('routines:write'),
              oauthWriteEnabled: scopePolicy.oauthWriteScopes.length > 0,
            }),
            notificationMarkRead: bindNotificationMarkRead(notificationApiModule.inbox),
            notificationMarkUnread: bindNotificationMarkUnread(notificationApiModule.inbox),
            notificationPreferencesUpdate: bindNotificationPreferencesUpdate(
              notificationApiModule.inbox,
            ),
            ...bindScheduleWrites(scheduleApiModule.eventApi),
          }
        : undefined,
    scopePolicy,
    audience: env.EAG_AUDIENCE ?? 'http://localhost:3000/mcp',
    cursorSecret: env.EAG_CURSOR_SECRET ?? '',
    oauth: cloudAuth.externalAgents,
    trustedOrigins: getTrustedWebOrigins(getCorsOrigins(), env.MEMOFLOW_WEB_URL),
    pats: createScopedPatService({
      scopePolicy,
      database: prisma,
      audience: env.EAG_AUDIENCE ?? 'http://localhost:3000/mcp',
      accountIsActive: createAccountPrismaActiveQuery(prisma),
      readQuotaPerMinute: env.EAG_RATE_LIMIT_CREDENTIAL_PER_MIN,
    }),
    goals: bindGoalReadPort(goalPageQuery),
    tasks: env.EAG_TASK_READ_ENABLED
      ? bindTaskReadPort(createTaskPrismaReadQueries(prisma, createSettingPrismaTimeQuery(prisma)))
      : undefined,
    relations: bindRelationReadPort({
      relationService,
      goalKnowledgeService,
      goals: bindGoalReadPort(goalPageQuery),
      tasks: env.EAG_TASK_READ_ENABLED
        ? bindTaskReadPort(
            createTaskPrismaReadQueries(prisma, createSettingPrismaTimeQuery(prisma)),
          )
        : undefined,
      knowledge: repositoryApiModule.knowledgeDocumentRefResolver,
    }),
    labels: bindLabelReadPort(labelService),
    notifications: bindNotificationReadPort(notificationApiModule.inbox),
    assistantConversation: bindAssistantConversationReadPort(
      aiComposed.assistantConversationExternal,
    ),
    agents: bindAgentArchiveReadPort(aiComposed.agentInstanceRead),
    routines: bindRoutineReadPort(routineComposed.routineQueryPort),
    audit: externalAgentAudit,
    auditQuery: createExternalAgentAuditQuery(prisma),
    diagnose: createGatewayDiagnostics(createLogger('ExternalAgentDiagnostics')),
  });
  const app = await bootstrapper
    // === 核心：白名单注册 ===
    .register(agentGatewayModule)
    .register(accountApiModule.module) // ✅ 账户模块 (runtime composer)
    .register(notificationApiModule.module) // ✅ 通知模块 (runtime composer)
    .register(routineApiModule) // ✅ Routine vNext configuration transport
    .register(repositoryApiModule) // ✅ 仓库模块 (runtime composer)
    .register(scheduleApiModule.calendarModule) // ✅ Calendar/Planner
    .register(scheduleApiModule.schedulerModule) // ✅ Temporal Engine diagnostics/runtime
    .register(settingApiModule) // ✅ 设置模块 (runtime composer)
    .register(taskComposed.module) // ✅ 任务模块
    .register(taskWorkspaceApiModule) // ✅ Task Workspace read composition
    .register(aiComposed.module) // ✅ AI 模块 (runtime composer)
    .register(goalComposed.module) // ✅ 目标模块
    .register(goalWorkspaceApiModule) // ✅ Goal Workspace read composition
    .register(labelApiModule) // ✅ 共享标签目录
    .register(goalKnowledgeApiModule) // ✅ Shared Relation / Goal Knowledge
    .register(dataPortabilityApiModule.module) // ✅ 数据导入导出模块 (runtime composer)
    .register(powerSyncApiModule) // ✅ PowerSync 同步模块
    .init();

  // 3. 启动监听
  app.listen(env.API_PORT, env.API_HOST, () => {
    logger.info(`✅ API server listening on http://${env.API_HOST}:${env.API_PORT}`);
  });

  // 5. 注册并启动 Cron Jobs
  scheduler = createCronScheduler({
    cleanupExpiredDeviceCodes: () => cloudAuth.cleanupExpiredDeviceCodes(),
    processAccountClosedOutbox: () =>
      new AccountClosedWorker(prisma, {
        routineConsumer: new RoutineAccountClosedConsumer(prisma),
        notificationConsumer: new NotificationAccountClosedConsumer(prisma),
        repositoryConsumer: new RepositoryAccountClosedConsumer(prisma),
      }).processPendingMessages(),
  });
  scheduler.start();
}

/**
 * Runs the API server: executes bootstrap and, on failure, logs the fatal error
 * and exits with a non-zero code (supervisor/process manager restarts it).
 *
 * 运行 API 服务器：执行 bootstrap；失败时记录 fatal error 并以非零码退出
 * （由 supervisor/进程管理器负责重启）。
 *
 * @param trace - The initialized trace runtime (noop when OTel is disabled).
 * @returns A promise that resolves once bootstrap and listeners are up.
 */
export async function runServer(trace: TraceRuntime): Promise<void> {
  traceRuntime = trace;
  try {
    await bootstrap();
  } catch (err) {
    logger.error('❌ Fatal Error during bootstrap:', err);
    process.exit(1);
  }
}

// === 优雅关闭 ===
// Shutdown must run exactly once: overlapping signals or an uncaughtException
// storm (historically EPIPE from a broken stdio pipe, #505) re-entered
// `bootstrapper.destroy()` concurrently and hung the process mid-shutdown,
// leaving a half-destroyed zombie serving traffic.
let shutdownStarted = false;
async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  logger.info(`Received ${signal}, shutting down gracefully...`);

  scheduler?.stop();

  if (bootstrapper) {
    await bootstrapper.destroy();
  }

  // Flush queued audit rows before the pool closes; batches are bounded so this
  // cannot delay shutdown beyond the store's timeout.
  await auditStore?.close();
  auditStore = null;

  await disconnectDatabase();
  logger.info('Database disconnected');

  // Shutdown order: stop accepting/workers -> module destroy -> DB disconnect
  // -> trace forceFlush/shutdown -> process exit.
  await traceRuntime?.shutdown();

  process.exit(exitCode);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// === 进程级异常兜底 ===
// 防止未处理的 Promise 拒绝直接终止 API 进程（Node 22 默认行为），
// 与 Electron main 的 runtime-init 保持一致的可观测性。
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection in API process', reason);
});

// 未捕获异常后进程状态不可信（资源泄漏、全局状态半更新、不变量被破坏），
// 记录后走优雅关闭并以非零码退出，交由 supervisor / 编排层重启，
// 而不是带着损坏状态继续服务请求。
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception in API process, shutting down', error);
  void gracefulShutdown('uncaughtException', 1).catch(() => process.exit(1));
});
