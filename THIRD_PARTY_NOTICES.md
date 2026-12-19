# Third-Party Notices

MemoFlow is open source under the [MIT License](LICENSE). This file records third-party software and brand assets adopted or studied by MemoFlow. Third-party components retain their upstream licenses, and brand marks remain trademarks of their respective owners.

## Inter

- Source: [The Inter Project](https://github.com/rsms/inter), via `@fontsource-variable/inter` 5.3.0.
- Use: The project showcase serves the unmodified variable Latin webfont locally.
- License: [SIL Open Font License 1.1](./showcase/assets/fonts/Inter-OFL.txt), distributed with the font.

## Better Auth

- Project: Better Auth
- Source: https://github.com/better-auth/better-auth
- Version used: 1.6.25
- License: MIT
- Use: Runtime dependency for cloud email/password, OAuth, session, bearer, and Prisma adapter functionality.

The distributed dependency retains its upstream license and copyright information.

## LobeHub Icons (@lobehub/icons)

- Project: LobeHub Icons
- Source: https://github.com/lobehub/lobe-icons (npm package `@lobehub/icons`)
- Version used: 5.23.1
- License: MIT (c) 2023 LobeHub
- Use: Path data of the Codex, Claude, DeepSeek and Mastra monochrome brand marks (package files `es/Codex/components/Mono.mjs`, `es/Claude/components/Mono.mjs`, `es/DeepSeek/components/Mono.mjs`, `es/Mastra/components/Mono.mjs`) is copied verbatim into `packages/ai-ui/src/components/agent-brand-glyphs.ts` for the `AgentDriverIcon` component (#457). No package code or React components are distributed; only the SVG path data of the four marks is reproduced. Retrieval evidence, exact upstream URLs and license notes: [`AgentDriverIcon.SOURCES.md`](packages/ai-ui/src/components/AgentDriverIcon.SOURCES.md).

Upstream license text (npm package `LICENSE`, verbatim):

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The MIT license covers the copyright of these icon assets and their
redistribution. The Codex, Claude, DeepSeek and Mastra marks themselves remain
trademarks of their respective owners (OpenAI, Anthropic, DeepSeek, Mastra);
MemoFlow displays them only to identify the corresponding agent integrations
and claims no endorsement.

## Pi coding agent brand assets (official press kit)

- Project: Pi (coding agent) — Earendil Inc. & Contributors
- Source: official press kit at https://pi.dev/press-kit (square badge mark `https://pi.dev/favicon.svg`)
- License: MIT, declared on the press-kit page itself, which states: "Earendil Inc. & Contributors — Press Kit — MIT License"
- Use: The three path segments of the monochrome square badge mark are copied verbatim into `packages/ai-ui/src/components/agent-brand-glyphs.ts` for the `pi` driver of the `AgentDriverIcon` component (#457). The badge's original explicit light/dark fills are rendered with `currentColor` instead; the geometry is unmodified. Retrieval evidence and notes: [`AgentDriverIcon.SOURCES.md`](packages/ai-ui/src/components/AgentDriverIcon.SOURCES.md).

The press kit declares its assets MIT-licensed with the attribution above, but the
page does not reprint the license text. To keep the full grant and disclaimer
available, the standard MIT License terms are reproduced below as the terms the
press kit invokes through its own MIT declaration. The attribution line follows the
press kit's verifiable byline, "Earendil Inc. & Contributors" (the page states no
copyright year). This is the standard MIT wording, not a verbatim copy of any
press-kit document; the wording was cross-checked against the `earendil-works/pi`
repository LICENSE, whose copyright line (Copyright (c) 2025 Mario Zechner) covers
that repository's code and is not asserted here as the copyright of the press-kit
artwork.

```text
MIT License

Copyright (c) Earendil Inc. & Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The Pi logo remains a trademark of Earendil Inc.; MemoFlow displays it only to
identify the Pi coding agent integration and claims no endorsement.

## Architecture References

AFFiNE, Bitwarden, Notesnook, Anytype, AppFlowy, Steam Offline Mode, Electron safeStorage, and Joplin E2EE were used only as architecture and product-behavior references. No source code was copied from these projects in this rewrite.

## T3 Code source submodule

MemoFlow includes the complete [T3 Code repository](https://github.com/pingdotgg/t3code) at the commit recorded by the `vendor/t3code` Git submodule. T3 Code is copyright (c) 2026 T3 Tools Inc. The checkout retains the MIT license in `vendor/t3code/LICENSE`, the upstream trademark policy and third-party notices. The entries below describe earlier ports at their respective revisions.

## T3 Code Composer & Chat Timeline Projection

- Source: https://github.com/pingdotgg/t3code (revisions `f9b19a7f8` and `0b42e2e2febf51627d6c150be686c02d26ef2739`).
- Use:
  - Adapted the custom atomic inline mention and attachment-path prompt patterns to MemoFlow Vue and native Agent runtime.
  - Adapted ComposerSurface Shell/Host/Main, FooterControls and PrimaryActions to Vue 3 in `AIFooterComposerSurface.vue`, `AIFooterComposerFooterControls.vue` and `AIFooterComposerPrimaryActions.vue` from revision `0b42e2e2febf51627d6c150be686c02d26ef2739`.
  - Adapted visible text reading anchors, near-end follow/re-arm, disclosure preservation and bounded per-conversation position memory from `lib/preserveReadingPosition.ts`, `components/chat/MessagesTimeline.tsx` and `components/chat/timelineScrollAnchoring.ts` into `packages/ai-ui/src/composables/useTimelineScrollAnchoring.ts` (same fixed revision; MIT notice below).
  - Adapted the pure chat timeline/turn projection (`MessagesTimeline.logic.ts`), work-group/working row presentation (`TimelineWorkGroupRows.tsx`, `TimelineWorkEntryRow.tsx`), shared `secondTick` clock (`clock.ts`), and duration formatting (`orchestrationTimingCopy.ts`) into `packages/ai-ui/src/composables/agentActivity.ts`, `packages/ai-ui/src/components/AIWorkGroupRows.vue`, and `packages/ai-ui/src/components/AIMessagePanel.vue`.
  - Faithfully ported the fold/group/order/active-tools projection from `apps/web/src/components/chat/MessagesTimeline.logic.ts` at revision `59c38681cac474c9e627559c501ee8d7d59e6ed5` into `packages/ai-ui/src/t3-parity/MessagesTimeline.logic.ts`, with the upstream logic and active-tools tests adapted to Vitest under the same directory. The source hashes and scope are recorded in `packages/ai-ui/src/t3-parity/UPSTREAM.md` (#1165 P3 slice A).

- [T3 Code 1019012e5](https://github.com/pingdotgg/t3code/tree/1019012e50d385922e5ee283c3bf8611583d109c) (MIT, Copyright (c) 2026 T3 Tools Inc., license below).
  - Reused `normalizeCustomModelSlug` and adapted `readCustomModelEntries`, its test and `providerModelsFromSettings` from `packages/shared/src/model.ts`, `model.test.ts` and `packages/provider-core/src/server/snapshotProbe.ts`. Native model identifiers use `id` and only reported options are exposed.
  - Reused `countSegments` and `selectMatch` from `apps/server/src/orchestration-v2/ThreadFind.ts` and adapted the reading-position test in `ThreadFind.test.ts` for Vue.
- Source for model preferences, queued messages and in-thread find: [pingdotgg/t3code at e783df705](https://github.com/pingdotgg/t3code/tree/e783df705d01577366c19e6bb2743c1386b07261) (MIT, Copyright (c) 2026 T3 Tools Inc., license below).
  - Ported history rendering, serialized cost, omission metadata and selection from `packages/provider-core/src/server/handoffBudget.ts` into `packages/ai/src/server/t3-engine/handoff-budget.ts` with local types and ES2020 array operations.
  - Copied the shared search ranking, thread search, block tags, client-runtime model search and associated tests into `packages/ai-ui/src/t3-parity` with local imports, Vitest and formatting. The web model ordering module uses the existing Effect 3 API names and string instance IDs.
  - Copied the title matcher and its test from `packages/client-runtime/src/state/threadSearch.ts` and `threadSearch.test.ts`, with the string helpers from `packages/shared/src/path.ts` and `paletteSearch.ts`, for the conversation sidebar.
  - Translated queue disclosure, reordering, the edit-latest shortcut and the open-question guard from `QueuedRunsControl.tsx`, `queuedRunEdit.ts` and the shared keybindings into the local Vue composer.
  - Copied the instance tab, initials and contrast functions from `providerInstanceDisplay.ts` and the grapheme cutter from `String.ts`. Adapted `ProviderInstanceIcon.tsx` to Vue and local driver artwork.
  - Adapted model row badges, provider navigation, focus changes and composition handling from `ModelListRow.tsx`, `ModelPickerContent.tsx`, `ProviderModelPicker.tsx` and `ProviderModelPicker.composition.browser.test.tsx` to Vue events and Vitest.
  - Adapted the picker rail action and lazy shared wizard from `ModelPickerSidebar.tsx` and `ComposerAddProviderDialog.tsx` to the Vue host.
  - Adapted folded message reveal from `TimelineUserMessageRow.tsx`, the find highlight theme from `apps/web/src/index.css` and the viewport reader from `threadFindPosition.ts`.
  - Reused the framework-independent parts of `ProviderModelsSection.tsx`, `ModelPickerContent.tsx`, `threadFind.ts`, `threadFindHighlights.ts` and `ThreadFindBar.tsx`. Vue bindings use local Agent identity, timeline rows and Markdown controls.

## T3 Code Composer, Sidebar, and List Motion

- Source: https://github.com/pingdotgg/t3code (revisions f9b19a7f8 and 0b42e2e2febf51627d6c150be686c02d26ef2739, files `apps/web/src/components/Sidebar.motion.ts`, `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `apps/web/src/components/Sidebar.logic.ts`).
- Use: Adapted the custom atomic inline mention and attachment-path prompt patterns, `createSidebarListMotion` DOM/WAAPI list animation logic, and `SidebarThreadRow` row layout / status resolution patterns to MemoFlow Vue composables and components (`packages/ai-ui/src/composables/sidebarListMotion.ts`, `packages/ai-ui/src/components/AIConversationSidebarRow.vue`, `packages/ai-ui/src/composables/useDurableConversationAttention.ts`).

- License: MIT.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

```

## T3 Code P1 parity test assets (#1165)

- Source: https://github.com/pingdotgg/t3code/tree/59c38681cac474c9e627559c501ee8d7d59e6ed5
- License: MIT, Copyright (c) 2026 T3 Tools Inc.; complete license retained in `packages/ai-ui/tests/t3-parity/LICENSE`.
- Use: original test execution exports from `MessagesTimeline.logic.test.ts` and public-summary replay inputs adapted from `CodexAdapterV2.test.ts`; source hashes and changes are recorded in the parity assets and canonical port ledger. No React or Effect runtime is embedded in MemoFlow.

## T3 Code Tools & MCP subsystem (#1701)

- Source: https://github.com/pingdotgg/t3code/tree/41f850fdd9ecfa85bd321955c8bf7ffa20e204c5
- License: MIT, Copyright (c) 2026 T3 Tools Inc.
- Use: Tools settings logic (`toolsSettings.logic.ts`, `mcpServerForm.logic.ts`), Tools UI components (`ToolsSettingsPanel.tsx` → `ToolsSettingsSection.vue`, `McpServerDialog.tsx`, `McpSignInDialog.tsx` translated to Vue 3 SFCs in `packages/app-vue/src/shared/components/tools/`), contracts (`agentTools.ts`, `provider.ts`), MCP discovery/secrets/gateway/OAuth (`AgentMcpServers.ts`, `mcpServerSecrets.ts`, `McpGateway.ts`, `McpGatewayHttp.ts`, `McpClientOAuth.ts`, `mcpGatewayPolicy.ts`, `mcpUpstreamDestination.ts`, `McpServerIcons.ts`, `resolveAgentTools.ts`), and MCP session injection ported and adapted to MemoFlow's Electron/PowerSync/Vue host boundaries.
- Use (issue #1718 Slice 1): Provider/instance/setup/policy/runtime/usage/ACP Registry/model-capability/settings schemas ported from `packages/contracts/src/{provider,providerInstance,providerPolicy,providerRuntime,providerSetup,providerUsageLimits,acpRegistry,agentTools,agentSessions,model,modelSelection,settings}.ts` into `packages/ai-contracts/src/`, with Effect Schema translated to MemoFlow's zod boundary without adding an Effect dependency. Framework-free client-runtime logic ported from `packages/client-runtime/src/{connection/*,errors/*,state/sharedSettings.ts,state/providerInstanceDisplay.ts,modelSearch.ts,modelTraits.ts,providerClients.ts,providerInstanceIds.ts,providerSubProviders.ts,providerSkills.ts,providerUpdateRequiredModels.ts}` and related pure helpers (`packages/shared/src/{searchRanking,semver,listFormat,markdownFrontmatter,model,String}.ts`, `packages/provider-core/src/{client,modelShortName}.ts`) into `packages/ai-client/src/`, replacing the earlier `packages/ai-ui/src/t3-parity/` copies. T3 host application layers (orchestration-v2, SQLite persistence, auth/cloud/relay, git/pullRequest/issue/terminal/preview/speech/scheduledTasks) remain excluded. Upstream path and baseline SHA `41f850fdd9ecfa85bd321955c8bf7ffa20e204c5` are recorded in each ported file header.

## T3 Code Provider settings UI (#1718 Slice 2)

- Source: https://github.com/pingdotgg/t3code/tree/41f850fdd9ecfa85bd321955c8bf7ffa20e204c5
- License: MIT, Copyright (c) 2026 T3 Tools Inc.
- Use: Provider add/edit UI components translated to Vue 3 SFCs and workflow logic ported from `apps/web/src/components/settings/{AddProviderInstanceDialog.tsx,AddProviderInstanceDialog.logic.ts,AddProviderInstanceWizardSteps.tsx,ProviderWizardAuthenticationStep.tsx,ProviderSettingsPanel.tsx,ProviderSettingsPanel.logic.ts,ProviderSettingsForm.tsx,ProviderSetupSection.tsx,ProviderAuthenticationSection.tsx,ProviderModelsSection.tsx}` into `packages/setting-ui/src/components/` and `packages/ai-ui/src/components/ProviderModelsSection.vue`. Provider settings form metadata annotations were added to the Slice 1 `packages/ai-contracts/src/settings.ts` schemas. Upstream path and baseline SHA `41f850fdd9ecfa85bd321955c8bf7ffa20e204c5` are recorded in each ported file header. T3 host server layers (orchestration-v2, SQLite persistence, auth/cloud/relay, git/pullRequest/issue/terminal/preview/speech/scheduledTasks) remain excluded; MemoFlow maps the UI onto its local Agent registry and safeStorage host ports.

## T3 Code Provider runtime engine (#1718 Slice 3)

- Source: https://github.com/pingdotgg/t3code/tree/41f850fdd9ecfa85bd321955c8bf7ffa20e204c5
- License: MIT, Copyright (c) 2026 T3 Tools Inc.
- Use: Provider runtime drivers and protocol boundaries consolidated into `packages/ai/src/server/t3-engine/` from `packages/effect-acp/src/*`, `packages/effect-codex-app-server/src/*`, `packages/provider-core/src/*`, `packages/provider-acp/src/server/*`, `packages/provider-acp-registry/src/server/*`, `packages/provider-pi/src/server/*`, `apps/server/src/provider/{builtInDrivers.ts,Drivers/*,acp/*}`, `apps/server/src/orchestration-v2/Adapters/{CodexAdapterV2,ClaudeAdapterV2}.ts`, and `apps/server/src/mcp/*`. The Effect runtime and `@effect/platform-node` are not embedded; ACP wire encoding uses `@agentclientprotocol/sdk` 1.9.0 and Codex/Pi framing uses MemoFlow's bounded Node stdio transport. Legacy `acp-driver.ts` and `local-agent-runtime*.ts` retired. T3 host layers (orchestration-v2, SQLite persistence, auth/cloud/relay, git/pullRequest/issue/terminal/preview/speech/scheduledTasks) remain excluded; MemoFlow business ownership and local Profile/safeStorage boundaries are preserved. Upstream paths and baseline SHA `41f850fdd9ecfa85bd321955c8bf7ffa20e204c5` are recorded in file headers and `packages/ai/src/server/t3-engine/THIRD_PARTY_NOTICES.md`.
