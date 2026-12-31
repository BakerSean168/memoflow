# MemoFlow — Personal Intelligence Infrastructure for Human–AI Symbiosis.

**Beyond Conversation, Toward Shared Cognition.**

MemoFlow is a desktop-first workspace where you and an AI agent can work on the same goals, tasks and notes. Conversation stays beside the plan, so you can see what the agent proposed, correct it and follow the work through to completion.

[Try the web app](https://memoflow.bakersean.top) · [Download desktop](https://github.com/BakerSean168/memoflow/releases) · [Explore the showcase](https://bakersean168.github.io/memoflow/) · [Product docs](./docs/internals/product/README.md) · [Architecture](#architecture)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="showcase/assets/shots/dashboard-progress-dark-en.webp" />
  <img src="showcase/assets/shots/dashboard-progress-light-en.webp" alt="A coding conversation next to the expense dashboard task list, with local import complete and categorization in progress" width="100%" />
</picture>

_MemoFlow desktop with a staged conversation and sample data. [Explore the plan, progress and notes](https://bakersean168.github.io/memoflow/#product)._

## What shared cognition means

“Build a small dashboard from my bank CSV.” A coding agent like Codex proposes sign-in and file uploads, then starts work. In a long thread, checking the plan means scrolling back. Finding out where the agent is now can mean interrupting it.

In MemoFlow, ask the agent to use the tools you authorize to keep a record beside the conversation:

- **Plan.** “Keep the CSV on my device. No accounts.” The agent revises the goal and links four tasks. You can edit the plan directly.
- **Progress.** The agent marks local import complete. The checklist shows merchant mapping is done, but refunds and category totals still need checking.
- **Knowledge.** Refunds reduce spending in the original category. They don’t count as income. Have the agent save this rule in your notes so you can reference it next time.

You see the latest update you or the agent recorded, not a live feed of terminal activity or the model’s private reasoning.

That two-way exchange is the idea behind the name **MemoFlow**: thoughts, memory and intelligence flow between people and machines and converge in work they can revisit together. Our ambition is a shared cognitive space where people and agents can make their interpretations visible, align their intentions and learn from corrections over time.

### In the workspace today

- **Give the agent context.** Reference a goal, task or note in conversation. Connected agents can use permitted tools to work with structured records rather than relying on the chat transcript alone.
- **Review the plan.** Inspect a proposed goal or task in the workspace, revise the details and decide what to keep. Follow linked tasks and key results without losing the conversation.
- **See what happened.** Check the schedule, act on reminders and compare completed work with the goal. Return to the activity timeline when you need the history.

**Bring your own agent on desktop.** Connect a supported agent such as Codex, Claude Code or Pi. The web app lets you try the workspace but does not run those agents. A correction changes the work you share, not the model itself. See the [workspace design](./docs/internals/product/workspace-ui.md) and [agent registry](./packages/ai/src/server/application/agent-instance/agent-instance.registry.ts).

**Upgrading agent permissions.** Desktop permissions stay with the current profile. Cloud authorizations belong to the signed-in account. An upgrade preserves existing restrictions, including confirmation for permanent deletion under the old automatic preset. A downgraded client gets read-only access at most. See [permission and rollback behavior](./docs/internals/decisions/ADR-123-unified-agent-business-permission-checkpoint.md).

### Beyond the core workspace

MemoFlow’s [desktop plugin system](./packages/plugin-contracts/src/manifest.ts) lets extensions contribute pages, cards and tools with explicit permissions. The aim is an ecosystem that can bring other parts of personal life into the same conversation.

**BodySense** illustrates the health and training direction. A person could choose to share a training plan and ask an agent to fit it around their week. This is an example of where plugins can take MemoFlow, not a built-in health service. Installing MemoFlow alone does not give an agent access to health records.

## Engineering highlights

| Concern                   | MemoFlow approach                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------- |
| Cross-surface consistency | domain-owned `*-contracts` + platform contracts + transport parity                    |
| AI runtime                | Desktop agent connections, local tool bridge and scoped MCP access                    |
| Assisted workflows        | native goal forms, reviewable task drafts and recoverable task application            |
| Modular business domains  | Goal / Task / Schedule / Reminder / Notification / Repository packages                |
| Multi-client data         | PostgreSQL + PowerSync + explicit offline/query-cache policy                          |
| Delivery semantics        | operation, occurrence, delivery intent/attempt/receipt contracts                      |
| Auditability              | unified operation timeline, replay and execution context                              |
| Quality gates             | Nx-governed lint/typecheck/test, browser flows, coverage/performance/delivery oracles |

## Architecture

```mermaid
flowchart TB
  subgraph Local["Local device"]
    UI["Desktop renderer"] -->|IPC| Host["Electron Main: Profile services, Scheduler, AI, MCP"]
    Agent["Local MCP clients"] -->|Loopback MCP| Host
    Host --> DB["Profile SQLite"]
    Host --> Vault["Local Vault"]
  end
  subgraph Cloud["Optional cloud"]
    Web["Web trial"] --> API["Cloud API and Hosted MCP"]
    Remote["Remote agents"] --> API
    API --> PG["PostgreSQL"]
  end
  DB <-.->|Optional PowerSync| PG
```

Electron Main is the complete Local Host while the application runs with an unlocked Profile. Local business services, scheduling and MCP do not require MemoFlow cloud authentication or a configured AI model. The renderer uses IPC; its loading and visibility do not control background services.

Cloud Web/API provides a lightweight browser trial, optional synchronization and optional Hosted MCP for remote agents. Local and cloud hosts share domain contracts while owning their own data and transactions. Cloud Knowledge remains read-only; the desktop connects to the local Vault. The chosen model provider or native Agent may still need its own network connection.

See [architecture boundaries](./docs/internals/standards/architecture.md) and [ADR-124](./docs/internals/decisions/ADR-124-local-mcp-host-credentials-and-cloud-boundary.md).

The monorepo keeps product surfaces thin and pushes reusable business behavior into shared packages:

```text
apps/
├── api/        Express API + server composition
├── desktop/    Electron desktop client
├── web/        Vue web client
└── mobile/     Mobile container / future surface

packages/
├── *-contracts/  Domain and platform contracts
├── ai/           Conversations, agent connections and permissions
├── agent-gateway/  Shared tool definitions and authorization boundaries
├── goal/ task/ schedule/ reminder/ notification/ ...
├── app-vue/    Shared Vue application layer
├── ui-*/       UI primitives / adapters
└── utils/      Shared support code

docs/           Internals (architecture/decisions) and operations (development/release)
tools/          CI, governance, runtime and test-system tooling
```

## Tech stack

- **Language:** TypeScript 6
- **Workspace:** Nx 24, pnpm 11
- **Web:** Vue 3, Vite 8, Tailwind CSS 4, shadcn-vue
- **Desktop:** Electron 45 + Vue 3
- **API:** Express 5, Zod, Prisma
- **Agent integration:** Model Context Protocol (MCP), Agent Client Protocol (ACP) and native agent adapters
- **Data:** PostgreSQL, Redis, PowerSync
- **Testing:** Vitest, Playwright, Storybook, axe-core
- **Delivery:** GitHub Actions, Docker Compose, Alibaba Cloud ACR + ECS

## Quick start

### Prerequisites

- Node.js 22.13+
- pnpm 11+
- Docker with Compose for local infrastructure

### Install and run

```bash
git clone https://github.com/BakerSean168/memoflow.git
cd memoflow
pnpm install
pnpm docker:dev:up
pnpm nx run-many -t serve --projects=api,web --parallel=2
```

The default local stack needs no environment file. For workstation overrides, copy selected settings from [`.env.example`](.env.example) into `.env.local`. See [runtime configuration](docs/operations/runtime.md) for test and deployment settings.

For Desktop development:

```bash
pnpm nx run desktop:serve-safe
```

`desktop:serve-safe` prepares dependencies and rebuilds Electron native modules. Once the environment is warm, `pnpm nx run desktop:serve` is the faster inner loop.

Full local-development guidance: [`docs/operations/development.md`](./docs/operations/development.md).

## Quality & verification

The repository treats product and architecture contracts as executable gates rather than README promises.

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm e2e
pnpm docs:check
pnpm governance:check
```

CI selects additional governance, integration, browser, coverage, performance and delivery checks based on the scope of a change.

## Production

The current Web production entry is **[memoflow.bakersean.top](https://memoflow.bakersean.top)**.

The GitHub Pages site is intentionally only the public **project showcase**. The actual product continues to use the existing production stack with Web/API/PowerSync/PostgreSQL/Redis behind the repository's deployment contracts.

See [`docs/operations/deployment.md`](./docs/operations/deployment.md) and [`docs/operations/release.md`](./docs/operations/release.md).

## Documentation map

- [Docs index](./docs/README.md) — current documentation navigation.
- [Internals](./docs/internals/README.md) — architecture, product contracts and decisions.
- [Operations](./docs/operations/README.md) — development, testing, release and deployment.
- [Agent instructions](./AGENTS.md) — repository-wide collaboration rules.

## License

MemoFlow is open source under the [MIT License](./LICENSE). You may use, modify, redistribute, and use the software commercially, provided the copyright and license notices are retained. Third-party components and brand assets remain subject to their own licenses and trademark rights; see [Third-Party Notices](./THIRD_PARTY_NOTICES.md).
