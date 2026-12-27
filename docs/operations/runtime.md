# Runtime environments

The authoritative definitions are [`tools/runtime/profiles.json`](../../tools/runtime/profiles.json) and the `tools/runtime/` scripts. This page is an operator entry point, not a second port registry.

MemoFlow's current development workstation is **Windows with WSL**. The former GCP Dev server was retired. Do not assume hostnames embedded in older profiles describe a live server; staging and production deployment status must be verified independently.

| Lane        | Purpose                                                          | Default port block |
| ----------- | ---------------------------------------------------------------- | ------------------ |
| `host-dev`  | Windows host development, API/Web hot reload                         | 20220–20239        |
| `prod-like` | Optional local Docker production-shaped validation               | 20200–20219        |
| `staging`   | Separate configured deployment surface; verify host availability | 20250–20269        |
| `prod`      | Production; not a local development lane                         | Deployment-owned   |

## Environment settings

Web and Desktop read public development endpoints from the host-dev profile. The API and database tools use [development defaults](../../tools/runtime/env/development.env). Local database credentials and PowerSync signing material in this fixture are public and suitable only for disposable development data.

Copy selected overrides from [the root example](../../.env.example) into `.env.local`. Keep API keys out of `VITE_*` variables because the browser can read them. Explicit process settings take precedence. A mode-specific local file such as `.env.development.local` can override generic local settings for that mode. The test runners use [isolated test defaults](../../tools/runtime/env/test.env) ahead of generic workstation files. Use `.env.test.local` only for dedicated test services.

Staging and production inject deployment settings with `NODE_ENV=production`. The [production template](../../deployment/production/.env.example) lists operator inputs. The watcher supplies image digests and the release version. Keep populated files outside Git.

## Local commands

```bash
pnpm runtime:preflight:host-dev
pnpm nx run api:serve
pnpm nx run web:serve
```

The host-dev profile currently assigns Web 20220, API 20221, PowerSync 20222, PostgreSQL 20230 and Redis 20231. Exact overrides, service URLs, compose ownership and environment loading must come from the profile and active local environment, not this table. Dedicated E2E/test infrastructure has separate port ownership.

Use `pnpm runtime:preflight:prod-like` before starting a local Docker validation lane. Bind API/Web/PowerSync locally unless a trusted TLS terminator is deliberately configured. Do not route local tests into production or a concurrently running worktree's database.

For worktree isolation and Nx commands, see [Development](./development.md). For targeted container verification, see [Local Docker](./local-docker.md).
