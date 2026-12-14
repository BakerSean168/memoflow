/**
 * Account HTTP Adapter
 *
 * HTTP implementation of IAccountApiClient.
 * Uses IResultHttpClient — all methods return Result<T>, never throw.
 */

import type { IAccountApiClient } from '../types';
import type { IResultHttpClient } from '@memoflow/http-client';
import { EXPECTED_IDENTITY_HEADER, type Result } from '@memoflow/transport-contracts';
import type {
  CloudAvatarScope,
  AccountAvatarContent,
  AccountAvatarMeta,
  AccountAvatarUploadResult,
  AccountView,
  UpdateAccountReq,
  UploadAccountAvatarReq,
  CloseAccountReq,
  CloseAccountRes,
} from '@memoflow/account-contracts';

function avatarContext(scope: CloudAvatarScope) {
  return { headers: { [EXPECTED_IDENTITY_HEADER]: scope.accountKey } };
}

export class AccountHttpAdapter implements IAccountApiClient {
  private readonly baseUrl = '/accounts';

  constructor(private readonly httpClient: IResultHttpClient) {}

  async getMyProfile(): Promise<Result<AccountView>> {
    return this.httpClient.get(`${this.baseUrl}/me`);
  }

  async updateMyProfile(request: UpdateAccountReq): Promise<Result<AccountView>> {
    return this.httpClient.put(`${this.baseUrl}/me`, request);
  }

  async closeAccount(request: CloseAccountReq): Promise<Result<CloseAccountRes>> {
    return this.httpClient.post(`${this.baseUrl}/me/close`, request);
  }

  async getMyAvatarMeta(scope: CloudAvatarScope): Promise<Result<AccountAvatarMeta>> {
    return this.httpClient.get(`${this.baseUrl}/me/avatar/meta`, avatarContext(scope));
  }

  async downloadMyAvatar(scope: CloudAvatarScope): Promise<Result<AccountAvatarContent>> {
    return this.httpClient.get(`${this.baseUrl}/me/avatar`, avatarContext(scope));
  }

  async uploadMyAvatar(
    scope: CloudAvatarScope,
    request: UploadAccountAvatarReq,
  ): Promise<Result<AccountAvatarUploadResult>> {
    return this.httpClient.put(`${this.baseUrl}/me/avatar`, request, avatarContext(scope));
  }
}

export function createAccountHttpAdapter(httpClient: IResultHttpClient): IAccountApiClient {
  return new AccountHttpAdapter(httpClient);
}
