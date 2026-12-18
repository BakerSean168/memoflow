/**
 * Data Portability client port.
 *
 * Transport-agnostic seam for the V3 product surface and server-held
 * disclosure. HTTP adapters (Web) and IPC adapters (Desktop) implement it; the
 * client shells (app-vue / account-ui) depend on this port only, never on the
 * server package that carries the adapters.
 */

import type { Result } from '@memoflow/transport-contracts/result';
import type {
  ExportPortableDataV3Req,
  ExportPortableDataV3Res,
  PortableDataV3ImportReq,
  PortableDataV3ImportRes,
} from './portable-v3.dto';
import type {
  ExportServerHeldDataDisclosureReq,
  ExportServerHeldDataDisclosureRes,
} from './export-server-held-data-disclosure.dto';

export interface IDataPortabilityApiClient {
  exportPortableDataV3(data: ExportPortableDataV3Req): Promise<Result<ExportPortableDataV3Res>>;
  exportServerHeldDataDisclosure(
    data: ExportServerHeldDataDisclosureReq,
  ): Promise<Result<ExportServerHeldDataDisclosureRes>>;
  dryRunPortableDataV3(data: PortableDataV3ImportReq): Promise<Result<PortableDataV3ImportRes>>;
  applyPortableDataV3(data: PortableDataV3ImportReq): Promise<Result<PortableDataV3ImportRes>>;
}

/**
 * Application-facing client port.
 * Identical to {@link IDataPortabilityApiClient} for this module (no separate dual surface).
 */
export type DataPortabilityClientPort = IDataPortabilityApiClient;
