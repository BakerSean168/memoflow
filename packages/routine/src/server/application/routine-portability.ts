import {
  RoutinePortablePayloadV3Schema,
  type RoutinePortablePayloadV3,
} from '@memoflow/routine-contracts';
import { sha256Hex } from '@memoflow/shared-primitives';
import {
  type PortableCapability,
  type PortableCapabilityExecutionContext,
  type PortableCapabilityReceipt,
  type PortableReferenceV3,
} from '@memoflow/data-portability-contracts';
import type {
  ProfileMembership,
  RoutineDefinition,
  RoutineProfile,
  RoutineTemporaryOverride,
  RoutineTrigger,
} from '../domain/routine';
import {
  ProfileMembership as ProfileMembershipEntity,
  RoutineDefinition as RoutineDefinitionEntity,
  RoutinePreferences,
  RoutineProfile as RoutineProfileEntity,
  createTemporaryOverride,
} from '../domain/routine';
import {
  type RoutineOccurrenceFact,
  type RoutineOccurrenceTruthStore,
  type RoutinePreferencesStore,
  type RoutineProfileStore,
  type RoutineTemporaryOverrideStore,
} from '../domain/ports';

async function stableUuid(seed: string): Promise<string> {
  const hex = (await sha256Hex(seed)).slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const raw = hex.join('');
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

/**
 * Target identities bind the export-local portable ref, never the import
 * operation. Re-importing the same backup must resolve to the rows created by
 * the previous import instead of minting new operation-scoped ids.
 */
async function targetId(
  context: PortableCapabilityExecutionContext,
  ref: PortableReferenceV3,
  kind: string,
): Promise<string> {
  return `portable-${kind}-${await stableUuid(`portable:${context.identityId}:routine:${kind}:${ref}`)}`;
}

function occurrenceKey(routineId: string, key: string): string {
  return `${routineId}\u0000${key}`;
}

function portableTrigger(
  trigger: RoutineTrigger | null,
): RoutinePortablePayloadV3['definitions'][number]['trigger'] {
  if (!trigger) return null;
  return JSON.parse(
    JSON.stringify(trigger),
  ) as RoutinePortablePayloadV3['definitions'][number]['trigger'];
}

function portableDefinitionSortKey(definition: RoutineDefinition): string {
  return JSON.stringify([
    definition.name,
    definition.description,
    definition.enabled,
    portableTrigger(definition.trigger),
  ]);
}

function portableProfileSortKey(profile: RoutineProfile): string {
  return JSON.stringify([profile.name, profile.description, profile.enabled]);
}

function portableOccurrenceSortKey(
  occurrence: RoutineOccurrenceFact,
  routineRef: PortableReferenceV3,
): string {
  return JSON.stringify([
    routineRef,
    occurrence.occurrenceKey,
    occurrence.triggerKind,
    occurrence.scheduledFor == null ? null : Number(occurrence.scheduledFor),
    Number(occurrence.becameDueAt),
    occurrence.resolutionState,
    occurrence.resolvedAt == null ? null : Number(occurrence.resolvedAt),
    occurrence.resolutionKind,
    occurrence.resolutionReason,
  ]);
}

function portableOverride(
  routineRef: PortableReferenceV3,
  override: RoutineTemporaryOverride,
): RoutinePortablePayloadV3['overrides'][number] {
  return {
    routineRef,
    snoozeUntil: override.snoozeUntil == null ? null : Number(override.snoozeUntil),
    snoozeOccurrence:
      override.snoozeOccurrence == null
        ? null
        : {
            occurrenceKey: override.snoozeOccurrence.occurrenceKey,
            dueAt: Number(override.snoozeOccurrence.dueAt),
          },
    suppressUntil: override.suppressUntil == null ? null : Number(override.suppressUntil),
    overrideIntervalMs: override.overrideIntervalMs,
    expiresAt: Number(override.expiresAt),
    reason: override.reason,
    source: override.source,
  };
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertDefinitionMatches(
  definition: RoutineDefinition,
  incoming: RoutinePortablePayloadV3['definitions'][number],
): void {
  if (
    definition.name !== incoming.name ||
    definition.description !== incoming.description ||
    definition.enabled !== incoming.enabled ||
    !same(portableTrigger(definition.trigger), incoming.trigger) ||
    (incoming.activatedAt !== undefined &&
      (definition.activatedAt?.getTime() ?? null) !== incoming.activatedAt)
  ) {
    throw new Error(
      `routines@3 deterministic target conflicts with portable definition ${incoming.ref}`,
    );
  }
}

function assertProfileMatches(
  profile: RoutineProfile,
  incoming: RoutinePortablePayloadV3['profiles'][number],
): void {
  if (
    profile.name !== incoming.name ||
    profile.description !== incoming.description ||
    profile.enabled !== incoming.enabled
  ) {
    throw new Error(
      `routines@3 deterministic target conflicts with portable profile ${incoming.ref}`,
    );
  }
}

function assertOccurrenceIdentityMatches(
  current: RoutineOccurrenceFact,
  incoming: RoutinePortablePayloadV3['occurrences'][number],
): void {
  if (
    current.occurrenceKey !== incoming.occurrenceKey ||
    current.triggerKind !== incoming.triggerKind ||
    (current.scheduledFor == null ? null : Number(current.scheduledFor)) !==
      incoming.scheduledFor ||
    Number(current.becameDueAt) !== incoming.becameDueAt
  ) {
    throw new Error(
      `routines@3 occurrence target conflicts with portable occurrence ${incoming.ref}`,
    );
  }
}

function assertOccurrenceCanConverge(
  current: RoutineOccurrenceFact,
  incoming: RoutinePortablePayloadV3['occurrences'][number],
): 'same' | 'resolve' {
  assertOccurrenceIdentityMatches(current, incoming);
  if (
    current.resolutionState === incoming.resolutionState &&
    (current.resolvedAt == null ? null : Number(current.resolvedAt)) === incoming.resolvedAt &&
    current.resolutionKind === incoming.resolutionKind &&
    current.resolutionReason === incoming.resolutionReason
  ) {
    return 'same';
  }
  if (current.resolutionState === 'Open' && incoming.resolutionState !== 'Open') {
    return 'resolve';
  }
  throw new Error(
    `routines@3 occurrence target conflicts with portable occurrence ${incoming.ref}`,
  );
}

function interactionInput(
  context: PortableCapabilityExecutionContext,
  ref: PortableReferenceV3,
): string {
  return `portable:${context.identityId}:routine-interaction:${ref}`;
}

function toDomainOverride(
  override: RoutinePortablePayloadV3['overrides'][number],
): RoutineTemporaryOverride {
  return createTemporaryOverride({
    snoozeUntil: override.snoozeUntil,
    snoozeOccurrence: override.snoozeOccurrence,
    suppressUntil: override.suppressUntil,
    overrideIntervalMs: override.overrideIntervalMs,
    expiresAt: override.expiresAt,
    reason: override.reason,
    source: override.source,
  });
}

function membershipSnapshot(membership: ProfileMembership) {
  return {
    profileId: membership.profileId,
    routineId: membership.routineId,
    enabled: membership.enabled,
  };
}

/** Owner-owned V3 capability for durable Routine product facts. */
export class RoutinePortableCapability implements PortableCapability<RoutinePortablePayloadV3> {
  readonly key = 'routines' as const;
  readonly schemaVersion = 3;
  readonly dependsOn = [] as const;
  readonly payloadSchema = RoutinePortablePayloadV3Schema;

  constructor(
    private readonly profileStore: RoutineProfileStore,
    private readonly overrideStore: RoutineTemporaryOverrideStore,
    private readonly occurrenceStore: RoutineOccurrenceTruthStore,
    private readonly preferencesStore?: RoutinePreferencesStore,
    private readonly preserveTargetPreference = false,
  ) {}

  async planProfileImport(
    payload: RoutinePortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ) {
    const target = this.payloadSchema.parse(payload);
    const current = await this.preferencesStore?.find({ identityId: context.identityId });
    const preservedFields: string[] = [];
    const effectiveGlobalEnabled = current?.globalEnabled ?? true;
    if (
      (this.preserveTargetPreference &&
        target.preferences.globalEnabled !== effectiveGlobalEnabled) ||
      (current && !current.globalEnabled && target.preferences.globalEnabled)
    ) {
      target.preferences.globalEnabled = effectiveGlobalEnabled;
      preservedFields.push('preferences.globalEnabled');
    }
    return { payload: target, preservedFields };
  }

  async export(context: PortableCapabilityExecutionContext): Promise<RoutinePortablePayloadV3> {
    const preferences = this.preferencesStore
      ? await this.preferencesStore.find({ identityId: context.identityId })
      : null;
    const definitions = (
      await this.profileStore.listDefinitions({ identityId: context.identityId })
    )
      .slice()
      .sort((a, b) => portableDefinitionSortKey(a).localeCompare(portableDefinitionSortKey(b)));
    const profiles = (await this.profileStore.listProfiles({ identityId: context.identityId }))
      .slice()
      .sort((a, b) => portableProfileSortKey(a).localeCompare(portableProfileSortKey(b)));
    const definitionRefs = new Map(
      definitions.map((definition) => [
        definition.id,
        context.references.declareExportReference(this.key, definition.id),
      ]),
    );
    const profileRefs = new Map(
      profiles.map((profile) => [
        profile.id,
        context.references.declareExportReference(this.key, profile.id),
      ]),
    );
    const routineIds = definitions.map((definition) => definition.id);
    const memberships = await this.profileStore.listMembershipsForRoutines({
      identityId: context.identityId,
      routineIds,
    });

    const occurrences = (
      await this.occurrenceStore.listOccurrences({ identityId: context.identityId })
    )
      .slice()
      .sort((a, b) => {
        const leftRef = definitionRefs.get(a.routineId);
        const rightRef = definitionRefs.get(b.routineId);
        if (!leftRef || !rightRef) return a.routineId.localeCompare(b.routineId);
        return portableOccurrenceSortKey(a, leftRef).localeCompare(
          portableOccurrenceSortKey(b, rightRef),
        );
      });
    const occurrenceRefs = new Map<string, PortableReferenceV3>();
    const portableOccurrences = occurrences.map((occurrence) => {
      const routineRef = definitionRefs.get(occurrence.routineId);
      if (!routineRef)
        throw new Error(`routines@3 occurrence has unknown routine owner: ${occurrence.routineId}`);
      const ref = context.references.declareExportReference(this.key, occurrence.id);
      occurrenceRefs.set(occurrenceKey(occurrence.routineId, occurrence.occurrenceKey), ref);
      return {
        ref,
        routineRef,
        occurrenceKey: occurrence.occurrenceKey,
        triggerKind: occurrence.triggerKind,
        scheduledFor: occurrence.scheduledFor == null ? null : Number(occurrence.scheduledFor),
        becameDueAt: Number(occurrence.becameDueAt),
        resolutionState: occurrence.resolutionState,
        resolvedAt: occurrence.resolvedAt == null ? null : Number(occurrence.resolvedAt),
        resolutionKind: occurrence.resolutionKind,
        resolutionReason: occurrence.resolutionReason,
      };
    });

    const interactions = (
      await this.occurrenceStore.listInteractionsForIdentity({ identityId: context.identityId })
    )
      .slice()
      .sort((a, b) => {
        const leftOccurrenceRef = occurrenceRefs.get(occurrenceKey(a.routineId, a.occurrenceKey));
        const rightOccurrenceRef = occurrenceRefs.get(occurrenceKey(b.routineId, b.occurrenceKey));
        return JSON.stringify([
          leftOccurrenceRef ?? '',
          a.action,
          Number(a.actedAt),
          a.responseLatencyMs,
          a.snoozeDurationMs,
        ]).localeCompare(
          JSON.stringify([
            rightOccurrenceRef ?? '',
            b.action,
            Number(b.actedAt),
            b.responseLatencyMs,
            b.snoozeDurationMs,
          ]),
        );
      });
    const portableInteractions = interactions.map((interaction) => {
      const occurrenceRef = occurrenceRefs.get(
        occurrenceKey(interaction.routineId, interaction.occurrenceKey),
      );
      if (!occurrenceRef) {
        throw new Error(
          `routines@3 interaction has unknown occurrence owner: ${interaction.routineId}:${interaction.occurrenceKey}`,
        );
      }
      return {
        ref: context.references.declareExportReference(this.key, interaction.id),
        occurrenceRef,
        action: interaction.action,
        actedAt: Number(interaction.actedAt),
        responseLatencyMs: interaction.responseLatencyMs,
        snoozeDurationMs: interaction.snoozeDurationMs,
      };
    });

    const overrides: RoutinePortablePayloadV3['overrides'] = [];
    for (const definition of definitions) {
      const override = await this.overrideStore.findRoutineTemporaryOverride({
        identityId: context.identityId,
        routineId: definition.id,
      });
      if (override) {
        const routineRef = definitionRefs.get(definition.id);
        if (!routineRef) throw new Error(`routines@3 missing routine reference: ${definition.id}`);
        overrides.push(portableOverride(routineRef, override));
      }
    }

    return RoutinePortablePayloadV3Schema.parse({
      preferences: { globalEnabled: preferences?.globalEnabled ?? true },
      definitions: definitions.map((definition) => ({
        ref: definitionRefs.get(definition.id),
        name: definition.name,
        description: definition.description,
        enabled: definition.enabled,
        trigger: portableTrigger(definition.trigger),
        activatedAt: definition.activatedAt?.getTime() ?? null,
      })),
      profiles: profiles.map((profile) => ({
        ref: profileRefs.get(profile.id),
        name: profile.name,
        description: profile.description,
        enabled: profile.enabled,
      })),
      memberships: memberships
        .slice()
        .sort((a, b) => {
          const leftRoutineRef = definitionRefs.get(a.routineId) ?? '';
          const rightRoutineRef = definitionRefs.get(b.routineId) ?? '';
          return (
            leftRoutineRef.localeCompare(rightRoutineRef) ||
            (profileRefs.get(a.profileId) ?? '').localeCompare(profileRefs.get(b.profileId) ?? '')
          );
        })
        .map((membership) => ({
          routineRef: definitionRefs.get(membership.routineId),
          profileRef: profileRefs.get(membership.profileId),
          enabled: membership.enabled,
        })),
      overrides,
      occurrences: portableOccurrences,
      interactions: portableInteractions,
    });
  }

  async validateImport(
    payload: RoutinePortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<void> {
    await this.dryRun(RoutinePortablePayloadV3Schema.parse(payload), context);
  }

  async dryRun(
    payload: RoutinePortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<PortableCapabilityReceipt> {
    const target = RoutinePortablePayloadV3Schema.parse(payload);
    const definitionsByRef = new Map(target.definitions.map((item) => [item.ref, item]));
    const profilesByRef = new Map(target.profiles.map((item) => [item.ref, item]));
    const overridesByRoutineRef = new Map(target.overrides.map((item) => [item.routineRef, item]));
    let created = 0;
    let updated = 0;
    let skipped = 0;

    if (this.preferencesStore) {
      const currentPreferences = await this.preferencesStore.find({
        identityId: context.identityId,
      });
      if (this.preserveTargetPreference) {
        if ((currentPreferences?.globalEnabled ?? true) !== target.preferences.globalEnabled)
          throw new Error('routines@3 conditional import cannot change target preferences');
        skipped += 1;
      } else if (!currentPreferences) created += 1;
      else if (currentPreferences.globalEnabled === target.preferences.globalEnabled) skipped += 1;
      else updated += 1;
    } else if (target.preferences.globalEnabled === false) {
      throw new Error('routines@3 global preferences store is unavailable');
    }

    for (const definition of target.definitions) {
      const id = await targetId(context, definition.ref, 'definition');
      const current = await this.profileStore.findDefinition({
        identityId: context.identityId,
        routineId: id,
      });
      if (current) {
        assertDefinitionMatches(current, definition);
        skipped += 1;
      } else created += 1;
      context.references.bindImportedReference(definition.ref, id);
    }
    for (const profile of target.profiles) {
      const id = await targetId(context, profile.ref, 'profile');
      const current = await this.profileStore.findProfile({
        identityId: context.identityId,
        profileId: id,
      });
      if (current) {
        assertProfileMatches(current, profile);
        skipped += 1;
      } else created += 1;
      context.references.bindImportedReference(profile.ref, id);
    }

    const memberships = await this.profileStore.listMembershipsForRoutines({
      identityId: context.identityId,
      routineIds: await Promise.all(
        target.definitions.map((definition) => targetId(context, definition.ref, 'definition')),
      ),
    });
    const existingMemberships = new Map(
      memberships.map((membership) => [
        `${membership.routineId}\u0000${membership.profileId}`,
        membership,
      ]),
    );
    const desiredMembershipKeys = new Set<string>();
    for (const membership of target.memberships) {
      const routineId = context.references.resolveImportedReference(membership.routineRef);
      const profileId = context.references.resolveImportedReference(membership.profileRef);
      const key = `${routineId}\u0000${profileId}`;
      desiredMembershipKeys.add(key);
      const current = existingMemberships.get(key);
      if (!current) created += 1;
      else if (current.enabled === membership.enabled) skipped += 1;
      else updated += 1;
    }
    // A portable payload is a complete owner snapshot for the M:N edge set.
    for (const current of existingMemberships.values()) {
      if (!desiredMembershipKeys.has(`${current.routineId}\u0000${current.profileId}`))
        updated += 1;
    }

    for (const definition of target.definitions) {
      const routineId = context.references.resolveImportedReference(definition.ref);
      const current = await this.overrideStore.findRoutineTemporaryOverride({
        identityId: context.identityId,
        routineId,
      });
      const incoming = overridesByRoutineRef.get(definition.ref);
      if (!current && incoming) created += 1;
      else if (current && !incoming) updated += 1;
      else if (current && incoming && !same(portableOverride(definition.ref, current), incoming))
        updated += 1;
      else if (current && incoming) skipped += 1;
    }

    for (const occurrence of target.occurrences) {
      const routineId = context.references.resolveImportedReference(occurrence.routineRef);
      const current = await this.occurrenceStore.findOccurrence({
        identityId: context.identityId,
        routineId,
        occurrenceKey: occurrence.occurrenceKey,
      });
      if (current) {
        const convergence = assertOccurrenceCanConverge(current, occurrence);
        if (convergence === 'same') skipped += 1;
        else updated += 1;
      } else created += 1;
      context.references.bindImportedReference(
        occurrence.ref,
        current?.id ?? `${routineId}\u0000${occurrence.occurrenceKey}`,
      );
    }

    const existingInteractions = await this.occurrenceStore.listInteractionsForIdentity({
      identityId: context.identityId,
    });
    const existingByKey = new Map(
      existingInteractions.map((interaction) => [interaction.idempotencyKey, interaction]),
    );
    for (const interaction of target.interactions) {
      const occurrence = target.occurrences.find(
        (candidate) => candidate.ref === interaction.occurrenceRef,
      );
      if (!occurrence) {
        throw new Error(
          `routines@3 interaction references an unknown occurrence: ${interaction.occurrenceRef}`,
        );
      }
      const routineId = context.references.resolveImportedReference(occurrence.routineRef);
      context.references.resolveImportedReference(interaction.occurrenceRef);
      const current = existingByKey.get(interactionInput(context, interaction.ref));
      if (current) {
        if (
          current.action !== interaction.action ||
          current.routineId !== routineId ||
          current.occurrenceKey !== occurrence.occurrenceKey ||
          Number(current.actedAt) !== interaction.actedAt ||
          current.responseLatencyMs !== interaction.responseLatencyMs ||
          current.snoozeDurationMs !== interaction.snoozeDurationMs
        ) {
          throw new Error(
            `routines@3 interaction target conflicts with portable interaction ${interaction.ref}`,
          );
        }
        skipped += 1;
      } else created += 1;
      context.references.bindImportedReference(
        interaction.ref,
        `portable-interaction:${interaction.ref}`,
      );
    }

    // Keep these maps live in the validation path so a future schema extension
    // cannot silently bypass its owner-reference graph checks.
    if (
      definitionsByRef.size !== target.definitions.length ||
      profilesByRef.size !== target.profiles.length
    ) {
      throw new Error('routines@3 portable reference graph is not unique');
    }
    return {
      created,
      updated,
      skipped,
      warnings: ['RuntimeContext and scheduler reliability state are not portable.'],
    };
  }

  async apply(
    payload: RoutinePortablePayloadV3,
    context: PortableCapabilityExecutionContext,
  ): Promise<PortableCapabilityReceipt> {
    const target = RoutinePortablePayloadV3Schema.parse(payload);
    const now = new Date();
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const overrideByRoutineRef = new Map(target.overrides.map((item) => [item.routineRef, item]));

    if (this.preferencesStore) {
      const currentPreferences = await this.preferencesStore.find({
        identityId: context.identityId,
      });
      if (this.preserveTargetPreference) {
        if ((currentPreferences?.globalEnabled ?? true) !== target.preferences.globalEnabled)
          throw new Error('routines@3 conditional import cannot change target preferences');
        skipped += 1;
      } else if (!currentPreferences) {
        await this.preferencesStore.create({
          preferences: RoutinePreferences.create({
            identityId: context.identityId,
            globalEnabled: target.preferences.globalEnabled,
            now,
          }),
        });
        created += 1;
      } else if (currentPreferences.globalEnabled === target.preferences.globalEnabled) {
        skipped += 1;
      } else {
        const expectedVersion = currentPreferences.version;
        currentPreferences.setGlobalEnabled(target.preferences.globalEnabled, now);
        await this.preferencesStore.update({
          preferences: currentPreferences,
          expectedVersion,
        });
        updated += 1;
      }
    } else if (target.preferences.globalEnabled === false) {
      throw new Error('routines@3 global preferences store is unavailable');
    }

    for (const definition of target.definitions) {
      const id = await targetId(context, definition.ref, 'definition');
      const current = await this.profileStore.findDefinition({
        identityId: context.identityId,
        routineId: id,
      });
      if (current) {
        assertDefinitionMatches(current, definition);
        skipped += 1;
      } else {
        await this.profileStore.upsertDefinition(
          RoutineDefinitionEntity.create({
            id,
            identityId: context.identityId,
            name: definition.name,
            description: definition.description,
            enabled: definition.enabled,
            trigger: definition.trigger as RoutineTrigger | null,
            activatedAt:
              definition.activatedAt == null ? undefined : new Date(definition.activatedAt),
            now,
          }),
        );
        created += 1;
      }
      context.references.bindImportedReference(definition.ref, id);
    }
    for (const profile of target.profiles) {
      const id = await targetId(context, profile.ref, 'profile');
      const current = await this.profileStore.findProfile({
        identityId: context.identityId,
        profileId: id,
      });
      if (current) {
        assertProfileMatches(current, profile);
        skipped += 1;
      } else {
        await this.profileStore.upsertProfile(
          RoutineProfileEntity.create({
            id,
            identityId: context.identityId,
            name: profile.name,
            description: profile.description,
            enabled: profile.enabled,
            now,
          }),
        );
        created += 1;
      }
      context.references.bindImportedReference(profile.ref, id);
    }

    const routineRefs = target.definitions.map((definition) => definition.ref);
    const membershipsByRoutine = new Map<string, ProfileMembership[]>();
    for (const membership of target.memberships) {
      const routineId = context.references.resolveImportedReference(membership.routineRef);
      const profileId = context.references.resolveImportedReference(membership.profileRef);
      const list = membershipsByRoutine.get(membership.routineRef) ?? [];
      list.push(
        ProfileMembershipEntity.create({
          identityId: context.identityId,
          routineId,
          profileId,
          enabled: membership.enabled,
          now,
        }),
      );
      membershipsByRoutine.set(membership.routineRef, list);
    }
    const currentMemberships = await this.profileStore.listMembershipsForRoutines({
      identityId: context.identityId,
      routineIds: target.definitions.map((definition) =>
        context.references.resolveImportedReference(definition.ref),
      ),
    });
    const currentMembershipsByRoutine = new Map<string, ProfileMembership[]>();
    for (const membership of currentMemberships) {
      const list = currentMembershipsByRoutine.get(membership.routineId) ?? [];
      list.push(membership);
      currentMembershipsByRoutine.set(membership.routineId, list);
    }
    for (const routineRef of routineRefs) {
      const routineId = context.references.resolveImportedReference(routineRef);
      const desired = membershipsByRoutine.get(routineRef) ?? [];
      const current = currentMembershipsByRoutine.get(routineId) ?? [];
      const currentComparable = current
        .map(membershipSnapshot)
        .sort((a, b) => a.profileId.localeCompare(b.profileId));
      const desiredComparable = desired
        .map(membershipSnapshot)
        .sort((a, b) => a.profileId.localeCompare(b.profileId));
      if (same(currentComparable, desiredComparable)) {
        skipped += current.length > 0 || desired.length > 0 ? 1 : 0;
      } else {
        await this.profileStore.replaceRoutineMemberships({
          identityId: context.identityId,
          routineId,
          memberships: desired,
        });
        updated += 1;
      }
    }

    for (const definition of target.definitions) {
      const routineId = context.references.resolveImportedReference(definition.ref);
      const current = await this.overrideStore.findRoutineTemporaryOverride({
        identityId: context.identityId,
        routineId,
      });
      const incoming = overrideByRoutineRef.get(definition.ref);
      if (current && incoming && same(portableOverride(definition.ref, current), incoming)) {
        skipped += 1;
      } else if (incoming) {
        await this.overrideStore.setRoutineTemporaryOverride({
          identityId: context.identityId,
          routineId,
          override: toDomainOverride(incoming),
        });
        if (current) updated += 1;
        else created += 1;
      } else if (current) {
        await this.overrideStore.clearRoutineTemporaryOverride({
          identityId: context.identityId,
          routineId,
        });
        updated += 1;
      }
    }

    for (const occurrence of target.occurrences) {
      const routineId = context.references.resolveImportedReference(occurrence.routineRef);
      const current = await this.occurrenceStore.findOccurrence({
        identityId: context.identityId,
        routineId,
        occurrenceKey: occurrence.occurrenceKey,
      });
      let resulting = current;
      if (!resulting) {
        resulting = await this.occurrenceStore.ensureOpenOccurrence({
          identityId: context.identityId,
          routineId,
          occurrenceKey: occurrence.occurrenceKey,
          triggerKind: occurrence.triggerKind,
          scheduledFor: occurrence.scheduledFor,
          becameDueAt: occurrence.becameDueAt,
          sourceRevision: null,
        });
        created += 1;
      } else {
        const convergence = assertOccurrenceCanConverge(resulting, occurrence);
        if (convergence === 'same') skipped += 1;
      }
      if (occurrence.resolutionState !== 'Open' && resulting.resolutionState === 'Open') {
        resulting = await this.occurrenceStore.resolveOccurrence({
          identityId: context.identityId,
          routineId,
          occurrenceKey: occurrence.occurrenceKey,
          state: occurrence.resolutionState,
          resolutionKind: occurrence.resolutionKind!,
          resolvedAt: occurrence.resolvedAt!,
          reason: occurrence.resolutionReason,
        });
        updated += 1;
      }
      context.references.bindImportedReference(occurrence.ref, resulting.id);
    }

    const existingInteractions = await this.occurrenceStore.listInteractionsForIdentity({
      identityId: context.identityId,
    });
    const existingByKey = new Map(
      existingInteractions.map((interaction) => [interaction.idempotencyKey, interaction]),
    );
    for (const interaction of target.interactions) {
      const current = existingByKey.get(interactionInput(context, interaction.ref));
      const occurrence = target.occurrences.find(
        (candidate) => candidate.ref === interaction.occurrenceRef,
      );
      if (!occurrence)
        throw new Error(
          `routines@3 interaction references an unknown occurrence: ${interaction.occurrenceRef}`,
        );
      const routineId = context.references.resolveImportedReference(occurrence.routineRef);
      context.references.resolveImportedReference(interaction.occurrenceRef);
      if (current) {
        if (
          current.action !== interaction.action ||
          current.routineId !== routineId ||
          current.occurrenceKey !== occurrence.occurrenceKey ||
          Number(current.actedAt) !== interaction.actedAt ||
          current.responseLatencyMs !== interaction.responseLatencyMs ||
          current.snoozeDurationMs !== interaction.snoozeDurationMs
        ) {
          throw new Error(
            `routines@3 interaction target conflicts with portable interaction ${interaction.ref}`,
          );
        }
        skipped += 1;
        context.references.bindImportedReference(interaction.ref, current.id);
        continue;
      }
      const override = overrideByRoutineRef.get(occurrence.routineRef);
      if (interaction.action === 'Snoozed' && !override) {
        throw new Error(
          `routines@3 Snoozed interaction requires a portable override: ${interaction.ref}`,
        );
      }
      const receipt = await this.occurrenceStore.applyInteraction({
        idempotencyKey: interactionInput(context, interaction.ref),
        identityId: context.identityId,
        routineId,
        occurrenceKey: occurrence.occurrenceKey,
        action: interaction.action,
        actedAt: interaction.actedAt,
        responseLatencyMs: interaction.responseLatencyMs,
        snoozeDurationMs: interaction.snoozeDurationMs,
        temporaryOverride: override ? toDomainOverride(override) : null,
        metadata: null,
      });
      created += receipt.replayed ? 0 : 1;
      context.references.bindImportedReference(interaction.ref, receipt.interaction.id);
    }

    return {
      created,
      updated,
      skipped,
      warnings: ['RuntimeContext and scheduler reliability state are not portable.'],
    };
  }
}

export function createRoutinePortableCapability(
  repositories: {
    readonly routineProfileStore: RoutineProfileStore;
    readonly routinePreferencesStore: RoutinePreferencesStore;
    readonly routineTemporaryOverrideStore: RoutineTemporaryOverrideStore;
    readonly routineOccurrenceTruthStore: RoutineOccurrenceTruthStore;
  },
  options?: { preserveTargetPreference?: boolean },
): RoutinePortableCapability {
  return new RoutinePortableCapability(
    repositories.routineProfileStore,
    repositories.routineTemporaryOverrideStore,
    repositories.routineOccurrenceTruthStore,
    repositories.routinePreferencesStore,
    options?.preserveTargetPreference,
  );
}
