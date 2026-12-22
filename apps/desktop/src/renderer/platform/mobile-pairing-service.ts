import {
  MobilePairingChannels,
  MobilePairingGrantSchema,
  MobilePairingInviteSchema,
  MobilePairingRevokeAllResultSchema,
  MobilePairingRevokeGrantResultSchema,
  MobilePairingStatusSchema,
  type ElectronBridge,
  type MobilePairingGrantDTO,
  type MobilePairingStatusDTO,
} from '@memoflow/desktop-contracts';
import type { MobilePairingService } from '@memoflow/app-vue/di';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { fail, ok, ResultCode, type Result } from '@memoflow/transport-contracts/result';

type SafeParser<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

function validated<T>(
  result: Result<unknown>,
  schema: SafeParser<T>,
  invalidMessage: string,
): Result<T> {
  if (!result.ok) return result;
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    return fail({ code: ResultCode.INTERNAL_ERROR, message: invalidMessage }, result.meta);
  }
  return ok(parsed.data, result.meta);
}

async function invokeValidated<T>(
  ipc: IResultIpcClient,
  channel: string,
  payload: unknown,
  schema: SafeParser<T>,
  invalidMessage: string,
): Promise<Result<T>> {
  return validated(await ipc.invoke<unknown>(channel, payload), schema, invalidMessage);
}

/**
 * Desktop renderer adapter for the LAN mobile-pairing control surface (#1690 B2-a2).
 *
 * Shared app-vue consumers only see validated pairings, grants and Result
 * envelopes; channel names and DTO parsing stay in this desktop adapter.
 */
export function createMobilePairingService(
  ipc: IResultIpcClient,
  bridge: ElectronBridge,
): MobilePairingService {
  return Object.freeze({
    getStatus(profileId: string) {
      return invokeValidated(
        ipc,
        MobilePairingChannels.GET_STATUS,
        { profileId },
        MobilePairingStatusSchema,
        'Invalid mobile pairing status response.',
      );
    },

    setRemoteAccess(profileId: string, enabled: boolean) {
      return invokeValidated(
        ipc,
        MobilePairingChannels.SET_REMOTE_ACCESS,
        { profileId, enabled },
        MobilePairingStatusSchema,
        'Invalid mobile pairing status response.',
      );
    },

    createInvite(profileId: string) {
      return invokeValidated(
        ipc,
        MobilePairingChannels.CREATE_INVITE,
        { profileId },
        MobilePairingInviteSchema,
        'Invalid mobile pairing invite response.',
      );
    },

    async listGrants(profileId: string): Promise<Result<MobilePairingGrantDTO[]>> {
      const result = await ipc.invoke<unknown>(MobilePairingChannels.LIST_GRANTS, { profileId });
      if (!result.ok) return result;
      if (!Array.isArray(result.data)) {
        return fail(
          {
            code: ResultCode.INTERNAL_ERROR,
            message: 'Invalid mobile pairing grants response.',
          },
          result.meta,
        );
      }
      const grants: MobilePairingGrantDTO[] = [];
      for (const entry of result.data) {
        const parsed = MobilePairingGrantSchema.safeParse(entry);
        if (!parsed.success) {
          return fail(
            {
              code: ResultCode.INTERNAL_ERROR,
              message: 'Invalid mobile pairing grants response.',
            },
            result.meta,
          );
        }
        grants.push(parsed.data);
      }
      return ok(grants, result.meta);
    },

    revokeGrant(profileId: string, grantId: string) {
      return invokeValidated(
        ipc,
        MobilePairingChannels.REVOKE_GRANT,
        { profileId, grantId },
        MobilePairingRevokeGrantResultSchema,
        'Invalid mobile pairing revoke response.',
      );
    },

    revokeAll(profileId: string) {
      return invokeValidated(
        ipc,
        MobilePairingChannels.REVOKE_ALL,
        { profileId },
        MobilePairingRevokeAllResultSchema,
        'Invalid mobile pairing revoke-all response.',
      );
    },

    subscribe(listener: (status: MobilePairingStatusDTO) => void) {
      let active = true;
      const handler = (...args: unknown[]) => {
        if (!active) return;
        const parsed = MobilePairingStatusSchema.safeParse(args[0]);
        if (!parsed.success) return;
        listener(parsed.data);
      };
      bridge.on(MobilePairingChannels.CHANGED, handler);
      return () => {
        if (!active) return;
        active = false;
        bridge.off(MobilePairingChannels.CHANGED, handler);
      };
    },
  } satisfies MobilePairingService);
}
