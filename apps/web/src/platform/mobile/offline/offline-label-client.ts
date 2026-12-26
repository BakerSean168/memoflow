import {
  CreateLabelReqSchema,
  LabelColorSchema,
  ListLabelsReqSchema,
  type CreateLabelReq,
  type LabelClientDTO,
  type LabelClientPort,
  type LabelColor,
  type LabelDto,
  type ListLabelsReq,
} from '@memoflow/label-contracts';
import type { LabelService } from '@memoflow/label/mobile';
import {
  error,
  extractStructuredResultError,
  fail,
  ok,
  type Result,
} from '@memoflow/transport-contracts/result';

export interface UpdateLabelReq {
  readonly name?: string;
  readonly color?: LabelColor | null;
}

export interface OfflineLabelClient extends LabelClientPort {
  updateLabel(labelId: string, request: UpdateLabelReq): Promise<Result<LabelClientDTO>>;
  deleteLabel(labelId: string): Promise<Result<{ id: string }>>;
}

const SQLITE_UNIQUE_CONSTRAINT_CODES = new Set([
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
]);

function isUniqueConstraintError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && SQLITE_UNIQUE_CONSTRAINT_CODES.has(code);
}

function mapLabelError(cause: unknown): Result<never> {
  const structured = extractStructuredResultError(cause);
  if (structured) return fail(structured);
  if (cause instanceof TypeError) return error('VALIDATION_ERROR', cause.message);
  if (isUniqueConstraintError(cause)) {
    return error('CONFLICT', 'Label name already exists.');
  }
  return error('INTERNAL_ERROR', 'Label operation failed');
}

export interface OfflineLabelRuntimeHelpers {
  readonly normalizeLabelName: (name: string) => string;
  readonly validateLabelName: (name: string) => { name: string; normalizedName: string };
  readonly toLabelClientDTO: (label: LabelDto) => LabelClientDTO;
}

export function createOfflineLabelClient(
  service: LabelService,
  helpers: OfflineLabelRuntimeHelpers,
  getIdentityId: () => string,
  requestSync: () => void,
): OfflineLabelClient {
  const { normalizeLabelName, validateLabelName, toLabelClientDTO } = helpers;
  async function run<T>(call: (identityId: string) => Promise<Result<T>>): Promise<Result<T>> {
    const identity = getIdentityId();
    if (!identity.trim()) {
      return error('UNAUTHORIZED', 'No matching identity for offline Label access');
    }
    try {
      return await call(identity);
    } catch (cause) {
      return mapLabelError(cause);
    }
  }

  async function write<T>(call: (identityId: string) => Promise<Result<T>>): Promise<Result<T>> {
    const result = await run(call);
    if (result.ok) requestSync();
    return result;
  }

  return {
    listLabels(request: ListLabelsReq = {}) {
      return run(async (identityId) => {
        const parsed = ListLabelsReqSchema.safeParse(request);
        if (!parsed.success) {
          return error(
            'VALIDATION_ERROR',
            parsed.error.issues[0]?.message ?? 'Invalid label query',
          );
        }
        const labels = await service.list({ identityId, ...parsed.data });
        return ok(labels.map(toLabelClientDTO));
      });
    },

    createLabel(request: CreateLabelReq) {
      return write(async (identityId) => {
        const parsed = CreateLabelReqSchema.safeParse(request);
        if (!parsed.success) {
          return error('VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Invalid label');
        }
        const normalizedName = normalizeLabelName(parsed.data.name);
        const existing = await service.listAll(identityId);
        if (existing.some((label) => label.normalizedName === normalizedName)) {
          return error('CONFLICT', 'Label name already exists.');
        }
        const created = await service.create({
          identityId,
          name: parsed.data.name,
          color: parsed.data.color,
        });
        return ok(toLabelClientDTO(created));
      });
    },

    updateLabel(labelId: string, request: UpdateLabelReq) {
      return write(async (identityId) => {
        if (!labelId.trim()) {
          return error('VALIDATION_ERROR', 'Label id must not be empty.');
        }
        const validatedName =
          request.name === undefined ? undefined : validateLabelName(request.name);
        let color: LabelColor | null | undefined;
        if (request.color !== undefined) {
          if (request.color === null) {
            color = null;
          } else {
            const parsedColor = LabelColorSchema.safeParse(request.color);
            if (!parsedColor.success) {
              return error(
                'VALIDATION_ERROR',
                parsedColor.error.issues[0]?.message ?? 'Invalid label color',
              );
            }
            color = parsedColor.data;
          }
        }
        const existing = await service.listAll(identityId);
        const current = existing.find((label) => label.id === labelId);
        if (!current) {
          return error('NOT_FOUND', 'Label not found.');
        }
        if (
          validatedName &&
          existing.some(
            (label) =>
              label.id !== labelId && label.normalizedName === validatedName.normalizedName,
          )
        ) {
          return error('CONFLICT', 'Label name already exists.');
        }
        const updated = await service.update({
          identityId,
          labelId,
          ...(validatedName ? { name: validatedName.name } : {}),
          ...(color !== undefined ? { color } : {}),
        });
        return ok(toLabelClientDTO(updated));
      });
    },

    deleteLabel(labelId: string) {
      return write(async (identityId) => {
        if (!labelId.trim()) {
          return error('VALIDATION_ERROR', 'Label id must not be empty.');
        }
        const deleted = await service.delete({ identityId, labelId });
        if (!deleted) {
          return error('NOT_FOUND', 'Label not found.');
        }
        return ok({ id: labelId });
      });
    },
  };
}
