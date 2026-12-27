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

## Architecture References

AFFiNE, Bitwarden, Notesnook, Anytype, AppFlowy, Steam Offline Mode, Electron safeStorage, and Joplin E2EE were used only as architecture and product-behavior references. No source code was copied from these projects in this rewrite.

## T3 Code source submodule

MemoFlow includes the complete [T3 Code repository](https://github.com/pingdotgg/t3code) at the commit recorded by the `vendor/t3code` Git submodule. T3 Code is copyright (c) 2026 T3 Tools Inc. The checkout retains the MIT license in `vendor/t3code/LICENSE`, the upstream trademark policy and third-party notices. The entries below describe earlier ports at their respective revisions.

- The model slug normalization helper in `packages/ai-contracts` is adapted from [T3 Code 1019012e5](https://github.com/pingdotgg/t3code/tree/1019012e50d385922e5ee283c3bf8611583d109c).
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

## T3 Code Tools & MCP subsystem (#1701)

- Source: https://github.com/pingdotgg/t3code/tree/41f850fdd9ecfa85bd321955c8bf7ffa20e204c5
- License: MIT, Copyright (c) 2026 T3 Tools Inc.
- Use: Provider/tool contracts (`agentTools.ts`, `provider.ts`) remain in `packages/ai-contracts/src/api/agent-tools.dto.ts`. The Tools settings logic (`toolsSettings.logic.ts`, `mcpServerForm.logic.ts`) and Tools UI components (`ToolsSettingsPanel.tsx` → `ToolsSettingsSection.vue`, `McpServerDialog.tsx`, `McpSignInDialog.tsx`) were translated to Vue 3 under `packages/app-vue/src/shared/components/tools/`; those Vue modules still exist on main but are currently orphaned — no host imports them after the Tools settings partition was retired, and they are retained only until a later cleanup slice removes them. The MCP discovery/secrets/gateway/OAuth modules and MCP session injection that this entry once recorded as ported (`AgentMcpServers.ts`, `mcpServerSecrets.ts`, `McpGateway.ts`, `McpGatewayHttp.ts`, `McpClientOAuth.ts`, `mcpGatewayPolicy.ts`, `mcpUpstreamDestination.ts`, `McpServerIcons.ts`, `resolveAgentTools.ts`) were retired together with the local MCP host during the T3 desktop migration, are no longer present on main, and are not ports of the current tree; Desktop now serves MCP through the upstream T3 pipeline instead.
- Use (issue #1718 Slice 1): Provider/instance/setup/policy/runtime/usage/ACP Registry/model-capability/settings schemas ported from `packages/contracts/src/{provider,providerInstance,providerPolicy,providerRuntime,providerSetup,providerUsageLimits,acpRegistry,agentTools,agentSessions,model,modelSelection,settings}.ts` into `packages/ai-contracts/src/`, with Effect Schema translated to MemoFlow's zod boundary without adding an Effect dependency. Framework-free client-runtime logic ported from `packages/client-runtime/src/{connection/*,errors/*,state/sharedSettings.ts,state/providerInstanceDisplay.ts,modelSearch.ts,modelTraits.ts,providerClients.ts,providerInstanceIds.ts,providerSubProviders.ts,providerSkills.ts,providerUpdateRequiredModels.ts}` and related pure helpers (`packages/shared/src/{searchRanking,semver,listFormat,markdownFrontmatter,model,String}.ts`, `packages/provider-core/src/{client,modelShortName}.ts`) into `packages/ai-client/src/`. T3 host application layers (orchestration-v2, SQLite persistence, auth/cloud/relay, git/pullRequest/issue/terminal/preview/speech/scheduledTasks) remain excluded. Upstream path and baseline SHA `41f850fdd9ecfa85bd321955c8bf7ffa20e204c5` are recorded in each ported file header.

## T3 Code Provider runtime engine (#1718 Slice 3)
