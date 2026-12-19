/** Test-only stubs for the BYOA-native AI module. */
export * from './ai-test-support';
export { createNativeAgentFlowFixture, type NativeProbeFailure } from './native-agent-flow';
export { createLocalAgentSqlite } from './local-agent-sqlite';

export { createPermissionFlowFixture } from './permission-flow';
export { createRuntimePermissionAcceptance } from './runtime-permission-acceptance';
export { OpenAICompatibleGateway } from '../server/infrastructure/gateways/openai-compatible.gateway';
export { LocalAgentRuntime } from '../server/t3-engine/runtime';
