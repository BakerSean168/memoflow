import { readFileSync } from 'node:fs';
import type { Prisma } from '@memoflow/database';
import { describe, expect, it } from 'vitest';
import { composeProfileImportCapabilities } from './compose-profile-import-capabilities';

describe('Desktop-only T3 ownership', () => {
  it('keeps the Web host free of legacy AI transports, exports and archive readers', () => {
    const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    expect(server).not.toMatch(
      /composeAI|createAIApiModule|aiComposed|bindAssistantConversationReadPort|bindAgentArchiveReadPort/,
    );
  });

  it('registers business owners without AI history in the Profile copy transaction', () => {
    const keys = composeProfileImportCapabilities({} as Prisma.TransactionClient).map(
      (owner) => owner.key,
    );
    expect(keys).toContain('goals');
    expect(keys).toContain('tasks');
    expect(keys).not.toContain('ai-conversations');
    expect(keys).not.toContain('ai-conversation-messages');
  });
});
