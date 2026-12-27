import { createDomainIntegrationConfig } from '../../vitest.workspace-helpers.ts';
import { createIntegrationTestEnv } from '../test-utils/src/setup/database.ts';

export default createDomainIntegrationConfig(import.meta.dirname, createIntegrationTestEnv());
