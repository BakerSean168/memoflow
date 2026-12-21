# Database Tooling

## PostgreSQL 18 and Vault notes

Fresh installations use standard PostgreSQL 18. Desktop Agents search and read the bound Markdown Vault through authorized tools. The database does not store a separate AI retrieval index.

Before upgrading a database with pgvector, stop old writers and take a verified backup. Keep the original PostgreSQL 18 image with the extension available for this step. Run the new Migrator against that instance before switching images. When the legacy AI index table exists, the retirement script drops it and uses RESTRICT to uninstall vector. Without that table, a separately installed extension is left untouched. Other consumers block removal and roll the transaction back. Investigate dependencies before retrying. Never use CASCADE.

Verify that the retired table and extension are absent, then start standard PostgreSQL 18 on the same storage and validate the API. For rollback, restore the backup into an isolated instance of the original image, verify it, and switch the application back with the matching schema. Do not run an older writer against the new schema.
