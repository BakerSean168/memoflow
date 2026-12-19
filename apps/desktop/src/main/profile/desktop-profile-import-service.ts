import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  DesktopProfileImportViewSchema,
  type DesktopProfileImportView,
  type DesktopProfileImportPrepare,
  type DesktopProfileImportCommit,
  type DesktopProfileImportOperationRequest,
} from '@memoflow/desktop-contracts';
import {
  ProfileImportRequestSchema,
  ProfileImportPlanSchema,
  type ProfileImportBlocker,
  type ProfileImportManifest,
  type ProfileImportBinding,
} from '@memoflow/data-portability-contracts';
import { profileImportDigest } from '@memoflow/data-portability';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import type { DesktopProfileRuntimeManager } from './desktop-profile-runtime-manager';
import type { CloudSessionStore } from './cloud-session-store';
import {
  ProfileImportJournal,
  type ProfileImportJournalEntry,
  type StagedProfileImport,
} from './profile-import-journal';
import {
  readCurrentProfileImportCheckpoint,
  uploadCurrentProfileImport,
  withCurrentProfileImportTransaction,
} from '../database/powersync';
import {
  assertProfileImportEmpty,
  bindProfileImportTransaction,
  profileImportSyncReadbackKey,
  readStagedProfileImport,
  stageProfileImport,
} from '../database/profile-import-staging';
import { readProfileSqliteSnapshot } from './profile-sqlite-snapshot';
import { composeProfilePortability } from './compose-profile-portability';
import { inspectProfileSource } from './profile-source-inventory';
import { LocalProfileIdSchema } from './profile-cleanup';
import { writeProfileDurableFile } from './profile-durable-file';

function fail(code: string): never {
  throw new ResultErrorException(code, code);
}
const scope = (entry: ProfileImportJournalEntry) => ({
  profileId: entry.targetProfileId,
  identityId: entry.targetIdentityId,
});
const conditional = { conditionalImport: true } as const;
const unavailableInConditionalSync = new Set([
  'account-profile',
  'preferences',
  'notification-delivery-preferences',
]);
/** Older journals may still carry the server-scoped transcript manifest. */
const serverScopedCapabilities = new Set<string>(['ai-conversation-messages']);
const view = (entry: ProfileImportJournalEntry): DesktopProfileImportView =>
  DesktopProfileImportViewSchema.parse(
    Object.fromEntries(
      Object.keys(DesktopProfileImportViewSchema.shape).map((key) => [
        key,
        entry[key as keyof ProfileImportJournalEntry],
      ]),
    ),
  );

export class DesktopProfileImportService {
  constructor(
    private readonly runtime: DesktopProfileRuntimeManager,
    private readonly sessions: CloudSessionStore,
    /** Only isolated composition currently enables new imports. */
    private readonly options?: { enableLocalImport?: boolean },
  ) {}

  private async target(profileId: string) {
    const profile = this.runtime.getActiveProfileDescriptorSync();
    if (!profile || profile.profileId !== profileId || profile.profileKind !== 'registered')
      throw new ResultErrorException('IMPORT_TARGET_REQUIRED', 'IMPORT_TARGET_REQUIRED');
    const session = await this.sessions.load(profileId);
    if (
      !session ||
      session.account.id !== profile.cloudBinding?.cloudAccountId ||
      Date.parse(session.expiresAt) <= Date.now()
    )
      throw new ResultErrorException('IMPORT_REAUTH_REQUIRED', 'IMPORT_REAUTH_REQUIRED');
    return {
      profile,
      journal: new ProfileImportJournal(this.runtime.getSharedResolver().roots.dataRoot, profileId),
    };
  }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const generation = this.runtime.getProfileGeneration();
    return this.runtime.runExclusive(() => {
      if (generation !== this.runtime.getProfileGeneration())
        throw new ResultErrorException('PROFILE_CHANGED', 'PROFILE_CHANGED');
      return work();
    });
  }
  list(targetProfileId: string) {
    return this.exclusive(async () => {
      const { journal } = await this.target(targetProfileId);
      return (await journal.list()).map(view);
    });
  }
  private readSource(sourceProfileId: string, password: string | undefined, exportedAt: string) {
    return this.runtime.withInactiveLocalAccount(sourceProfileId, password, (profile, paths) =>
      readProfileSqliteSnapshot(paths.dbPath, async (db) => {
        const exported = await composeProfilePortability(db, exportedAt).export(
          profile.localOwnerId,
        );
        const inventory = await inspectProfileSource(db, paths.profileDir);
        return {
          sourceLastActiveAt: profile.lastActiveAt,
          content: JSON.stringify(exported.envelope),
          sourceDigest: profileImportDigest(exported.envelope),
          inventory,
        };
      }),
    );
  }
  prepare(input: DesktopProfileImportPrepare) {
    return this.exclusive(async () => {
      const { profile, journal } = await this.target(input.targetProfileId);
      const previous = await journal.load(input.requestId);
      if (previous) {
        if (
          previous.sourceProfileId !== input.sourceProfileId ||
          previous.targetIdentityId !== profile.localOwnerId
        )
          throw new ResultErrorException('IMPORT_REQUEST_CONFLICT', 'IMPORT_REQUEST_CONFLICT');
        return view(previous);
      }
      this.requireLocalImport();
      assertProfileImportEmpty(await readCurrentProfileImportCheckpoint(), {
        profileId: profile.profileId,
        identityId: profile.localOwnerId,
      });
      const exportedAt = new Date().toISOString();
      const source = await this.readSource(input.sourceProfileId, input.password, exportedAt);
      ProfileImportRequestSchema.parse({ requestId: input.requestId, content: source.content });
      const entry: ProfileImportJournalEntry = {
        schemaVersion: 2,
        requestId: input.requestId,
        targetProfileId: profile.profileId,
        targetIdentityId: profile.localOwnerId,
        sourceProfileId: input.sourceProfileId,
        exportedAt,
        sourceLastActiveAt: source.sourceLastActiveAt,
        sourceDigest: source.sourceDigest,
        inventoryDigest: source.inventory.digest,
        phase: 'prepared',
        plan: null,
        result: null,
        blockers: source.inventory.blockers,
        deleteSource: false,
        serverVerified: false,
        localVerified: false,
        sourceUnchanged: null,
      };
      await this.runtime.withActiveProfileKey(profile.profileId, (key) =>
        journal.saveSnapshot(entry, source.content, key),
      );
      await journal.save(entry);
      await this.plan(entry, journal, source.content);
      return view(entry);
    });
  }
  commit(input: DesktopProfileImportCommit) {
    return this.exclusive(async () => {
      const target = await this.target(input.targetProfileId);
      const entry = await this.requireEntry(
        target.journal,
        input.requestId,
        target.profile.localOwnerId,
      );
      if (entry.schemaVersion === 1) return this.recoverNow(entry, target.journal, input.password);
      this.requireLocalImport();
      if (entry.phase === 'preflight') {
        if (entry.blockers.some((blocker) => blocker.reason !== 'preserved_target'))
          fail('IMPORT_UNSUPPORTED_CAPABILITY');
        if (input.deleteSource && entry.blockers.length) fail('IMPORT_UNSUPPORTED_CAPABILITY');
        entry.deleteSource = input.deleteSource;
        entry.phase = 'committing';
        await target.journal.save(entry);
        // A failed or interrupted transaction is resolved by consulting the
        // durable intent on recovery, not by blindly resetting authorization.
        await this.stage(entry, target.journal);
      } else if (entry.phase === 'prepared') fail('IMPORT_PREFLIGHT_REQUIRED');
      return this.recoverNow(entry, target.journal, input.password);
    });
  }
  recover(input: DesktopProfileImportOperationRequest) {
    return this.exclusive(async () => {
      const target = await this.target(input.targetProfileId);
      const entry = await this.requireEntry(
        target.journal,
        input.requestId,
        target.profile.localOwnerId,
      );
      return this.recoverNow(entry, target.journal, input.password);
    });
  }
  private async requireEntry(journal: ProfileImportJournal, requestId: string, identityId: string) {
    const entry = await journal.load(requestId);
    if (!entry || entry.targetIdentityId !== identityId)
      throw new ResultErrorException('IMPORT_NOT_FOUND', 'IMPORT_NOT_FOUND');
    return entry;
  }
  private async content(entry: ProfileImportJournalEntry, journal: ProfileImportJournal) {
    return this.runtime.withActiveProfileKey(entry.targetProfileId, async (key) => {
      const content = await journal.readSnapshot(entry, key);
      if (profileImportDigest(JSON.parse(content)) !== entry.sourceDigest)
        throw new ResultErrorException('IMPORT_SNAPSHOT_CHANGED', 'IMPORT_SNAPSHOT_CHANGED');
      return content;
    });
  }
  private requireLocalImport() {
    if (!this.options?.enableLocalImport) fail('TARGET_UNAVAILABLE');
  }

  private async plan(
    entry: ProfileImportJournalEntry,
    journal: ProfileImportJournal,
    content: string,
  ) {
    const { proof, plan } = await withCurrentProfileImportTransaction(
      'read',
      async (tx, observe) => {
        const proof = assertProfileImportEmpty(await observe(), scope(entry));
        const plan = await composeProfilePortability(
          bindProfileImportTransaction(tx),
          entry.exportedAt,
          conditional,
        ).planProfileCopy(content, entry.targetIdentityId, entry.requestId);
        if (plan.sourceDigest !== entry.sourceDigest) fail('IMPORT_SNAPSHOT_CHANGED');
        return { proof, plan };
      },
    );
    const unsupported: ProfileImportBlocker[] = plan.preview.capabilities
      .filter(
        ({ key, created, updated }) =>
          unavailableInConditionalSync.has(key) && (created || updated),
      )
      .map(({ key }) => ({
        capability: key,
        reason: 'unsupported_user_data',
        field: 'conditional-sync',
      }));
    const knownSourceBlockers = entry.blockers.filter(
      (blocker) =>
        blocker.capability === 'local-source' ||
        (blocker.reason !== 'preserved_target' && blocker.field !== 'conditional-sync'),
    );
    entry.schemaVersion = 2;
    entry.localProof = { ...proof, watermarks: [...proof.watermarks] };
    entry.plan = ProfileImportPlanSchema.parse({
      schemaVersion: 1,
      operationId: entry.requestId,
      requestId: entry.requestId,
      batchId: entry.requestId,
      sourceDigest: plan.sourceDigest,
      effectiveDigest: plan.effectiveDigest,
      blockers: [...plan.blockers, ...unsupported],
      preview: plan.preview,
    });
    entry.blockers = [...knownSourceBlockers, ...entry.plan.blockers];
    entry.phase = 'preflight';
    await journal.save(entry);
  }

  private async stage(entry: ProfileImportJournalEntry, journal: ProfileImportJournal) {
    const proof = entry.localProof;
    const plan = entry.plan;
    if (!proof || !plan) fail('IMPORT_PREFLIGHT_REQUIRED');
    const content = await this.content(entry, journal);
    await this.runtime.withActiveProfileKey(entry.targetProfileId, (key) =>
      withCurrentProfileImportTransaction('write', (tx, observe) =>
        stageProfileImport(tx, {
          proof,
          observe,
          batchId: entry.requestId,
          sourceDigest: entry.sourceDigest,
          apply: async (db) => {
            const owner = composeProfilePortability(db, entry.exportedAt, conditional);
            const current = await owner.planProfileCopy(
              content,
              entry.targetIdentityId,
              entry.requestId,
            );
            if (
              current.effectiveDigest !== plan.effectiveDigest ||
              current.preview.capabilities.some(
                ({ key, created, updated }) =>
                  unavailableInConditionalSync.has(key) && (created || updated),
              )
            )
              fail('TARGET_CHANGED');
            return owner.applyProfileCopy(
              current.effectiveContent,
              entry.targetIdentityId,
              entry.requestId,
            );
          },
          seal: (intent) => journal.sealStaged(entry, intent, key),
        }),
      ),
    );
  }

  private async readStage(entry: ProfileImportJournalEntry, journal: ProfileImportJournal) {
    const row = await withCurrentProfileImportTransaction('read', (tx) =>
      readStagedProfileImport(tx, entry.requestId),
    );
    if (!row) return null;
    return this.runtime.withActiveProfileKey(entry.targetProfileId, async (key) => {
      const staged = journal.openStaged(entry, row.encrypted_intent, key);
      if (
        staged.request.profileImport.batchId !== entry.requestId ||
        staged.request.profileImport.sourceDigest !== entry.sourceDigest ||
        staged.request.profileImport.expectedRevision !== entry.localProof?.businessRevision
      )
        fail('IMPORT_REQUEST_CONFLICT');
      return staged;
    });
  }

  private verify(
    entry: ProfileImportJournalEntry,
    bindings: readonly ProfileImportBinding[],
    expected: readonly ProfileImportManifest[],
    staged?: StagedProfileImport,
  ) {
    return withCurrentProfileImportTransaction('read', async (tx, observe) => {
      const presence = await observe(
        staged ? profileImportSyncReadbackKey(staged.request) : undefined,
      );
      if (
        presence.state !== 'observed' ||
        presence.proof.profileId !== entry.targetProfileId ||
        presence.proof.identityId !== entry.targetIdentityId ||
        (staged && !presence.replicatedAcceptance)
      )
        return { matches: false };
      const readback = await composeProfilePortability(
        bindProfileImportTransaction(tx),
        entry.exportedAt,
        conditional,
      ).readProfileManifests(
        entry.targetIdentityId,
        bindings,
        expected.map((item) => item.key),
      );
      const same = await observe(staged ? profileImportSyncReadbackKey(staged.request) : undefined);
      if (
        same.state !== 'observed' ||
        same.proof.profileGeneration !== presence.proof.profileGeneration ||
        same.proof.checkpoint !== presence.proof.checkpoint
      )
        return { matches: false };
      return {
        matches: profileImportDigest(readback) === profileImportDigest(expected),
        replicated: presence.replicatedAcceptance,
      };
    });
  }

  private async recoverNow(
    entry: ProfileImportJournalEntry,
    journal: ProfileImportJournal,
    password?: string,
  ) {
    if (entry.phase === 'completed') {
      await journal.discardSnapshot(entry.requestId);
      return view(entry);
    }
    if (entry.phase === 'cleanup_pending') {
      const sourceExists = (await this.runtime.listProfiles()).some(
        (profile) => profile.profileId === entry.sourceProfileId,
      );
      if (!sourceExists || (await this.runtime.isProfileCleanupPending(entry.sourceProfileId))) {
        // Actual tombstone means source deletion already started after verification.
        if (sourceExists) await this.runtime.removeImportedLocalAccount(entry.sourceProfileId);
        entry.phase = 'completed';
        await journal.save(entry);
        await journal.discardSnapshot(entry.requestId);
        return view(entry);
      }
      entry.phase = 'committed';
    }
    if (entry.schemaVersion === 1) {
      if (entry.phase === 'prepared' || entry.phase === 'preflight') {
        this.requireLocalImport();
        await this.plan(entry, journal, await this.content(entry, journal));
        return view(entry);
      }
      // A v1 request might have reached the old server; never guess or submit it again.
      const trusted = entry.result;
      if (
        !trusted?.serverVerified ||
        trusted.plan.requestId !== entry.requestId ||
        trusted.plan.sourceDigest !== entry.sourceDigest
      )
        fail('IMPORT_NOT_COMMITTED');
      const manifests = trusted.manifests.filter(
        (manifest) => !serverScopedCapabilities.has(manifest.key),
      );
      if (!manifests.length) fail('IMPORT_VERIFICATION_FAILED');
      return this.finish(entry, journal, password, () =>
        this.verify(entry, trusted.bindings, manifests),
      );
    }

    this.requireLocalImport();
    if (entry.phase === 'prepared') {
      await this.plan(entry, journal, await this.content(entry, journal));
      return view(entry);
    }
    if (entry.phase === 'preflight') return view(entry);
    const staged = await this.readStage(entry, journal);
    if (!staged) {
      if (entry.phase !== 'committing') fail('IMPORT_NOT_COMMITTED');
      // Crash before the atomic stage committed. No connector could see a request.
      entry.phase = 'prepared';
      entry.plan = null;
      entry.localProof = undefined;
      entry.deleteSource = false;
      await journal.save(entry);
      await this.plan(entry, journal, await this.content(entry, journal));
      return view(entry);
    }

    const verify = () =>
      this.verify(entry, staged.result.bindings, staged.result.manifests, staged);
    const seen = await verify();
    if (!seen.replicated && !entry.syncAccepted) {
      // An interrupted response keeps this exact immutable request on disk.
      entry.syncAccepted = await uploadCurrentProfileImport(scope(entry), staged.request);
      entry.phase = 'committed';
      await journal.save(entry);
    }
    return this.finish(entry, journal, password, verify, true);
  }

  private async finish(
    entry: ProfileImportJournalEntry,
    journal: ProfileImportJournal,
    password: string | undefined,
    verify: () => Promise<{
      matches: boolean;
      replicated?: ProfileImportJournalEntry['syncReplicated'];
    }>,
    conditionalSync = false,
  ) {
    const checked = await verify();
    if (conditionalSync) {
      entry.syncReplicated = checked.replicated;
      entry.syncAccepted ??= checked.replicated;
    }
    entry.serverVerified = conditionalSync ? !!checked.replicated : !!entry.result?.serverVerified;
    entry.localVerified = checked.matches;
    entry.phase = entry.serverVerified && entry.localVerified ? 'verified' : 'committed';
    await journal.save(entry);

    if (entry.phase === 'verified' && entry.deleteSource && !entry.blockers.length) {
      const source = await this.readSource(entry.sourceProfileId, password, entry.exportedAt);
      entry.sourceUnchanged =
        source.sourceLastActiveAt === entry.sourceLastActiveAt &&
        source.sourceDigest === entry.sourceDigest &&
        source.inventory.digest === entry.inventoryDigest &&
        source.inventory.blockers.length === 0;
      await journal.save(entry);
      if (entry.sourceUnchanged) {
        const latest = await verify();
        if (!latest.matches || (conditionalSync && !latest.replicated)) {
          entry.phase = 'committed';
          entry.localVerified = false;
          if (conditionalSync) {
            entry.serverVerified = false;
            entry.syncReplicated = undefined;
          }
          await journal.save(entry);
          return view(entry);
        }
        entry.phase = 'cleanup_pending';
        await journal.save(entry);
        await this.runtime.removeImportedLocalAccount(entry.sourceProfileId);
        entry.phase = 'completed';
        await journal.save(entry);
        await journal.discardSnapshot(entry.requestId);
      }
    }
    return view(entry);
  }

  /** Defer the optional invitation until this Profile has proved a complete sync. */
  consumePrompt(targetProfileId: string) {
    return this.exclusive(async () => {
      if (!this.options?.enableLocalImport) return null;
      const { profile } = await this.target(targetProfileId);
      const marker = path.join(
        this.runtime.getSharedResolver().roots.dataRoot,
        'shared',
        'profiles',
        'import-prompts',
        `${profile.profileId}.json`,
      );
      let pending: { sourceProfileId: string | null; consumed: boolean };
      try {
        pending = z
          .object({ sourceProfileId: LocalProfileIdSchema.nullable(), consumed: z.boolean() })
          .parse(JSON.parse(await fs.readFile(marker, 'utf8')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      if (pending.consumed) return null;
      try {
        const observed = await readCurrentProfileImportCheckpoint();
        if (
          observed.state !== 'observed' ||
          observed.proof.profileId !== profile.profileId ||
          observed.proof.identityId !== profile.localOwnerId
        )
          return null;
        await writeProfileDurableFile(marker, JSON.stringify({ ...pending, consumed: true }));
        if (observed.summary.state !== 'empty') return null;
        const candidates = (await this.runtime.listProfiles()).filter(
          (candidate) => candidate.profileKind === 'local',
        );
        const available: string[] = [];
        for (const candidate of candidates.slice(0, 20)) {
          // A password-protected local account is still readable when its data
          // key was handed to safeStorage by "remember me"; without such a copy
          // the summary cannot be produced without asking the user, so the
          // candidate stays manual-only.
          //
          // 本地账户只有在「记住」留下 safeStorage 数据钥副本时才可无人值守读取摘要；
          // 否则保持跳过，仅手动选择时再索要密码。
          if (
            (await this.runtime.hasCredential(candidate.profileId)) &&
            !(await this.runtime.hasRememberedKey(candidate.profileId))
          )
            continue;
          try {
            const exported = await this.runtime.withInactiveLocalAccount(
              candidate.profileId,
              undefined,
              (source, paths) =>
                readProfileSqliteSnapshot(paths.dbPath, (db) =>
                  composeProfilePortability(db, new Date().toISOString()).export(
                    source.localOwnerId,
                  ),
                ),
            );
            const hasBusiness = exported.envelope.capabilities.some(
              (owner) =>
                !['account-profile', 'preferences', 'notification-delivery-preferences'].includes(
                  owner.key,
                ) &&
                owner.payload !== null &&
                typeof owner.payload === 'object' &&
                Object.values(owner.payload).some(
                  (value) => Array.isArray(value) && value.length > 0,
                ),
            );
            if (hasBusiness) available.push(candidate.profileId);
          } catch {
            /* Unreadable candidates remain available only through manual selection. */
          }
        }
        return available.length
          ? { sourceProfileId: available.length === 1 ? available[0]! : null }
          : null;
      } catch {
        return null;
      }
    });
  }
}
