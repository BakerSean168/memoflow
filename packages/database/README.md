# Database Tooling

## PostgreSQL 18 and Vault notes

Fresh installations use standard PostgreSQL 18. Desktop Agents search and read the bound Markdown Vault through authorized tools. The database does not store a separate AI retrieval index.

Run the Migrator against standard PostgreSQL 18. The retirement step drops the obsolete AI index table and its vector extension with RESTRICT. Other dependencies block removal. No note reindex or data conversion is required.
