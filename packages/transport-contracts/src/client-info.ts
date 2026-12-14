/**
 * Residual 645: shared dual error-response schema and unused pagination helpers retired.
 * HTTP/API errors use Result/HttpResponse envelopes; pagination lives module-side.
 */

/**
 * 设备信息类型
 */
/** Header carrying the identity the client believes it is acting as.
 * 服务端强制核对：多标签页切号后旧页面带旧身份，写请求不得落到新账号。 */
export const EXPECTED_IDENTITY_HEADER = 'x-memoflow-expected-identity';

export type ClientInfo = {
  deviceId: string;
  deviceName: string;
  userAgent: string;
  ipAddress?: string;
};

// UserAgreement 已随 account 域迁入 @memoflow/account-contracts（Issue #630 §2.2/§4.8）。
