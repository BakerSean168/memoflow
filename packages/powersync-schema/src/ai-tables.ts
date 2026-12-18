// ──────────────────────────────────────────────
// AI
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';
import { versionedTable } from './table-factory';

export const ai_conversations = versionedTable({
  identity_id: column.text,
  name: column.text,
  status: column.text,
  version: column.integer,
  created_at: column.text,
  updated_at: column.text,
  deleted_at: column.text,
});

/**
 * Owner-scoped Attention projection for the native Agent runtime.
 *
 * The row is device-local truth: the API has no Prisma mapping for it and no
 * sync rule downloads it. A synced declaration made every Assistant run queue
 * an upload the API could never accept, which wedged the whole upload queue
 * behind an unrelated business edit.
 */
export const ai_conversation_attention = new Table(
  {
    identity_id: column.text,
    runtime_kind: column.text,
    conversation_id: column.text,
    run_id: column.text,
    run_sequence: column.integer,
    state: column.text,
    revision: column.integer,
    seen_revision: column.integer,
    run_started_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

// Profile-local committed Attention projection and replay log; never sync transport cursors.
export const ai_conversation_event_metadata = new Table(
  { epoch: column.text },
  { localOnly: true },
);

export const ai_conversation_event_heads = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    pruned_through: column.integer,
    last_pruned_at: column.integer,
  },
  { localOnly: true },
);

export const ai_conversation_event_states = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    resource_version: column.integer,
    payload_json: column.text,
    source_json: column.text,
    deleted: column.integer,
  },
  { localOnly: true },
);

export const ai_conversation_event_log = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    resource_version: column.integer,
    payload_json: column.text,
    deleted: column.integer,
    captured_at: column.integer,
  },
  { localOnly: true },
);

export const ai_attention_event_metadata = new Table({ epoch: column.text }, { localOnly: true });

export const ai_attention_event_heads = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    pruned_through: column.integer,
    last_pruned_at: column.integer,
  },
  { localOnly: true },
);

export const ai_attention_event_states = new Table(
  {
    identity_id: column.text,
    runtime_kind: column.text,
    conversation_id: column.text,
    owner_row_id: column.text,
    resource_version: column.integer,
    source_state: column.text,
    source_revision: column.integer,
    seen_revision: column.integer,
    run_id: column.text,
    updated_at: column.integer,
    expires_at: column.integer,
    expired: column.integer,
    deleted: column.integer,
    payload_json: column.text,
  },
  { localOnly: true },
);

export const ai_attention_event_log = new Table(
  {
    identity_id: column.text,
    sequence: column.integer,
    resource_version: column.integer,
    payload_json: column.text,
    deleted: column.integer,
    captured_at: column.integer,
  },
  { localOnly: true },
);

export const ai_execution_records = new Table({
  identity_id: column.text,
  operation: column.text,
  outcome: column.text,
  conversation_id: column.text,
  run_id: column.text,
  request_id: column.text,
  trace_id: column.text,
  agent_instance_id: column.text,
  provider_connection_id: column.text,
  model_id: column.text,
  error_category: column.text,
  safe_error: column.text,
  estimated_cost_usd: column.real,
  token_usage: column.text,
  latency_ms: column.integer,
  created_at: column.text,
  completed_at: column.text,
});

/**
 * Desktop provider connections are host-local while credentials are host-local.
 * Syncing an opaque credentialRef without the corresponding SecretVault entry
 * would create a dangling cross-host connection, so cross-device provider
 * connection sync stays disabled until an explicit credential-sync policy exists.
 */
export const ai_provider_configs = new Table(
  {
    identity_id: column.text,
    name: column.text,
    provider_definition_id: column.text,
    base_url: column.text,
    credential_ref: column.text,
    default_model: column.text,
    available_models: column.text, // JSON
    is_active: column.integer, // boolean
    is_default: column.integer, // boolean
    priority: column.integer,
    version: column.integer,
    created_at: column.text,
    updated_at: column.text,
    deleted_at: column.text,
  },
  { localOnly: true },
);

/**
 * Desktop-only Provider onboarding state. The session carries only an opaque
 * credential reference; encrypted material lives in the separate local-only
 * SecretVault table and never enters the PowerSync upload queue. The final
 * Provider write consumes this row in the same SQLite transaction.
 */
export const ai_provider_onboarding_sessions = new Table(
  {
    identity_id: column.text,
    catalog_id: column.text,
    base_url: column.text,
    target_provider_id: column.text,
    credential_ref: column.text,
    credential_status: column.text,
    discovery_status: column.text,
    models_json: column.text,
    verified_model_ids_json: column.text,
    expires_at: column.integer,
    consumed_at: column.integer,
    created_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Desktop SecretVault storage. The table is localOnly by construction: its
 * encrypted values never enter the PowerSync upload queue or sync rules.
 */
export const ai_provider_secrets = new Table(
  {
    identity_id: column.text,
    encrypted_value: column.text,
    expires_at: column.integer,
    revoked_at: column.integer,
    created_at: column.integer,
    updated_at: column.integer,
  },
  { localOnly: true },
);

/**
 * Device-local rebuildable AI index over the active knowledge source.
 * It is deliberately not synced: Web/API use the Prisma index table while
 * Desktop rebuilds this cache from the Local Vault.
 */
export const ai_knowledge_index_entries_local = new Table(
  {
    identity_id: column.text,
    repository_id: column.text,
    knowledge_space_id: column.text,
    knowledge_document_id: column.text,
    source_path: column.text,
    title: column.text,
    mime_type: column.text,
    source_content_hash: column.text,
    source_version: column.text,
    status: column.text,
    summary: column.text,
    keywords_json: column.text,
    embedding_json: column.text,
    chunks_json: column.text,
    metadata_json: column.text,
    error: column.text,
    indexed_at: column.integer,
    last_requested_at: column.integer,
  },
  { localOnly: true },
);

export function agentDraftTable() {
  return new Table(
    {
      identity_id: column.text,
      connection_id: column.text,
      idempotency_key: column.text,
      revision: column.integer,
      status: column.text,
      input_json: column.text,
    },
    {
      localOnly: true,
      indexes: { owner_key: ['identity_id', 'connection_id', 'idempotency_key'] },
    },
  );
}

export const task_agent_drafts = agentDraftTable();

export const goal_agent_drafts = agentDraftTable();

export const task_agent_mutation_receipts = new Table(
  {
    identity_id: column.text,
    connection_id: column.text,
    capability: column.text,
    idempotency_key: column.text,
    input_digest: column.text,
    result_json: column.text,
    created_at: column.text,
  },
  { localOnly: true },
);

// Per-connection import ledger handles delayed PowerSync hydration without resurrecting removed bindings.
export const ai_agent_model_service_migrations = new Table(
  { identity_id: column.text, connection_id: column.text },
  { localOnly: true },
);

// Immutable UUID-to-instance mapping only; native config remains in LocalAgentRepository.
export const ai_agent_native_mappings = new Table(
  {
    identity_id: column.text,
    connection_id: column.text,
    instance_id: column.text,
  },
  { localOnly: true },
);

// Unified Agent instance registry is Profile-local; no credentials or checkpoints are stored.
export const ai_agent_instances = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);

export const ai_agent_conversation_bindings = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    instance_id: column.text,
    provider_id: column.text,
    model_id: column.text,
  },
  { localOnly: true },
);

export const ai_agent_instance_bindings = new Table(
  {
    identity_id: column.text,
    instance_id: column.text,
    connection_id: column.text,
    record_json: column.text,
  },
  { localOnly: true },
);

// Desktop Agent records are device/Profile-local. They are not native checkpoints.
export const ai_local_agent_connections = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);

export const ai_local_conversations = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);

export const ai_local_conversation_items = new Table(
  {
    identity_id: column.text,
    conversation_id: column.text,
    created_at: column.integer,
    record_json: column.text,
  },
  { localOnly: true },
);

// External MCP client records: name, write scopes, lifecycle and the token
// hash. The bearer token itself never reaches persistence.
export const ai_local_mcp_clients = new Table(
  { identity_id: column.text, record_json: column.text },
  { localOnly: true },
);

// Local MCP tool-call audit. Mirrors GatewayAuditEvent plus the local
// connection/origin context; never stores tool arguments or results.
export const ai_local_gateway_audit = new Table(
  {
    identity_id: column.text,
    at: column.integer,
    record_json: column.text,
  },
  { localOnly: true },
);
