import type { LocalAgentConnection, LocalAgentDriver } from '@memoflow/ai-contracts';
import { AcpRegistryDriver } from './acp-registry/driver';
import {
  acpProviderMetadata,
  validatedAcpDrivers,
  type AcpProviderMetadata,
} from './acp-registry/registry-support';
import type { AcpStreamOpener } from './acp/session-runtime';

/**
 * Port of T3 `apps/server/src/provider/builtInDrivers.ts` for the ACP slice.
 *
 * Only providers whose registry metadata is present are constructed. Codex,
 * Claude and Pi keep their existing drivers and factory branches unchanged;
 * MemoFlow's AgentInstanceRegistry remains the configuration authority.
 */
export interface BuiltInAcpDriver {
  readonly kind: LocalAgentDriver;
  readonly metadata: AcpProviderMetadata;
  create(
    connection: LocalAgentConnection,
    cwd: string,
    openStream?: AcpStreamOpener,
  ): AcpRegistryDriver;
}

function builtIn(kind: LocalAgentDriver): BuiltInAcpDriver | undefined {
  const metadata = acpProviderMetadata(kind);
  return metadata
    ? {
        kind,
        metadata,
        create: (connection, cwd, openStream) => new AcpRegistryDriver(connection, cwd, openStream),
      }
    : undefined;
}

export function builtInAcpDrivers(): BuiltInAcpDriver[] {
  return validatedAcpDrivers().flatMap((kind) => {
    const driver = builtIn(kind);
    return driver ? [driver] : [];
  });
}

export function createValidatedAcpDriver(
  connection: LocalAgentConnection,
  cwd: string,
  openStream?: AcpStreamOpener,
): AcpRegistryDriver | undefined {
  return builtIn(connection.driver)?.create(connection, cwd, openStream);
}
