/**
 * Data Portability API Client Port
 *
 * The canonical port definition lives in `@memoflow/data-portability-contracts`
 * so client shells never reach this server package for a type. This module is a
 * thin re-export kept for the in-package adapters that implement the port.
 */

export type {
  DataPortabilityClientPort,
  IDataPortabilityApiClient,
} from '@memoflow/data-portability-contracts';
