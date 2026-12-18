# Local Agent engine sources (T3 Code baseline 41f850f)

MemoFlow's single provider runtime engine lives under
`packages/ai/src/server/t3-engine/` and consolidates the earlier BYOA ports into
one subdomain at T3 Code baseline
`41f850fdd9ecfa85bd321955c8bf7ffa20e204c5`.

Upstream: https://github.com/pingdotgg/t3code/tree/41f850fdd9ecfa85bd321955c8bf7ffa20e204c5

License: MIT, Copyright (c) 2026 T3 Tools Inc. (full license text below).

## Slice 3 ported / adapted file map

- `effect-acp/` — `packages/effect-acp/src/_internal/stdio.ts`,
  `packages/effect-acp/src/errors.ts`, `packages/effect-acp/src/protocol.ts`.
- `effect-codex-app-server/` — `packages/effect-codex-app-server/src/client.ts`,
  `packages/effect-codex-app-server/src/protocol.ts`,
  `packages/effect-codex-app-server/src/_internal/stdio.ts`.
- `provider-core/` — `packages/provider-core/src/server/{driver,mcpSession,providerRegistry,sanitizeTrace,normalizeTrace,...}.ts`
  and MemoFlow's `native-failure` classification boundary.
- `provider-acp/` — `packages/provider-acp/src/server/{AcpSessionRuntime,adapter,clientPolicy,elicitationForm,runtimeModel,sessionConfig}.ts`
  plus the DSH session listing extension.
- `provider-acp-registry/` — `packages/provider-acp-registry/src/server/{driver,adapter,probe,AcpRegistrySupport,mcpTransport,opencodeAcp}.ts`.
- `drivers/` — `apps/server/src/provider/Drivers/{CodexDriver,ClaudeDriver,AntigravityDriver}.ts`,
  `apps/server/src/orchestration-v2/Adapters/{CodexAdapterV2,ClaudeAdapterV2}.ts`,
  `packages/provider-pi/src/server/{driver,adapter,rpc,mcpInjection,mcpExtensionSource,modelCapabilities}.ts`,
  and `apps/server/src/provider/builtInDrivers.ts`.
- `mcp/` — `apps/server/src/mcp/{AgentMcpServers,McpGateway,McpGatewayHttp,McpClientOAuth,mcpServerSecrets,mcpGatewayPolicy,mcpUpstreamDestination,mcpEnvironmentReferences,resolveAgentTools,AcpMcpStdioBridge}.ts`
  (originally ported for #1701 and consolidated here).

## Preserved and replaced

Preserved upstream behavior: provider registry and driver factory, connection
probe/catalog without inference, per-connection model and mode negotiation,
session start/resume identity checks, ACP stdio framing and permission/question
mapping, DSH/Antigravity/Custom ACP launch profiles, Codex app-server item
identity and completion reconciliation, Claude SDK streaming and permission
contract, Pi RPC session/extension flow, MCP gateway/OAuth/secrets/session
injection, and per-external-MCP startup failure isolation.

Replaced: the Effect service/schema runtime and `@effect/platform-node` transport.
MemoFlow does not embed the Effect runtime; ACP protocol encoding is delegated to
`@agentclientprotocol/sdk` 1.9.0 (stable v1) and Codex/Pi framing uses MemoFlow's
bounded Node stdio transport (`native-rpc-transport.ts`). The legacy
`acp-driver.ts` and `local-agent-runtime*.ts` glue have retired; all built-in ACP
drivers route through the unified `provider-acp-registry` driver profile.

Excluded: T3 `apps/server` orchestration-v2, SQLite event-store persistence,
auth/cloud/relay, git/pullRequest/issue/terminal/preview/speech/scheduledTasks.
Goal/Task/Schedule/Notification/Knowledge remain owned by MemoFlow business
modules and connect only through existing host ports (local Profile/safeStorage,
business MCP grant, reference/handoff budget).

The bounded stdio transport remains MemoFlow's own and never embeds T3 or Effect
runtime dependencies. Provider stderr is drained without being surfaced or
persisted.

## Third-party runtime dependencies

`@agentclientprotocol/sdk` 1.9.0 is Apache-2.0:

    Copyright 2025 Zed Industries, Inc.
    Licensed under the Apache License, Version 2.0 (the "License");
    you may not use this file except in compliance with the License.
    You may obtain a copy of the License at
        http://www.apache.org/licenses/LICENSE-2.0
    Unless required by applicable law or agreed to in writing, software
    distributed under the License is distributed on an "AS IS" BASIS,
    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
    See the License for the specific language governing permissions and
    limitations under the License.

Claude CLI is used through `@anthropic-ai/claude-agent-sdk` 0.3.295 with a
user-installed CLI; the SDK's license and terms apply
(https://code.claude.com/docs/en/legal-and-compliance).

Pi (`@earendil-works/pi-coding-agent`) is a user-installed external executable
and is not bundled or globally modified by MemoFlow. Gemini CLI, OpenCode, Goose,
DSH and Antigravity are also user-installed external executables; their code is
not copied or redistributed by MemoFlow.

## MIT License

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
