# MemoFlow Codespaces configuration

Two cost-aware Dev Container profiles are available:

| Profile            | Path                                   | Environment                                                                                                            |
| ------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Lite (default)** | `.devcontainer/devcontainer.json`      | Node 22.20.0, pnpm 11.20.0, GH CLI, SSHD, CI fonts, Python/native build tools, monorepo dependencies; no Docker daemon |
| **Full**           | `.devcontainer/full/devcontainer.json` | Lite plus Docker-in-Docker / Compose for API, PostgreSQL and E2E                                                       |

Both profiles match the root `package.json` pnpm version, use a non-root `vscode` user, and do not impose an artificial `--cpus=2 --memory=8g` container limit. Select the VM machine type in Codespaces. SSHD supports `gh codespace ssh`.

A fresh container is ready to develop in: the shared `post-create.sh` installs the CI visual-regression font stack, `python3` (including its standard library), `make` and `g++`, and then runs `pnpm install --frozen-lockfile`. Swap files, `.env` files, launched services and repo-provided MCP settings stay manual. Use task-scoped Codespaces secrets, never committed credentials. The preexisting `mcp-config.json` is still available as an optional editor reference.

Both profiles keep the Node build toolchain (`nodeGypDependencies`), and explicitly install `python3`, `make` and `g++` with `--no-install-recommends` in postCreate, because the monorepo compiles `better-sqlite3` from source. The complete Python standard library is required: `python3-minimal` alone lacks modules such as `shlex` used by node-gyp. The install is frozen against `pnpm-lock.yaml` and retries registry hiccups with a longer fetch timeout.

Provisioning costs time and disk on the first creation: the Ubuntu 24.04 image, the fonts and `node_modules` add several GB and a few extra minutes. Later starts reuse the cached image and the pnpm store. The GitHub Education storage allowance is shared, so stop and delete unused Codespaces.

### Visual regression fonts

Both profiles install the same Ubuntu Noble font revisions CI provisions for the tracked PNG baselines: `fonts-noto-cjk=1:20230817+repack1-3`, `fonts-wqy-zenhei=0.9.45-8`, plus `fontconfig` and `fonts-liberation`. The base image is `mcr.microsoft.com/devcontainers/base:ubuntu-24.04` so the installed package revisions match the CI runner instead of drifting with the Debian archive. `post-create.sh` installs an idempotent fontconfig match rule to align English CJK fallback with CI (`Inter:lang=en:charset=4e00` → `WenQuanYi Zen Hei`) while preserving Latin matching and Chinese language preferences. `post-create.sh` fails closed when `fc-match 'Inter:lang=zh-cn'` does not resolve to `Noto Sans CJK SC`. Visual baselines are still captured and compared on CI, which remains their authority.

## Creating workers

```bash
# Owner completes this interactively once on their trusted controller:
gh auth refresh -h github.com -s codespace

# Lite, typically 2-core
gh codespace create -R BakerSean168/memoflow -b main \
  --devcontainer-path .devcontainer/devcontainer.json \
  --idle-timeout 10m --retention-period 24h

# Full, choose 4-core or bigger if database/E2E resources require it
gh codespace create -R BakerSean168/memoflow -b main \
  --devcontainer-path .devcontainer/full/devcontainer.json \
  --idle-timeout 10m --retention-period 24h
```

Once connected:

```bash
bash .devcontainer/post-create.sh --check   # reports font and dependency state, installs nothing
pnpm exec nx show projects
pnpm exec nx affected -t lint,typecheck,test --base=origin/main
```

`bash .devcontainer/post-create.sh` without arguments re-runs the full provisioning (fonts, native build tools and `pnpm install --frozen-lockfile`); these steps are idempotent, so repeating them is safe.

Use `gh codespace list` / `gh codespace ssh -c NAME` / `gh codespace stop -c NAME` / `gh codespace delete -c NAME`. Always commit and push a task branch before stopping/deleting the worker; never run production services inside it. Keep ports private and do not expose PostgreSQL.

Verified GitHub Education students receive **180 core-hours + 20 GB-month of storage** each month for personal-account Codespaces; this is a shared quota, not per repository. Check actual available usage and budgets before scheduling agents. No prebuild is enabled here.

Default forwarded host-dev endpoints are Web `20220` and API `20221`; Full also forwards PowerSync `20222`. These match `tools/runtime/profiles.json` and `tools/runtime/env/development.env`. PostgreSQL `20230` and Redis `20231` remain private.

## Container acceptance

The `Dev Containers` workflow builds and starts both original profiles on an isolated GitHub runner, runs their automatic postCreate commands, and checks the development user, exact Node/pnpm versions, GitHub CLI, the provisioned CI font stack and the SSH listener. Full also verifies the running Docker daemon, Compose and a small build that needs no image download.

Run `bash .devcontainer/verify.sh lite` or `bash .devcontainer/verify.sh full` inside the corresponding container for the same checks. The workflow uses no repository secrets, installs the monorepo dependencies through each profile's postCreate command, creates no Codespace, and removes its container and dedicated volumes. It also runs when root `package.json` changes so pnpm drift is detected.

Both matrix results must pass alongside the repository's required CI check before accepting a container change. Successful runner validation does not authorize or prove a real Codespace session; `gh codespace create` and an Agent/Mius SSH connection still require the controller account's Codespaces authorization.
