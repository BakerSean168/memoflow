# Local Agent adapter sources

The Codex adapter protocol lifecycle is adapted from T3 Code at `ec80933ac8cd02fec5c97b342462ccc9567cdb1e`, especially `packages/effect-codex-app-server/src/client.ts` and `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`. MemoFlow uses its own bounded Node stdio transport and does not embed the T3 or Effect runtime.

Upstream: https://github.com/pingdotgg/t3code/tree/ec80933ac8cd02fec5c97b342462ccc9567cdb1e

The `turn/start` keyed `additionalContext` layering (`application` / `untrusted`,
per-entry byte cap) was checked against T3 Code `0b42e2e2`, especially
`apps/server/src/provider/CodexDeveloperInstructions.ts`,
`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`, and
`packages/effect-codex-app-server/src/client.ts`. MemoFlow composes and trims the
entries itself; it does not embed T3's Effect schema or runtime.

Claude initialization, scoped MCP and permission mapping were checked against
`apps/server/src/provider/ClaudeProvider.ts`, `Drivers/ClaudeExecutable.ts`, and
`orchestration-v2/Adapters/ClaudeAdapterV2.ts` at the same revision. MemoFlow uses
`@anthropic-ai/claude-agent-sdk` 0.3.295 with a user-installed CLI; the SDK's own
license and terms are at https://code.claude.com/docs/en/legal-and-compliance.

Pi RPC and session extension behavior were checked against
`packages/provider-pi/src/server` at that revision and the installed
`@earendil-works/pi-coding-agent` 1.0.3 documentation (`rpc.md`, `json.md`,
`rpc-extension-ui.md`, `extensions.md`). The native Pi MCP extension API requires
Pi 0.99 or newer. Pi is not bundled or globally modified by MemoFlow.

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

## BYOA slice 1 fixed baseline

Future §4 ports use T3 Code `dfba2c3b056816d0817fc9bfa2203689fa6b4469`
and `@agentclientprotocol/sdk` **1.9.0** (stable v1, resolved from npm).
This records a baseline only; no SDK dependency or upstream implementation is
introduced in this slice. Existing adapter provenance above remains applicable.
The public Promise/AsyncIterable boundary is `provider-core/driver.ts`; existing
instance ownership, bridge grants and driver routing remain authoritative.

Offline differential replay uses the existing sanitized `t3-*.ndjson` protocol
captures and real Codex transport in `codex/driver.spec.ts`. Comparison removes
session/account identity and canonicalizes item/request IDs by encounter order;
text, phase, ordinal, completion snapshots and request semantics remain intact.
Fixtures contain synthetic IDs and no live credentials or user profiles. Raw
thought is intentionally excluded by the existing driver regression assertions.

## BYOA slice 2: generic ACP stable v1

`acp/` and `acp-registry/` port these T3 Code files at
`dfba2c3b056816d0817fc9bfa2203689fa6b4469`:
`packages/provider-acp/src/server/{AcpSessionRuntime,adapter,runtimeModel,sessionConfig,elicitationForm,clientPolicy}.ts`
and
`packages/provider-acp-registry/src/server/{driver,adapter,probe,AcpRegistrySupport,mcpTransport,opencodeAcp}.ts`.
MemoFlow keeps the session/cancel state machine, item identity rules and bounded
option parsing, but replaces the Effect service layer, T3 contracts,
orchestration/Git/terminal/MCP-over-ACP branches and the in-repo `effect-acp`
transport. Protocol encoding is delegated to `@agentclientprotocol/sdk` 1.9.0.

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

Gemini CLI, OpenCode and Goose are user-installed external executables. Their
code is not copied or redistributed by MemoFlow; the registry records the
verified version and upstream license only.

## BYOA slice 3: native providers

`codex/` ports these T3 Code files at
`dfba2c3b056816d0817fc9bfa2203689fa6b4469`:

- `apps/server/src/provider/Drivers/CodexDriver.ts` → `codex/driver.ts`
- `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts` → `codex/adapter.ts`
- `packages/effect-codex-app-server/src/client.ts` → `codex/client.ts`

Preserved: app-server handshake/lifecycle, item kind/phase/status, ordinal and
reasoning-summary identity, completion-snapshot correction, duplicate-delta
suppression, approval/question mapping and session-scoped approvals. Replaced:
the Effect service/schema layer and T3 contracts. Excluded: orchestration-v2
persistence, planning/goal/fork/rollback, subagent delegation and Git product
branches. The bounded stdio transport remains MemoFlow's own
(`native-rpc-transport.ts`), not the T3/Effect runtime.

`claude/` ports these T3 Code files at the same baseline:

- `apps/server/src/provider/Drivers/ClaudeDriver.ts` → `claude/driver.ts`
- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` → `claude/adapter.ts`

Preserved: user-installed Claude CLI through `@anthropic-ai/claude-agent-sdk`
(the SDK's own license applies, see above), SDK initialization/model catalog,
resume identity validation, streaming text/tool events, session binding,
`AskUserQuestion` mapping and the `canUseTool` permission contract. Excluded:
T3 orchestration persistence, planning/worktree branches and provider-side
business authorization. The SDK is used as the transport; MemoFlow's bridge
stays the only business grant.

`pi/` ports these T3 Code files at the same baseline:

- `packages/provider-pi/src/server/driver.ts` → `pi/driver.ts`
- `packages/provider-pi/src/server/adapter.ts` → `pi/adapter.ts`
- `packages/provider-pi/src/server/rpc.ts` → `pi/rpc.ts`
- `packages/provider-pi/src/server/mcpInjection.ts` → `pi/mcp-injection.ts`
- `packages/provider-pi/src/server/mcpExtensionSource.ts` → `pi/mcp-extension-source.ts`
- `packages/provider-pi/src/server/modelCapabilities.ts` → `pi/model-capabilities.ts`

Preserved: `--mode rpc` process, discovered model catalog, native JSONL session
identity, temporary session extension registering exactly one LocalToolBridge
MCP endpoint, extension-UI confirm/input mapping with timeouts, abort and
temporary-directory cleanup. Excluded: T3 provider snapshots/usage/maintenance,
global profile or extension modifications, and any invented model options.
Pi itself is not bundled or globally modified by MemoFlow.
