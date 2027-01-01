import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// business-layer.mjs is injected as source text into the bundled T3 server, so
// it cannot import the TypeScript contract. Its failure code set mirrors
// GatewayFailureCodeSchema; this test is the sync guard the two places need.
const CONTRACT = new URL(
  '../../../packages/agent-gateway/src/contracts/index.ts',
  import.meta.url,
);
const LAYER = new URL('./business-layer.mjs', import.meta.url);

const contractCodes = new Set(
  [
    ...readFileSync(CONTRACT, 'utf8')
      .split('export const GatewayFailureCodeSchema = z.enum([')[1]
      .split(']);')[0]
      .matchAll(/'([A-Z_]+)'/gu),
  ].map((match) => match[1]),
);
const layerCodes = new Set(
  [
    ...readFileSync(LAYER, 'utf8')
      .split('const businessFailureCodes = new Set([')[1]
      .split(']);')[0]
      .matchAll(/'([A-Z_]+)'/gu),
  ].map((match) => match[1]),
);

test('mirrors gateway failure codes and only maps codes the contract defines', () => {
  assert.ok(contractCodes.size > 0);
  assert.deepEqual(
    [...layerCodes].filter((code) => !contractCodes.has(code)),
    [],
    'business-layer.mjs maps a failure code GatewayFailureCodeSchema does not define',
  );
  assert.ok(
    layerCodes.size <= contractCodes.size,
    'businessFailureCodes must be a subset of GatewayFailureCodeSchema',
  );
});
