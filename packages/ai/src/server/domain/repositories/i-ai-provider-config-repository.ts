/**
 * AI Provider Config Repository Interface
 * AI 服务提供商配置仓储接口
 *
 * DDD 仓储模式：
 * - 操作领域对象（ServerDTO），不直接操作数据库模型
 * - 由基础设施层实现（Prisma / PowerSync / memory）
 */

import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';

export type SetDefaultProviderOutcome = 'SET' | 'NOT_FOUND' | 'CONFLICT';
export type UpdateEditableProviderOutcome = 'UPDATED' | 'CONFLICT' | 'NOT_FOUND';

/**
 * Provider fields an ordinary metadata edit may write.
 *
 * Connection material (endpoint, credential reference, default model) and the
 * soft-delete marker are owned by the replacement and delete transactions only:
 * an ordinary edit must never roll a replaced connection back to a revoked
 * credential, and must never resurrect a deleted Provider.
 */
export interface EditableProviderFields {
  name: string;
  isActive: boolean;
  /** Absent on ordinary edits: never replay a previous default selection. */
  isDefault?: boolean;
}

export interface UpdateEditableProviderInput {
  identityId: string;
  id: string;
  /** Version observed by the caller; the write only lands while it still matches. */
  expectedVersion: number;
  fields: EditableProviderFields;
  updatedAt: number;
}

/**
 * IAIProviderConfigRepository 仓储接口
 *
 * 职责：
 * - AI Provider 配置的持久化操作
 * - 按账户查询配置列表
 * - 管理默认 Provider 状态
 */
export interface IAIProviderConfigRepository {
  /**
   * Apply an ordinary metadata edit under the observed version.
   *
   * Writes only the editable fields, never connection material, and only while
   * the Provider still carries `expectedVersion` and is not deleted. A stale
   * version reports `CONFLICT` instead of overwriting a newer Provider state;
   * a deleted or absent Provider reports `NOT_FOUND`.
   *
   * There is no unrestricted full-row write on this contract: creation,
   * connection replacement and deletion own the connection material and the
   * soft-delete marker, so no caller can roll a replaced connection back to a
   * revoked credential or resurrect a deleted Provider.
   */
  updateEditableFields(input: UpdateEditableProviderInput): Promise<UpdateEditableProviderOutcome>;

  /**
   * 按账户 + 配置 ID 查找（唯一读路径；禁止 bare PK 授权）
   */
  findByIdForIdentity(identityId: string, id: string): Promise<AIProviderConfigServerDTO | null>;

  /**
   * 根据账户 UUID 查找所有配置
   */
  findByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO[]>;

  /**
   * 查找账户的默认 Provider
   */
  findDefaultByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO | null>;

  /**
   * 删除配置
   */
  delete(identityId: string, id: string): Promise<void>;

  /**
   * Atomically select one active configured provider as this identity's
   * default. Returns false when the provider is not available to that identity.
   */
  setDefaultForIdentity(identityId: string, id: string): Promise<SetDefaultProviderOutcome>;
}
