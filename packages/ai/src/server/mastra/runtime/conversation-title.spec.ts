import { expect, it } from 'vitest';
import { MastraAIRuntime } from './mastra-ai.runtime';

it('does not expose the retired direct-model title bypass', () => {
  expect(MastraAIRuntime.prototype).not.toHaveProperty('generateConversationTitle');
});
