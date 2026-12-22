import type { RoutineClientPort } from '@memoflow/routine-client';
import type {
  RoutineCoachCommandPort,
  RoutineConfigurationQueryPort,
  RoutineTrigger,
} from '@memoflow/routine/mobile';
import {
  error,
  extractStructuredResultError,
  fail,
  ok,
  type Result,
} from '@memoflow/transport-contracts/result';

export function createOfflineRoutineClient(
  commands: RoutineCoachCommandPort,
  queries: RoutineConfigurationQueryPort,
  getIdentityId: () => string,
  onMutation: () => void,
): RoutineClientPort {
  async function run<T>(call: (identityId: string) => Promise<T>): Promise<Result<T>> {
    const identity = getIdentityId();
    if (!identity.trim())
      return error('UNAUTHORIZED', 'No matching identity for offline Routine access');
    try {
      return ok(await call(identity));
    } catch (cause) {
      const structured = extractStructuredResultError(cause);
      if (structured) return fail(structured);
      // Transactional version checks in the PowerSync stores throw plain Errors.
      if (cause instanceof Error && cause.message.endsWith(' version conflict'))
        return error('CONFLICT', cause.message);
      if (cause instanceof TypeError) return error('VALIDATION_ERROR', cause.message);
      return error('INTERNAL_ERROR', 'Routine operation failed');
    }
  }

  async function write<T>(call: (identityId: string) => Promise<T>) {
    const result = await run(call);
    if (result.ok) onMutation();
    return result;
  }

  return {
    getConfigurationSnapshot: () => run((identity) => queries.getConfigurationSnapshot(identity)),
    getUpcomingOccurrences: (input) =>
      run((identity) => queries.getUpcomingOccurrences(identity, input)),
    updatePreferences: (input) =>
      write(async (identityId) => {
        const { globalEnabled, version } = await commands.updatePreferences({
          ...input,
          identityId,
        });
        return { globalEnabled, version };
      }),
    createRoutine: (input) =>
      write(async (identityId) => {
        const { routineId, version } = await commands.createRoutine({
          name: input.name,
          description: input.description,
          profileIds: input.profileIds,
          trigger: input.trigger as RoutineTrigger | null | undefined,
          identityId,
        });
        return { id: routineId, version };
      }),
    updateRoutine: (routineId, input) =>
      write(async (identityId) => {
        const { version } = await commands.updateRoutine({
          ...input,
          trigger: input.trigger as RoutineTrigger | null | undefined,
          routineId,
          identityId,
        });
        return { id: routineId, version };
      }),
    deleteRoutine: (routineId, input) =>
      write(async (identityId) => {
        await commands.deleteRoutine({ ...input, routineId, identityId });
        return { id: routineId };
      }),
    createProfile: (input) =>
      write(async (identityId) => {
        const { profileId, version } = await commands.createProfile({ ...input, identityId });
        return { id: profileId, version };
      }),
    updateProfile: (profileId, input) =>
      write(async (identityId) => {
        const { version } = await commands.updateProfile({ ...input, profileId, identityId });
        return { id: profileId, version };
      }),
    deleteProfile: (profileId, input) =>
      write(async (identityId) => {
        await commands.deleteProfile({ ...input, profileId, identityId });
        return { id: profileId };
      }),
    replaceRoutineProfiles: (routineId, input) =>
      write(async (identityId) => {
        const { version } = await commands.replaceRoutineProfiles({
          ...input,
          routineId,
          identityId,
        });
        return { id: routineId, version };
      }),
    setMembershipEnabled: (routineId, profileId, input) =>
      write(async (identityId) => {
        const { version } = await commands.setMembershipEnabled({
          ...input,
          routineId,
          profileId,
          identityId,
        });
        return { id: routineId, version };
      }),
    setProfileActive: (profileId, input) =>
      write(async (identityId) => {
        const { version } = await commands.setProfileActive({ ...input, profileId, identityId });
        return { id: profileId, version };
      }),
    setTemporaryOverride: (routineId, input) =>
      write(async (identityId) => {
        await commands.setTemporaryOverride({
          ...input,
          source: input.source ?? 'user',
          routineId,
          identityId,
        });
        return { id: routineId };
      }),
    clearTemporaryOverride: (routineId, input) =>
      write(async (identityId) => {
        await commands.clearTemporaryOverride({ ...input, routineId, identityId });
        return { id: routineId };
      }),
  };
}
