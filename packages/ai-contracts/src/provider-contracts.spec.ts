/**
 * Differential regression tests for T3 Code provider/client contracts at baseline
 * 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5. Every case mirrors an upstream
 * contract test or schema rule (same input -> same output/rejection).
 */
import { describe, expect, it } from 'vitest';
import {
  AcpRegistryManagedBinaryUninstallInputSchema,
  AcpRegistryManagedBinaryUninstallResultSchema,
  AcpRegistryProbeResultSchema,
  AcpRegistrySearchInputSchema,
  AntigravitySettingsSchema,
  ClaudeSettingsSchema,
  CodexMcpToolApprovalSchema,
  CodexSettingsSchema,
  CustomModelSettingSchema,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  ModelCapabilitiesSchema,
  ModelSelectionSchema,
  ProviderAuthStateSchema,
  ProviderDriverKindSchema,
  ProviderInstanceConfigSchema,
  ProviderInstanceEnvironmentVariableSchema,
  ProviderInstanceIdSchema,
  ProviderOptionDescriptorSchema,
  ProviderOptionSelectionsSchema,
  ProviderUsageAccessSchema,
  RuntimeModeSchema,
  TurnTokenUsageSchema,
  UserInputQuestionSchema,
  codexMcpToolApprovalKey,
  defaultInstanceIdForDriver,
  formatModelSlugName,
  isRuntimeModeAbove,
  normalizeModelSlug,
  officialAcpRegistryIconUrlForAgentId,
  readCustomModelEntries,
  resolveIdleCompaction,
  resolveOfficialAcpRegistryIconUrl,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  secretSettingsFields,
  toCustomModelSetting,
  withProviderUsageAccess,
} from './index';

describe('provider instance contracts', () => {
  it('treats a stored secret reference as sensitive even when the flag is false', () => {
    const secret = { provider: 'onepassword', reference: 'op://Private/item/field' };
    expect(
      ProviderInstanceEnvironmentVariableSchema.parse({ name: 'API_KEY', secret }),
    ).toMatchObject({ value: secret, sensitive: true });
    expect(
      ProviderInstanceEnvironmentVariableSchema.parse({
        name: 'API_KEY',
        sensitive: false,
        secret,
      }).sensitive,
    ).toBe(true);
  });

  it('keeps id kinds and unknown-driver config envelopes aligned with upstream slugs', () => {
    expect(ProviderInstanceIdSchema.parse(' codex_personal ')).toBe('codex_personal');
    expect(ProviderDriverKindSchema.safeParse('claudeAgent').success).toBe(true);
    expect(ProviderDriverKindSchema.safeParse('1bad').success).toBe(false);
    expect(ProviderInstanceConfigSchema.parse({ driver: 'future', config: { any: true } })).toEqual(
      { driver: 'future', config: { any: true } },
    );
    expect(defaultInstanceIdForDriver(ProviderDriverKindSchema.parse('codex'))).toBe('codex');
    expect(
      withProviderUsageAccess(undefined, ProviderDriverKindSchema.parse('codex'), 'allowed'),
    ).toEqual({ driver: 'codex', usageAccess: 'allowed' });
    expect(ProviderUsageAccessSchema.safeParse('ask').success).toBe(false);
  });
});

describe('provider auth state contracts', () => {
  it('drops auth variants from newer servers instead of rejecting the state', () => {
    const method = { id: 'browser', name: 'Browser', description: null, type: 'agent' };
    expect(
      ProviderAuthStateSchema.parse({
        instanceId: 'cursor',
        phase: 'waiting',
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
        methods: [method, { ...method, id: 'passkey', type: 'passkey' }],
        interaction: { type: 'passkey', id: 'passkey' },
        credentialOwner: 'keychain',
      }),
    ).toEqual({
      instanceId: 'cursor',
      phase: 'waiting',
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [method],
    });
  });

  it('refuses sign-in URLs that are not web pages', () => {
    const state = {
      instanceId: 'cursor',
      phase: 'waiting',
      flowId: 'flow',
      authorizationUrl: null,
      expiresAt: null,
      message: null,
    };
    const script = 'javascript:alert(document.domain)';
    expect(
      ProviderAuthStateSchema.parse({
        ...state,
        interaction: { type: 'browser', id: 'b', url: script, requiresConsent: true },
      }),
    ).toEqual(state);
    expect(
      ProviderAuthStateSchema.parse({
        ...state,
        interaction: { type: 'deviceCode', id: 'd', url: script, userCode: 'ABCD' },
      }),
    ).toEqual(state);
    expect(() => ProviderAuthStateSchema.parse({ ...state, authorizationUrl: script })).toThrow();
    expect(
      ProviderAuthStateSchema.parse({
        ...state,
        authorizationUrl: 'https://cursor.com/login',
      }).authorizationUrl,
    ).toBe('https://cursor.com/login');
  });
});

describe('model selection and option contracts', () => {
  it('migrates legacy provider field to instanceId', () => {
    expect(
      ModelSelectionSchema.parse({
        provider: 'codex',
        model: 'gpt-5-codex',
        options: [{ id: 'reasoningEffort', value: 'high' }],
      }),
    ).toEqual({
      instanceId: 'codex',
      model: 'gpt-5-codex',
      options: [{ id: 'reasoningEffort', value: 'high' }],
    });
  });

  it('prefers explicit instanceId over legacy provider', () => {
    expect(
      ModelSelectionSchema.parse({
        provider: 'codex',
        instanceId: 'codex_personal',
        model: 'gpt-5-codex',
      }),
    ).toMatchObject({ instanceId: 'codex_personal' });
  });

  it('normalizes legacy object-shaped options into the canonical array', () => {
    expect(
      ProviderOptionSelectionsSchema.parse({
        effort: 'max',
        fastMode: true,
        emptyStr: '   ',
        nullish: null,
        nested: { foo: 1 },
      }),
    ).toEqual([
      { id: 'effort', value: 'max' },
      { id: 'fastMode', value: true },
    ]);
  });

  it('accepts provider option descriptors and model capabilities', () => {
    const descriptor = {
      id: 'thinking',
      label: 'Thinking',
      type: 'select' as const,
      options: [
        { id: 'low', label: 'Low' },
        { id: 'high', label: 'High', isDefault: true },
      ],
      promptInjectedValues: ['ultrathink'],
      role: 'reasoning' as const,
    };
    expect(ProviderOptionDescriptorSchema.parse(descriptor)).toEqual(descriptor);
    expect(ModelCapabilitiesSchema.parse({ optionDescriptors: [descriptor] })).toEqual({
      optionDescriptors: [descriptor],
    });
  });

  it('reads custom model settings with capabilities and emits canonical settings', () => {
    expect(
      readCustomModelEntries([
        ' bare ',
        { slug: 'named', name: ' Named ' },
        'bare',
        { slug: 'capable', capabilities: { optionDescriptors: [] } },
      ]),
    ).toEqual([
      { slug: 'bare', name: 'bare', capabilities: null },
      { slug: 'named', name: 'Named', capabilities: null },
      { slug: 'capable', name: 'capable', capabilities: { optionDescriptors: [] } },
    ]);
    expect(toCustomModelSetting({ slug: 'bare', name: 'bare', capabilities: null })).toBe('bare');
    expect(CustomModelSettingSchema.parse('bare')).toBe('bare');
  });

  it('normalizes model slugs and names like upstream model helpers', () => {
    expect(normalizeModelSlug('5.4', ProviderDriverKindSchema.parse('codex'))).toBe('gpt-5.4');
    expect(formatModelSlugName('openai/gpt-5-codex')).toBe('openai/GPT-5-Codex');
    expect(DEFAULT_MODEL).toBe('gpt-6.3-astra');
    expect(DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKindSchema.parse('codex')]).toBe(DEFAULT_MODEL);
  });
});

describe('ACP registry contracts', () => {
  it('accepts only official Registry icon URLs and safe agent IDs', () => {
    expect(officialAcpRegistryIconUrlForAgentId('antigravity-acp')).toBe(
      'https://cdn.agentclientprotocol.com/registry/v1/latest/antigravity-acp.svg',
    );
    expect(officialAcpRegistryIconUrlForAgentId('../antigravity-acp')).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        'https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg',
      ),
    ).toBe('https://cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg');
    expect(
      resolveOfficialAcpRegistryIconUrl(
        'https://cdn.agentclientprotocol.com.evil/registry/v1/latest/pi-acp.svg',
      ),
    ).toBeNull();
    expect(
      resolveOfficialAcpRegistryIconUrl(
        'https://user@cdn.agentclientprotocol.com/registry/v1/latest/pi-acp.svg',
      ),
    ).toBeNull();
  });

  it('decodes managed binary uninstall payloads and rejects unsafe agent IDs', () => {
    expect(
      AcpRegistryManagedBinaryUninstallInputSchema.parse({ agentId: '  example-agent  ' }),
    ).toEqual({ agentId: 'example-agent' });
    expect(
      AcpRegistryManagedBinaryUninstallResultSchema.parse({
        agentId: 'example-agent',
        removed: false,
      }),
    ).toEqual({ agentId: 'example-agent', removed: false });
    expect(
      AcpRegistryManagedBinaryUninstallInputSchema.safeParse({ agentId: '../example-agent' })
        .success,
    ).toBe(false);
    expect(AcpRegistrySearchInputSchema.safeParse({ query: 'x'.repeat(121) }).success).toBe(false);
  });

  it('defaults missing session management capabilities to false', () => {
    expect(
      AcpRegistryProbeResultSchema.parse({
        instanceId: 'codex',
        ready: true,
        icon: null,
        authMethods: [],
        models: [],
        currentModelId: null,
        configOptions: [],
      }).sessionManagement,
    ).toEqual({
      canList: false,
      canLoad: false,
      canResume: false,
      canLogout: false,
      canDelete: false,
      canConfigureProviders: false,
    });
  });
});

describe('provider settings contracts', () => {
  it('applies upstream provider settings defaults and binary path fallbacks', () => {
    expect(CodexSettingsSchema.parse({})).toEqual({
      enabled: true,
      binaryPath: 'codex',
      homePath: '',
      shadowHomePath: '',
      launchArgs: '',
      customModels: [],
    });
    expect(CodexSettingsSchema.parse({ binaryPath: '   ' }).binaryPath).toBe('codex');
    expect(ClaudeSettingsSchema.parse({})).toMatchObject({
      enabled: true,
      binaryPath: 'claude',
      idleCompaction: 'default',
      autoCompactWindow: '',
    });
    expect(ClaudeSettingsSchema.safeParse({ autoCompactWindow: '12345' }).success).toBe(false);
    expect(AntigravitySettingsSchema.parse({})).toMatchObject({
      enabled: false,
      authMethod: 'oauth-personal',
      apiKey: '',
    });
    expect(secretSettingsFields(AntigravitySettingsSchema)).toEqual(['apiKey']);
  });

  it('resolves provider enablement and idle compaction like upstream settings helpers', () => {
    const codex = ProviderInstanceConfigSchema.parse({ driver: 'codex' });
    const pi = ProviderInstanceConfigSchema.parse({ driver: 'pi' });
    const grok = ProviderInstanceConfigSchema.parse({ driver: 'grok', enabled: true });
    expect(resolveProviderInstanceEnabled(codex)).toBe(true);
    expect(resolveProviderInstanceEnabled(pi)).toBe(false);
    expect(resolveProviderInstanceEnabled(grok)).toBe(false);
    expect(
      resolveProviderInstanceEnabled(
        ProviderInstanceConfigSchema.parse({ driver: 'codex', enabled: false }),
      ),
    ).toBe(false);
    expect(
      resolveProjectProviderInstanceEnabled(
        {
          providerInstances: {},
          projectSettingsOverrides: {
            project: { providerInstances: { codex: { enabled: false } } },
          },
        },
        'project',
        ProviderInstanceIdSchema.parse('codex'),
      ),
    ).toBe(false);
    expect(
      resolveIdleCompaction(
        {
          providerInstances: {},
          compactIdleThreads: true,
          idleCompaction: 'off',
        },
        ProviderInstanceIdSchema.parse('claudeAgent'),
      ),
    ).toBe('off');
  });

  it('keys Codex MCP tool approvals stably', () => {
    const approval = CodexMcpToolApprovalSchema.parse({
      projectId: ' project-1 ',
      instanceId: 'codex',
      server: 't3-code',
      tool: 'shell',
    });
    expect(codexMcpToolApprovalKey(approval)).toBe('["project-1","codex","t3-code","shell"]');
  });
});

describe('provider policy and runtime contracts', () => {
  it('orders runtime modes and defaults user input multi-select', () => {
    expect(RuntimeModeSchema.parse('full-access')).toBe('full-access');
    expect(isRuntimeModeAbove('full-access', 'approval-required')).toBe(true);
    expect(isRuntimeModeAbove('approval-required', 'auto')).toBe(false);
    expect(isRuntimeModeAbove('full-access', undefined)).toBe(false);
    expect(
      UserInputQuestionSchema.parse({
        id: 'q1',
        header: 'Header',
        question: 'Question?',
        options: [{ label: 'Yes', description: 'desc' }],
      }).multiSelect,
    ).toBe(false);
  });

  it('requires token counts only for complete turn usage', () => {
    expect(
      TurnTokenUsageSchema.safeParse({
        usageScope: 'main_agent',
        hasSubagents: false,
        usageStatus: 'partial',
      }).success,
    ).toBe(true);
    expect(
      TurnTokenUsageSchema.safeParse({
        usageScope: 'main_agent',
        hasSubagents: false,
        usageStatus: 'complete',
      }).success,
    ).toBe(false);
    expect(
      TurnTokenUsageSchema.parse({
        usageScope: 'main_agent',
        hasSubagents: false,
        usageStatus: 'complete',
        inputTokens: 1,
        outputTokens: 2,
      }).usageStatus,
    ).toBe('complete');
  });
});
