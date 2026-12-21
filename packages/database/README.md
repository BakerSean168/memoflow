# Database Tooling

## AI Knowledge Index Smoke Check

Run the AI knowledge-index smoke check after deploying Prisma migrations:

```bash
pnpm nx run database:ai-knowledge-smoke
```

Require the optional `pgvector` path as well:

```bash
pnpm nx run database:ai-knowledge-smoke --args="--require-pgvector"
```

The command reads `DATABASE_URL`, verifies that `ai_knowledge_index_entries` exists, checks the base columns, and optionally validates the `retrieval_vector` column plus `pgvector` probe path.

For local development, `docker-compose.yml` now uses `pgvector/pgvector` images for both the dev and test Postgres services. Recreate the database container before expecting `--require-pgvector` to pass.

The production Migrator runs the bootstrap with `--base-only` after Prisma schema initialization, then checks the table and base columns. Missing base structures still block startup. Only the explicit `--require-pgvector` smoke check runs the similarity probe and requires the vector index.

The Prisma knowledge repository ranks indexed notes locally and preserves JSON embeddings. It no longer reads or refreshes the legacy vector column. Rebuild that column before enabling an older vector reader after a rollback.

The current Prisma schema still declares `retrieval_vector` as `vector(48)`. The Migrator and `database:prisma-push` still prepare the extension before schema reconciliation. Keep the pgvector image until that column is migrated.

If your local development database already has schema state but no Prisma migration baseline, bootstrap the AI knowledge-index structures directly. This manual command also attempts to create the vector column and IVFFlat index. Pass `--args="--base-only"` to skip vector DDL.

```bash
pnpm nx run database:ai-knowledge-bootstrap
```
