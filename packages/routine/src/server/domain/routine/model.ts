import { randomUUID } from '@memoflow/shared-primitives';
import {
  ROUTINE_DESCRIPTION_MAX_LENGTH,
  ROUTINE_NAME_MAX_LENGTH,
} from '@memoflow/routine-contracts';
import { assertValidRoutineTrigger, type RoutineTrigger } from './trigger';

/** Canonical Routine Coach definition (ADR-059). */
export interface RoutineDefinitionState {
  id: string;
  identityId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  trigger: RoutineTrigger | null;
  /** Durable boundary for scheduler-owned Elapsed(routine-activation). */
  activatedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export class RoutineDefinition {
  private constructor(private state: RoutineDefinitionState) {}

  static create(input: {
    id?: string;
    identityId: string;
    name: string;
    description?: string | null;
    enabled?: boolean;
    trigger?: RoutineTrigger | null;
    activatedAt?: Date | null;
    now?: Date;
  }): RoutineDefinition {
    assertNonEmpty(input.identityId, 'identityId');
    const id = input.id === undefined ? randomUUID() : input.id;
    assertNonEmpty(id, 'id');
    const now = input.now ?? new Date();
    const enabled = input.enabled ?? true;
    const trigger = input.trigger ?? null;
    assertValidRoutineTrigger(trigger);
    return new RoutineDefinition({
      id,
      identityId: input.identityId,
      name: normalizeName(input.name),
      description: normalizeDescription(input.description),
      enabled,
      trigger,
      activatedAt: enabled ? (input.activatedAt ?? now) : null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  static load(
    state: Omit<RoutineDefinitionState, 'trigger' | 'activatedAt'> & {
      trigger?: RoutineTrigger | null;
      activatedAt?: Date | null;
    },
  ): RoutineDefinition {
    return new RoutineDefinition({
      ...state,
      trigger: state.trigger ?? null,
      activatedAt: state.activatedAt ?? (state.enabled ? state.createdAt : null),
    });
  }

  get id(): string {
    return this.state.id;
  }
  get identityId(): string {
    return this.state.identityId;
  }
  get name(): string {
    return this.state.name;
  }
  get description(): string | null {
    return this.state.description;
  }
  get enabled(): boolean {
    return this.state.enabled;
  }
  get trigger(): RoutineTrigger | null {
    return this.state.trigger;
  }
  get activatedAt(): Date | null {
    return this.state.activatedAt;
  }
  get version(): number {
    return this.state.version;
  }
  get createdAt(): Date {
    return this.state.createdAt;
  }
  get updatedAt(): Date {
    return this.state.updatedAt;
  }

  enable(now = new Date()): void {
    this.update({ enabled: true }, now);
  }

  disable(now = new Date()): void {
    this.update({ enabled: false }, now);
  }

  update(
    input: {
      name?: string;
      description?: string | null;
      enabled?: boolean;
      trigger?: RoutineTrigger | null;
    },
    now = new Date(),
  ): boolean {
    const nextName = input.name === undefined ? this.state.name : normalizeName(input.name);
    const nextDescription =
      input.description === undefined
        ? this.state.description
        : normalizeDescription(input.description);
    const nextEnabled = input.enabled === undefined ? this.state.enabled : input.enabled;
    const nextTrigger = input.trigger === undefined ? this.state.trigger : input.trigger;
    assertValidRoutineTrigger(nextTrigger);
    if (
      nextName === this.state.name &&
      nextDescription === this.state.description &&
      nextEnabled === this.state.enabled &&
      routineTriggerEquals(nextTrigger, this.state.trigger)
    ) {
      return false;
    }
    const enabledChanged = nextEnabled !== this.state.enabled;
    this.state.name = nextName;
    this.state.description = nextDescription;
    this.state.enabled = nextEnabled;
    this.state.trigger = nextTrigger;
    if (enabledChanged) {
      this.state.activatedAt = nextEnabled ? now : null;
    }
    this.touch(now);
    return true;
  }

  setTrigger(trigger: RoutineTrigger | null, now = new Date()): void {
    this.update({ trigger }, now);
  }

  snapshot(): RoutineDefinitionState {
    return { ...this.state };
  }

  private touch(now: Date): void {
    this.state.version += 1;
    this.state.updatedAt = now;
  }
}

export interface RoutineProfileState {
  id: string;
  identityId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Disabling/deactivating a profile never mutates membership state. */
export class RoutineProfile {
  private constructor(private state: RoutineProfileState) {}

  static create(input: {
    id?: string;
    identityId: string;
    name: string;
    description?: string | null;
    enabled?: boolean;
    now?: Date;
  }): RoutineProfile {
    assertNonEmpty(input.identityId, 'identityId');
    const id = input.id === undefined ? randomUUID() : input.id;
    assertNonEmpty(id, 'id');
    const now = input.now ?? new Date();
    return new RoutineProfile({
      id,
      identityId: input.identityId,
      name: normalizeName(input.name),
      description: normalizeDescription(input.description),
      enabled: input.enabled ?? true,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  static load(state: RoutineProfileState): RoutineProfile {
    return new RoutineProfile({ ...state });
  }

  get id(): string {
    return this.state.id;
  }
  get identityId(): string {
    return this.state.identityId;
  }
  get name(): string {
    return this.state.name;
  }
  get description(): string | null {
    return this.state.description;
  }
  get enabled(): boolean {
    return this.state.enabled;
  }
  get version(): number {
    return this.state.version;
  }
  get createdAt(): Date {
    return this.state.createdAt;
  }
  get updatedAt(): Date {
    return this.state.updatedAt;
  }

  update(
    input: { name?: string; description?: string | null; enabled?: boolean },
    now = new Date(),
  ): boolean {
    const nextName = input.name === undefined ? this.state.name : normalizeName(input.name);
    const nextDescription =
      input.description === undefined
        ? this.state.description
        : normalizeDescription(input.description);
    const nextEnabled = input.enabled === undefined ? this.state.enabled : input.enabled;
    if (
      nextName === this.state.name &&
      nextDescription === this.state.description &&
      nextEnabled === this.state.enabled
    ) {
      return false;
    }
    this.state.name = nextName;
    this.state.description = nextDescription;
    this.state.enabled = nextEnabled;
    this.touch(now);
    return true;
  }

  enable(now = new Date()): void {
    this.update({ enabled: true }, now);
  }

  disable(now = new Date()): void {
    this.update({ enabled: false }, now);
  }

  snapshot(): RoutineProfileState {
    return { ...this.state };
  }

  private touch(now: Date): void {
    this.state.version += 1;
    this.state.updatedAt = now;
  }
}

export interface ProfileMembershipState {
  identityId: string;
  profileId: string;
  routineId: string;
  enabled: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** M:N edge with an independent enabled state per (profile,routine) pair. */
export class ProfileMembership {
  private constructor(private state: ProfileMembershipState) {}

  static create(input: {
    identityId: string;
    profileId: string;
    routineId: string;
    enabled?: boolean;
    now?: Date;
  }): ProfileMembership {
    assertNonEmpty(input.identityId, 'identityId');
    assertNonEmpty(input.profileId, 'profileId');
    assertNonEmpty(input.routineId, 'routineId');
    const now = input.now ?? new Date();
    return new ProfileMembership({
      identityId: input.identityId,
      profileId: input.profileId,
      routineId: input.routineId,
      enabled: input.enabled ?? true,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  static load(state: ProfileMembershipState): ProfileMembership {
    return new ProfileMembership({ ...state });
  }

  get identityId(): string {
    return this.state.identityId;
  }
  get profileId(): string {
    return this.state.profileId;
  }
  get routineId(): string {
    return this.state.routineId;
  }
  get enabled(): boolean {
    return this.state.enabled;
  }
  get version(): number {
    return this.state.version;
  }
  get createdAt(): Date {
    return this.state.createdAt;
  }
  get updatedAt(): Date {
    return this.state.updatedAt;
  }

  enable(now = new Date()): void {
    if (this.state.enabled) return;
    this.state.enabled = true;
    this.touch(now);
  }

  disable(now = new Date()): void {
    if (!this.state.enabled) return;
    this.state.enabled = false;
    this.touch(now);
  }

  snapshot(): ProfileMembershipState {
    return { ...this.state };
  }

  private touch(now: Date): void {
    this.state.version += 1;
    this.state.updatedAt = now;
  }
}

function normalizeName(value: string): string {
  assertNonEmpty(value, 'name');
  const normalized = value.trim();
  if (normalized.length > ROUTINE_NAME_MAX_LENGTH) {
    throw new TypeError(`name must not exceed ${ROUTINE_NAME_MAX_LENGTH} characters`);
  }
  return normalized;
}

function normalizeDescription(value: string | null | undefined): string | null {
  const normalized = value?.trim() || null;
  if (normalized && normalized.length > ROUTINE_DESCRIPTION_MAX_LENGTH) {
    throw new TypeError(`description must not exceed ${ROUTINE_DESCRIPTION_MAX_LENGTH} characters`);
  }
  return normalized;
}

function routineTriggerEquals(left: RoutineTrigger | null, right: RoutineTrigger | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertNonEmpty(value: string, field: string): void {
  if (!value.trim()) {
    throw new TypeError(`${field} must not be empty`);
  }
}
