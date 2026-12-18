/**
 * Differential regression tests for the framework-free T3 Code client-runtime
 * logic moved into ai-client and aligned to baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5.
 */
import { describe, expect, it } from 'vitest';
import {
  AVAILABLE_CONNECTION_STATE,
  buildTraitsTriggerDisplay,
  connectionStatusText,
  connectionStatusTitle,
  deriveAvailableInstanceId,
  deriveInstanceId,
  failProviderWorkspaceSnapshotRefresh,
  formatProviderUpdateRequiredNotice,
  getDescriptorStringValue,
  getPromptControlledTraits,
  getProviderClient,
  getProviderSlashCommandsForSlashMenu,
  getProviderSkillsForSlashMenu,
  getTraitSelectChange,
  groupModelsBySubProvider,
  insertRankedSearchResult,
  isProviderWorkspaceSnapshotScanning,
  normalizeProviderAccentColor,
  normalizeSearchQuery,
  planProviderWorkspaceSnapshotRefresh,
  presentConnectionState,
  providerClients,
  providerInstanceInitials,
  providerModelKey,
  providerSkillInstructions,
  providerUpdateChannelLags,
  rankModelPickerSearch,
  resolveModelShortName,
  resolveProviderInstanceDisplayName,
  resolveProviderInstanceInitials,
  resolveProviderSkillsForCwd,
  sanitizeThreadErrorMessage,
  scoreModelPickerSearch,
  scoreQueryMatch,
  scoreSubsequenceMatch,
  selectableProviderOptionChoices,
  serviceTierSpeed,
  sortModelsForProviderInstance,
  sortProviderModelItems,
  shouldShowInstanceBadge,
  supportsSharedSettingsSync,
} from './index';

describe('model picker search (upstream client-runtime/modelSearch)', () => {
  it('ranks exact token matches ahead of fuzzier matches', () => {
    const model = {
      driverKind: 'opencode',
      providerDisplayName: 'opencode',
      name: 'Claude Opus 4.7',
      subProvider: 'GitHub Copilot',
    };
    const exactScore = scoreModelPickerSearch(model, 'copilot opus');
    const fuzzyScore = scoreModelPickerSearch(model, 'coplt op');
    expect(exactScore).not.toBeNull();
    expect(fuzzyScore).not.toBeNull();
    expect(exactScore!).toBeLessThan(fuzzyScore!);
  });

  it('matches accents whether they are precomposed or decomposed', () => {
    const model = { driverKind: 'pi', providerDisplayName: 'Pi', name: 'Caf\u00e9 Pro' };
    expect(scoreModelPickerSearch(model, 'Cafe\u0301 Pro')).not.toBeNull();
    expect(
      scoreModelPickerSearch({ ...model, name: 'Cafe\u0301 Pro' }, 'Caf\u00e9 Pro'),
    ).not.toBeNull();
  });

  const catalog = [
    { driverKind: 'claudeAgent', providerDisplayName: 'Claude', name: 'Claude Opus 5.5' },
    { driverKind: 'claudeAgent', providerDisplayName: 'Claude', name: 'Claude Opus 5' },
    { driverKind: 'claudeAgent', providerDisplayName: 'Claude', name: 'Claude Opus 4.8' },
    { driverKind: 'claudeAgent', providerDisplayName: 'Claude', name: 'Claude Opus 4.6' },
    { driverKind: 'codex', providerDisplayName: 'Codex', name: 'GPT-6 Sol' },
    { driverKind: 'codex', providerDisplayName: 'Codex', name: 'GPT-6.1 Sol' },
    {
      driverKind: 'opencode',
      providerDisplayName: 'OpenCode',
      name: 'Kimi K3',
      subProvider: 'Moonshot',
    },
    { driverKind: 'opencode', providerDisplayName: 'OpenCode', name: 'Big Pickle' },
  ];
  const search = (query: string) =>
    rankModelPickerSearch(catalog, query, (model) => model).map((model) => model.name);

  it('ranks version tokens and exact names like upstream', () => {
    expect(search('opus 4')).toEqual(['Claude Opus 4.8', 'Claude Opus 4.6']);
    expect(search('opus 5.')).toEqual(['Claude Opus 5.5']);
    expect(search('gpt-6 sol').slice(0, 2)).toEqual(['GPT-6 Sol', 'GPT-6.1 Sol']);
    expect(search('claude opus 5').slice(0, 2)).toEqual(['Claude Opus 5', 'Claude Opus 5.5']);
  });

  it('weighs provider matches the same whether or not a model has a sub-provider', () => {
    expect(search('opencode')).toEqual(['Kimi K3', 'Big Pickle']);
    expect(
      rankModelPickerSearch(
        [
          { driverKind: 'acp', providerDisplayName: 'Network', name: 'Beta' },
          { driverKind: 'acp', providerDisplayName: 'Work', name: 'Alpha', subProvider: 'Acme' },
        ],
        'work',
        (model) => model,
      ).map((model) => model.name),
    ).toEqual(['Alpha', 'Beta']);
  });

  it('keeps shared search-ranking behavior', () => {
    expect(normalizeSearchQuery('  @/Foo.Bar ')).toBe('@/foo.bar');
    expect(
      scoreQueryMatch({
        value: 'gh-fix-ci',
        query: 'fix',
        exactBase: 0,
        prefixBase: 10,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers: ['-'],
      }),
    ).toBeLessThan(
      scoreQueryMatch({
        value: 'highfixci',
        query: 'fix',
        exactBase: 0,
        prefixBase: 10,
        boundaryBase: 20,
        includesBase: 30,
        boundaryMarkers: ['-'],
      })!,
    );
    expect(scoreSubsequenceMatch('ghfixci', 'gfc')).toBeLessThan(
      scoreSubsequenceMatch('github-fix-ci', 'gfc')!,
    );
    const ranked = [
      { item: 'b', score: 20, tieBreaker: 'b' },
      { item: 'd', score: 40, tieBreaker: 'd' },
    ];
    insertRankedSearchResult(ranked, { item: 'a', score: 10, tieBreaker: 'a' }, 2);
    insertRankedSearchResult(ranked, { item: 'c', score: 30, tieBreaker: 'c' }, 2);
    expect(ranked.map((entry) => entry.item)).toEqual(['a', 'b']);
  });
});

describe('model ordering and traits', () => {
  it('sorts models by saved order, favorites and original order', () => {
    const models = [{ slug: 'c' }, { slug: 'a' }, { slug: 'b' }];
    expect(sortModelsForProviderInstance(models, { modelOrder: ['b'] }).map((m) => m.slug)).toEqual(
      ['b', 'c', 'a'],
    );
    expect(
      sortModelsForProviderInstance(models, {
        modelOrder: ['b'],
        favoriteModels: ['a'],
        groupFavorites: true,
      }).map((m) => m.slug),
    ).toEqual(['a', 'b', 'c']);
    const items = [
      { instanceId: 'one', slug: 'a' },
      { instanceId: 'two', slug: 'a' },
      { instanceId: 'one', slug: 'b' },
    ];
    expect(providerModelKey('one', 'a')).toBe('one:a');
    expect(
      sortProviderModelItems(items, {
        instanceOrder: ['two'],
        favoriteModelKeys: ['one:b'],
        groupFavorites: true,
      }).map((item) => providerModelKey(item.instanceId, item.slug)),
    ).toEqual(['one:b', 'two:a', 'one:a']);
  });

  it('labels reasoning traits without inventing a selection', () => {
    const cases = [
      { currentValue: undefined, defaultValue: undefined, value: null, label: 'Thinking' },
      { currentValue: undefined, defaultValue: 'high', value: 'high', label: 'High' },
      { currentValue: 'low', defaultValue: undefined, value: 'low', label: 'Low' },
      { currentValue: 'max', defaultValue: 'high', value: 'max', label: 'Max' },
      { id: 'effort', currentValue: undefined, defaultValue: undefined, value: null, label: '' },
    ];
    for (const input of cases) {
      const descriptor = {
        id: input.id ?? 'thinking',
        label: 'Thinking',
        type: 'select' as const,
        options: ['low', 'high', 'max'].map((id) => ({
          id,
          label: id[0]!.toUpperCase() + id.slice(1),
          ...(id === input.defaultValue ? { isDefault: true } : {}),
        })),
        ...(input.currentValue ? { currentValue: input.currentValue } : {}),
      };
      expect(
        buildTraitsTriggerDisplay({
          descriptors: [descriptor],
          primarySelectDescriptorId: descriptor.id,
          ultrathinkPromptControlled: false,
        }).label,
      ).toBe(input.label);
      expect(getDescriptorStringValue(descriptor)).toBe(input.value);
    }
  });

  it('keeps the Fast indicator when custom tier labels are translated', () => {
    expect(
      buildTraitsTriggerDisplay({
        descriptors: [
          {
            id: 'serviceTier',
            label: 'Velocidad',
            type: 'select',
            options: [
              { id: 'default', label: 'Estándar', isDefault: true },
              { id: 'fast', label: 'Rápido' },
            ],
            currentValue: 'fast',
          },
        ],
        primarySelectDescriptorId: null,
        ultrathinkPromptControlled: false,
      }),
    ).toMatchObject({ label: 'Rápido', speedIcon: 'fast' });
    expect(serviceTierSpeed({ id: 'priority', label: 'Priority' })).toBe('fast');
    expect(serviceTierSpeed({ id: 'ultrafast', label: 'Ultra' })).toBe('ultrafast');
    expect(serviceTierSpeed({ id: 'default', label: 'Default' })).toBeNull();
  });

  it('filters prompt-injected option choices', () => {
    expect(
      selectableProviderOptionChoices({
        id: 'thinking',
        label: 'Thinking',
        type: 'select',
        options: [
          { id: 'low', label: 'Low' },
          { id: 'ultrathink', label: 'Ultrathink' },
        ],
        promptInjectedValues: ['ultrathink'],
      }),
    ).toEqual([{ id: 'low', label: 'Low' }]);
  });

  it('handles prompt-controlled traits and selection changes', () => {
    const descriptors = [
      {
        id: 'thinking',
        label: 'Thinking',
        type: 'select' as const,
        options: [
          { id: 'low', label: 'Low' },
          { id: 'ultrathink', label: 'Ultrathink' },
        ],
        promptInjectedValues: ['ultrathink'],
        currentValue: 'low',
      },
    ];
    const selected = {
      ...getPromptControlledTraits(descriptors, 'Ultrathink: solve it'),
      descriptors,
    };
    expect(selected.ultrathinkPromptControlled).toBe(true);
    const change = getTraitSelectChange(selected, descriptors[0]!, 'Ultrathink:\nsolve it', 'low');
    expect(change).toEqual({
      prompt: 'solve it',
      modelOptions: [{ id: 'thinking', value: 'low' }],
    });
  });
});

describe('provider instance helpers', () => {
  it('derives collision-free instance ids without exceeding the slug limit', () => {
    const derive = (label: string) => `acpRegistry_${label}`;
    const existing = new Set(['acpRegistry_gemini', 'acpRegistry_gemini_2']);
    expect(deriveAvailableInstanceId(derive, 'gemini', existing)).toBe('acpRegistry_gemini_3');
    const longBase = `acpRegistry_${'a'.repeat(48)}`;
    expect(deriveAvailableInstanceId(() => longBase, 'ignored', new Set([longBase]))).toHaveLength(
      62,
    );
    expect(deriveInstanceId('codex', 'My Work')).toBe('codex_my_work');
    expect(deriveInstanceId('codex', '   ')).toBe('');
  });

  it('groups models by sub-provider order', () => {
    const models = [{ id: 'a', sub: 'x' }, { id: 'b' }, { id: 'c', sub: 'y' }];
    const grouped = groupModelsBySubProvider(
      models,
      [{ name: 'y' }, { name: 'z' }],
      (model) => model.sub,
    );
    expect(grouped.ungrouped).toEqual([{ id: 'a', sub: 'x' }, { id: 'b' }]);
    expect(grouped.groups.map((group) => [group.subProvider, group.models])).toEqual([
      ['y', [{ id: 'c', sub: 'y' }]],
      ['z', []],
    ]);
  });

  it('resolves provider instance display names, initials and badges', () => {
    expect(resolveProviderInstanceDisplayName({ instanceId: 'codex', driver: 'codex' })).toBe(
      'Codex',
    );
    expect(
      resolveProviderInstanceDisplayName({
        instanceId: 'codex_work',
        driver: 'codex',
        displayName: 'Codex',
      }),
    ).toBe('Codex Work');
    expect(providerInstanceInitials('Codex (hub)')).toBe('CH');
    expect(providerInstanceInitials("Theo's Codex")).toBe('TC');
    expect(providerInstanceInitials('ClaudeProx')).toBe('CP');
    expect(normalizeProviderAccentColor(' #6469da ')).toBe('#6469da');
    expect(normalizeProviderAccentColor('url(x)')).toBeUndefined();
    const entries = [
      { driverKind: 'codex', enabled: true, instanceId: 'a', displayName: 'Personal' },
      { driverKind: 'codex', enabled: true, instanceId: 'b', displayName: 'Work' },
    ];
    expect(shouldShowInstanceBadge(entries[0]!, entries)).toBe(true);
    expect(shouldShowInstanceBadge(entries[0]!, [entries[0]!])).toBe(false);
    expect(resolveProviderInstanceInitials(entries[0]!, entries)).toBe('PE');
  });
});

describe('provider skills and workspace snapshots', () => {
  it('extracts instruction bodies from markdown frontmatter', () => {
    expect(
      providerSkillInstructions({
        contents: '---\nname: verify\ndescription: Verification reminder\n---\nRun checks.\n',
        truncated: false,
      }),
    ).toBe('Run checks.');
    expect(
      providerSkillInstructions({
        contents: '\uFEFF---\r\nname: v\r\n...\r\nRead diff.\r\n',
        truncated: false,
      }),
    ).toBe('Read diff.');
    expect(
      providerSkillInstructions({ contents: 'Read diff.\n\n---\n\nRun checks.', truncated: false }),
    ).toBe('Read diff.\n\n---\n\nRun checks.');
    expect(
      providerSkillInstructions({ contents: '---\nname: empty\n---\n', truncated: false }),
    ).toBeNull();
    expect(providerSkillInstructions({ contents: 'partial', truncated: true })).toBeNull();
    expect(providerSkillInstructions({ contents: '', truncated: false, exists: false })).toBeNull();
  });

  it('handles slash menu dedupe and native command shadowing', () => {
    const enabledSkill = {
      name: 'babysit-pr',
      path: '/Users/matt/.agents/skills/babysit-pr/SKILL.md',
      enabled: true,
    };
    expect(
      getProviderSkillsForSlashMenu(
        [
          {
            name: 'babysit-pr',
            path: '/Users/matt/.codex/skills/babysit-pr/SKILL.md',
            enabled: false,
          },
          enabledSkill,
        ],
        true,
      ),
    ).toEqual([enabledSkill]);
    const skills = [
      { name: 'pstack:bro', path: '/plugins/pstack/skills/bro/SKILL.md', enabled: true },
    ];
    const slashCommands = [{ name: 'pstack:bro' }, { name: 'compact' }];
    expect(
      getProviderSlashCommandsForSlashMenu(slashCommands, skills, 'claudeAgent', false),
    ).toEqual([{ name: 'compact' }]);
    expect(
      getProviderSlashCommandsForSlashMenu(slashCommands, skills, 'antigravity', false),
    ).toEqual([{ name: 'compact' }]);
    expect(getProviderSlashCommandsForSlashMenu(slashCommands, skills, 'antigravity')).toEqual(
      slashCommands,
    );
  });

  it('resolves cwd snapshots and snapshot refresh planning', () => {
    const provider = {
      instanceId: 'codex',
      driver: 'codex',
      models: [],
      slashCommands: [{ name: 'global' }],
      skills: [{ name: 'global', path: '/global/SKILL.md', enabled: true }],
      workspaceSnapshots: [
        {
          cwd: '/workspace/project-a',
          checkedAt: '2026-01-01T00:01:00.000Z',
          slashCommands: [{ name: 'project' }],
          skills: [{ name: 'project', path: '/workspace/project-a/SKILL.md', enabled: true }],
        },
      ],
    };
    expect(resolveProviderSkillsForCwd(provider, '/workspace/project-a')).toEqual([
      { name: 'project', path: '/workspace/project-a/SKILL.md', enabled: true },
    ]);
    expect(resolveProviderSkillsForCwd(provider, '/workspace/project-b')).toEqual(provider.skills);

    const noSnapshot = { ...provider, workspaceSnapshots: [] };
    const planned = planProviderWorkspaceSnapshotRefresh(
      {
        requestedAt: null,
        retryNotBefore: null,
        failedAttempts: 0,
        hadSnapshot: false,
        snapshotPending: false,
      },
      noSnapshot,
      '/workspace/project-a',
      1000,
    );
    expect(planned).toMatchObject({ refresh: true, recheckAt: null });
    expect(isProviderWorkspaceSnapshotScanning(planned.state)).toBe(true);
    const failed = failProviderWorkspaceSnapshotRefresh(planned.state, 1000, 1000);
    expect(failed).toMatchObject({ requestedAt: null, retryNotBefore: 11_000, failedAttempts: 1 });
  });
});

describe('provider update notices and presets', () => {
  it('formats update notices and channel lag exactly like upstream', () => {
    const provider = {
      driver: 'claudeAgent',
      updateRequiredModels: [{ slug: 'm', name: 'Claude Opus 5.5', minVersion: '1.2.3' }],
      versionAdvisory: { latestVersion: '1.2.0' },
    };
    expect(providerUpdateChannelLags(provider)).toBe(true);
    expect(formatProviderUpdateRequiredNotice(provider)).toBe(
      'Using Claude Opus 5.5 requires Claude Code v1.2.3 or newer, but the newest this install can update to is v1.2.0. Install Claude Code another way or wait for a newer release.',
    );
    expect(
      formatProviderUpdateRequiredNotice({
        driver: 'codex',
        updateRequiredModels: [],
      }),
    ).toBeNull();
  });

  it('exposes the T3 provider preset catalog and model short names', () => {
    expect(providerClients.definitions.length).toBe(10);
    expect(getProviderClient('codex')?.label).toBe('Codex');
    expect(getProviderClient('unknown')).toBeUndefined();
    expect(resolveModelShortName({ name: 'Anthropic: Claude Sonnet 4.6' }, 'codex')).toBe(
      'Sonnet 4.6',
    );
    expect(
      resolveModelShortName({ name: 'Claude Opus 5.5', shortName: 'Opus' }, 'claudeAgent'),
    ).toBe('Opus');
  });
});

describe('connection status and error presentation', () => {
  it('maps supervisor state to connection phases and status text', () => {
    expect(presentConnectionState(AVAILABLE_CONNECTION_STATE)).toEqual({
      phase: 'available',
      error: null,
      traceId: null,
    });
    const reconnecting = presentConnectionState({
      ...AVAILABLE_CONNECTION_STATE,
      phase: 'backoff',
      lastFailure: {
        _tag: 'ConnectionTransientError',
        reason: 'network',
        detail: 'socket closed',
        message: 'socket closed',
        traceId: 'trace-1',
      },
    });
    expect(reconnecting).toEqual({
      phase: 'reconnecting',
      error: 'socket closed',
      traceId: 'trace-1',
    });
    expect(connectionStatusText(reconnecting)).toBe(
      'Failed to connect. Reconnecting... Reason: socket closed',
    );
    expect(connectionStatusTitle(reconnecting)).toBe('Failed to connect. Reconnecting...');
    const approval = presentConnectionState({
      ...AVAILABLE_CONNECTION_STATE,
      phase: 'connecting',
      lastFailure: {
        _tag: 'ConnectionTransientError',
        reason: 'approval-pending',
        detail: 'Waiting for approval on the host',
        message: 'Waiting for approval on the host',
      },
    });
    expect(approval).toMatchObject({ phase: 'reconnecting', awaitingApproval: true });
    expect(connectionStatusTitle(approval)).toBe('Waiting for approval');
  });

  it('identifies transport errors and supports shared settings sync', () => {
    expect(sanitizeThreadErrorMessage('Socket is not connected')).toBeNull();
    expect(sanitizeThreadErrorMessage('Provider rejected')).toBe('Provider rejected');
    expect(
      supportsSharedSettingsSync({ connection: { phase: 'connected' }, serverConfig: {} }),
    ).toBe(true);
    expect(supportsSharedSettingsSync({ connection: { phase: 'offline' }, serverConfig: {} })).toBe(
      false,
    );
  });
});
