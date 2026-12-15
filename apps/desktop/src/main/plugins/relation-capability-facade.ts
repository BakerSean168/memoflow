import type { RelationService } from '@memoflow/relation';
import {
  CreateRelationReqSchema,
  type CreateRelationReq,
  type RelationDTO,
} from '@memoflow/relation-contracts';
import { BusinessCapabilityError } from './business-capability-catalog';

/**
 * Host-owned ownership for one plugin generation. The plugin can only link a
 * Goal it has selected to an external object inside its own declared datasets.
 */
export interface RelationCapabilityOwner {
  readonly pluginId: string;
  readonly identityId: string;
  /** Goals the host has selected for this plugin; a request cannot widen it. */
  readonly selectedGoalIds: ReadonlySet<string>;
  /** Dataset ids declared by this plugin's manifest `context.datasets[]`. */
  readonly datasetIds: Pick<ReadonlySet<string>, 'has'>;
}

/** The only external object type the write closure links today. */
const ASSESSMENT_OBJECT_TYPE = 'assessment';

/**
 * Binds the shared RelationService to the plugin's own selection and datasets.
 * The facade only decides the link shape and ownership; edge identity,
 * conflict/de-duplication semantics and persistence stay in RelationService.
 */
export function createRelationCapabilityFacade(
  service: Pick<RelationService, 'add'>,
  owner: RelationCapabilityOwner,
) {
  return Object.freeze({
    async linkSelected(input: CreateRelationReq): Promise<RelationDTO> {
      const parsed = CreateRelationReqSchema.safeParse(input);
      if (!parsed.success) throw new BusinessCapabilityError('INVALID_INPUT', parsed.error.message);

      const { subject, object } = parsed.data;
      // Exactly one side is the selected Goal and the other is the caller's
      // own external assessment. Every other pair (note/note, task, metric,
      // injury, training_plan, both goals, both external) is rejected here so
      // a plugin cannot fabricate host identities or write-closure objects.
      let goalId: string;
      let external: { pluginId: string; datasetId: string; objectType: string };
      if (subject.type === 'goal' && object.type === 'external') {
        goalId = subject.id;
        external = object;
      } else if (object.type === 'goal' && subject.type === 'external') {
        goalId = object.id;
        external = subject;
      } else {
        throw new BusinessCapabilityError(
          'INVALID_INPUT',
          'A link must join one selected Goal and one external assessment',
        );
      }

      if (!owner.selectedGoalIds.has(goalId))
        throw new BusinessCapabilityError('NOT_AUTHORIZED', 'Goal is not selected');
      if (external.pluginId !== owner.pluginId)
        throw new BusinessCapabilityError(
          'NOT_AUTHORIZED',
          `External object is not owned by ${owner.pluginId}`,
        );
      if (!owner.datasetIds.has(external.datasetId))
        throw new BusinessCapabilityError(
          'NOT_AUTHORIZED',
          `Dataset is not owned by ${owner.pluginId}`,
        );
      if (external.objectType !== ASSESSMENT_OBJECT_TYPE)
        throw new BusinessCapabilityError('INVALID_INPUT', 'objectType');

      try {
        // Reuses the owner's idempotent add and persistence; the facade never
        // touches relation storage, identities or de-duplication itself.
        return await service.add(owner.identityId, parsed.data);
      } catch (error) {
        if (error instanceof BusinessCapabilityError) throw error;
        throw new BusinessCapabilityError('INTERNAL', 'Relation link failed');
      }
    },
  });
}
