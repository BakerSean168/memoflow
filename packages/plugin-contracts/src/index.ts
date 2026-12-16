/** Public capability wire contracts; business implementations belong to their owners. */
export type CapabilityId = `memoflow.${string}` | `plugin.${string}.${string}`;
export type CapabilityErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_DECLARED'
  | 'NOT_AUTHORIZED'
  | 'UNAVAILABLE'
  | 'STALE_HANDLE'
  | 'DUPLICATE_CAPABILITY'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INTERNAL';

export interface CapabilityError {
  readonly code: CapabilityErrorCode;
  readonly message: string;
}

/** Platform ids reserve memoflow.*; plugin ids include their publisher-bound id. */
export type CapabilityNamespace =
  | { readonly kind: 'platform'; readonly prefix: 'memoflow' }
  | { readonly kind: 'plugin'; readonly pluginId: string };

export interface CapabilityDescriptor {
  readonly id: CapabilityId;
  readonly apiVersion: 1;
  readonly kind: 'query' | 'command' | 'event';
  readonly owner: string;
  readonly inputSchemaRef: string;
  readonly outputSchemaRef: string;
  readonly effects: readonly ('read' | 'propose' | 'write')[];
  readonly surfaces: readonly ('desktop' | 'web')[];
  readonly timeoutMs: number;
  readonly idempotency: 'none' | 'required';
}

export interface CapabilityAvailability {
  readonly supported: boolean;
  readonly available: boolean;
  readonly authorized: boolean;
}

export {
  PluginIdSchema,
  PluginManifestSchema,
  PluginSidecarSchema,
  PluginChecksumsSchema,
  PLUGIN_PLATFORMS,
  PLUGIN_API_VERSION,
  type PluginManifest,
  type PluginSidecar,
  type PluginPlatform,
  type PluginChecksums,
} from './manifest';
export * from './cards';
export * from './contributions';
export * from './management';
export * from './selection';
export * from './ui-protocol';
