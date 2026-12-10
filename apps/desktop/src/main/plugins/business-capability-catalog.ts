import type {
  CapabilityAvailability,
  CapabilityDescriptor,
  CapabilityErrorCode,
  CapabilityId,
} from '@memoflow/plugin-contracts';

/** The host's public v1 subset. Schema references resolve in the owning contracts. */
export const BUSINESS_CAPABILITIES: readonly CapabilityDescriptor[] = [
  {
    id: 'memoflow.goal.read:selected',
    apiVersion: 1,
    owner: 'goal',
    kind: 'query',
    inputSchemaRef: 'goal-contracts/GoalId',
    outputSchemaRef: 'goal-contracts/GetGoalRes',
    effects: ['read'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.task.propose',
    apiVersion: 1,
    owner: 'task',
    kind: 'command',
    inputSchemaRef: 'task-contracts/CreateTaskPlanSchema',
    outputSchemaRef: 'task-contracts/CreateTaskPlanReq',
    effects: ['propose'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.knowledge.read:selected',
    apiVersion: 1,
    owner: 'knowledge',
    kind: 'query',
    inputSchemaRef: 'repository-contracts/ReadLocalVaultNoteReqSchema',
    outputSchemaRef: 'repository-contracts/KnowledgeNoteReadResSchema',
    effects: ['read'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.knowledge.write:report',
    apiVersion: 1,
    owner: 'knowledge',
    kind: 'command',
    inputSchemaRef: 'repository-contracts/KnowledgeReportSaveReqSchema',
    outputSchemaRef: 'repository-contracts/KnowledgeDocumentRefSchema',
    effects: ['write'],
    surfaces: ['desktop'],
    timeoutMs: 10000,
    idempotency: 'required',
  },
  {
    id: 'memoflow.context.read:own',
    apiVersion: 1,
    owner: 'context',
    kind: 'query',
    inputSchemaRef: 'ai/ContextReadOwnInput',
    outputSchemaRef: 'ai/ContextDocument',
    effects: ['read'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.context.write:own',
    apiVersion: 1,
    owner: 'context',
    kind: 'command',
    inputSchemaRef: 'ai/ContextWriteOwnInput',
    outputSchemaRef: 'ai/ContextDocument',
    effects: ['write'],
    surfaces: ['desktop'],
    timeoutMs: 10000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.relation.link:selected',
    apiVersion: 1,
    owner: 'relation',
    kind: 'command',
    inputSchemaRef: 'relation-contracts/CreateRelationReqSchema',
    outputSchemaRef: 'relation-contracts/RelationDTO',
    effects: ['write'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
  {
    id: 'memoflow.notification.emit:self',
    apiVersion: 1,
    owner: 'notification',
    kind: 'command',
    inputSchemaRef: 'notification-contracts/NotificationContentInputSchema',
    outputSchemaRef: 'reliable-messaging-contracts/BusinessOperationReceipt',
    effects: ['write'],
    surfaces: ['desktop'],
    timeoutMs: 5000,
    idempotency: 'none',
  },
];

/** Stable failure code for the public capability boundary. */
export class BusinessCapabilityError extends Error {
  constructor(
    readonly code: CapabilityErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Metadata and discovery only; business state remains in the owner ports. */
export class BusinessCapabilityCatalog {
  private readonly entries = new Map<CapabilityId, CapabilityDescriptor>();

  constructor(descriptors: readonly CapabilityDescriptor[] = BUSINESS_CAPABILITIES) {
    for (const descriptor of descriptors) {
      if (this.entries.has(descriptor.id)) {
        throw new BusinessCapabilityError('DUPLICATE_CAPABILITY', descriptor.id);
      }
      if (
        !descriptor.id.startsWith('memoflow.') &&
        !/^plugin\.[\w-]+\.[\w.-]+$/.test(descriptor.id)
      ) {
        throw new BusinessCapabilityError('INVALID_INPUT', descriptor.id);
      }
      this.entries.set(descriptor.id, Object.freeze({ ...descriptor }));
    }
  }

  list(owner?: string): readonly CapabilityDescriptor[] {
    return [...this.entries.values()].filter((entry) => !owner || entry.owner === owner);
  }

  get(id: CapabilityId): CapabilityDescriptor | undefined {
    return this.entries.get(id);
  }

  availability(id: CapabilityId, available: boolean, authorized: boolean): CapabilityAvailability {
    const supported = this.entries.has(id);
    return {
      supported,
      available: supported && available,
      authorized: supported && available && authorized,
    };
  }
}
