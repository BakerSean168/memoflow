import type {
  ContextDocument,
  ContextFilter,
  ContextLayer,
  PlatformContextService,
} from '@memoflow/ai';
import { BusinessCapabilityError } from './business-capability-catalog';

/** Host-owned dataset ownership; a plugin can never widen it through a request. */
export interface ContextCapabilityOwner {
  readonly pluginId: string;
  /** Dataset ids declared by this plugin's manifest `context.datasets[]`. */
  readonly datasetIds: Pick<ReadonlySet<string>, 'has'>;
}

export interface ContextReadOwnInput {
  datasetId: string;
  objectType?: string;
  layer?: ContextLayer;
}

/**
 * Flattened bodysense document input. `summary` maps to the stored Markdown
 * body and `revision` is the base revision the caller read (null for a new
 * document), so the existing service owns conflict detection.
 */
export interface ContextWriteOwnInput {
  datasetId: string;
  objectType: string;
  objectId: string;
  revision: string | null;
  status: string;
  sourceRef: string;
  observedAt: string;
  layer: ContextLayer;
  summary: string;
}

function contextServiceErrorCode(error: unknown): 'CONFLICT' | 'INVALID_PATH' | null {
  if (!(error instanceof Error) || error.name !== 'ContextServiceError') return null;
  const code = (error as { code?: unknown }).code;
  return code === 'CONFLICT' || code === 'INVALID_PATH' ? code : null;
}

const WRITABLE_OBJECT_TYPES = new Set(['assessment', 'training_plan']);
const REQUIRED_STATUS = 'user_confirmed';
const LAYERS = new Set<ContextLayer>(['daily', 'digest']);

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value)
    throw new BusinessCapabilityError('INVALID_INPUT', field);
  return value;
}

/**
 * Binds the shared Markdown context service to one plugin's own datasets.
 * Only policy the owner cannot express elsewhere lives here (dataset
 * ownership, writable object types, status, layer); storage, revision hashes,
 * conflicts and chunk indexing stay in `MarkdownContextService.write`.
 */
export function createContextCapabilityFacade(
  service: PlatformContextService,
  owner: ContextCapabilityOwner,
) {
  function ownedDataset(value: unknown): string {
    const datasetId = requireString(value, 'datasetId');
    if (!owner.datasetIds.has(datasetId))
      throw new BusinessCapabilityError(
        'NOT_AUTHORIZED',
        `Dataset is not owned by ${owner.pluginId}`,
      );
    return datasetId;
  }

  return Object.freeze({
    async readOwn(input: ContextReadOwnInput): Promise<ContextDocument[]> {
      const filter: ContextFilter = { datasetId: ownedDataset(input?.datasetId) };
      if (input.objectType !== undefined) {
        filter.objectType = requireString(input.objectType, 'objectType');
      }
      if (input.layer !== undefined) {
        if (!LAYERS.has(input.layer)) throw new BusinessCapabilityError('INVALID_INPUT', 'layer');
        filter.layer = input.layer;
      }
      // Reuses the service's dataset-scoped listing; never reads files directly.
      return service.list(filter);
    },

    async writeOwn(input: ContextWriteOwnInput): Promise<ContextDocument> {
      const datasetId = ownedDataset(input?.datasetId);
      const objectType = requireString(input.objectType, 'objectType');
      if (!WRITABLE_OBJECT_TYPES.has(objectType))
        throw new BusinessCapabilityError('INVALID_INPUT', 'objectType');
      const objectId = requireString(input.objectId, 'objectId');
      if (input.status !== REQUIRED_STATUS)
        throw new BusinessCapabilityError('INVALID_INPUT', 'status');
      if (!LAYERS.has(input.layer)) throw new BusinessCapabilityError('INVALID_INPUT', 'layer');
      const sourceRef = requireString(input.sourceRef, 'sourceRef');
      const observedAt = requireString(input.observedAt, 'observedAt');
      const summary = requireString(input.summary, 'summary');
      if (input.revision !== null && (typeof input.revision !== 'string' || !input.revision))
        throw new BusinessCapabilityError('INVALID_INPUT', 'revision');

      try {
        return await service.write({
          document: {
            datasetId,
            objectType,
            objectId,
            layer: input.layer,
            status: input.status,
            sourceRef,
            observedAt,
            content: summary,
          },
          expectedRevision: input.revision,
        });
      } catch (error) {
        if (contextServiceErrorCode(error) === 'CONFLICT')
          throw new BusinessCapabilityError('CONFLICT', 'Context revision is stale');
        if (contextServiceErrorCode(error) === 'INVALID_PATH')
          throw new BusinessCapabilityError('INVALID_INPUT', 'Context path is invalid');
        throw new BusinessCapabilityError('INTERNAL', 'Context write failed');
      }
    },
  });
}
