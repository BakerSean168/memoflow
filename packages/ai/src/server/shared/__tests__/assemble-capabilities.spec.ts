import { describe, expect, it } from 'vitest';
import { assembleCapabilities } from '../assemble-capabilities';

describe('assembleCapabilities single-runtime projection', () => {
  it('projects the canonical BYOA mode and fails optional capabilities closed', () => {
    const caps = assembleCapabilities('byoa');
    expect(caps.runtimeMode).toBe('byoa');
    expect(caps.supportsChat).toBe(false);
    expect(caps.supportsKnowledgeNotes).toBe(false);
    expect(caps.supportsKnowledgeQuery).toBe(false);
    expect(caps.supportsKnowledgeReindex).toBe(false);
    expect(caps.supportsAnalyticsQuery).toBe(false);
    expect(caps.supportsAssistantRuntime).toBe(false);
    expect(caps.supportsWorkflowRuntime).toBe(false);
    expect(caps.supportsEvaluationReports).toBe(false);
    expect(caps.advancedFeaturesReason).toContain('AI 不可用');
  });

  it('clears the optional-feature reason when the host supplies every capability', () => {
    const caps = assembleCapabilities('byoa', {
      supportsKnowledgeNotes: true,
      supportsKnowledgeQuery: true,
      supportsAnalyticsQuery: true,
      supportsAssistantRuntime: true,
      supportsWorkflowRuntime: true,
      supportsEvaluationReports: true,
    });
    expect(caps.supportsChat).toBe(true);
    expect(caps.advancedFeaturesReason).toBeUndefined();
    expect(caps.supportsKnowledgeReindex).toBe(true);
  });
});
