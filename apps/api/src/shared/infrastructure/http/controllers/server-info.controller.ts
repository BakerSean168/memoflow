/**
 * @file server-info.controller.ts
 * @description Public single-address discovery endpoint for the bundled mobile
 * client (issue #1687, M1-A). Returns ONLY the minimal接入 metadata — never
 * version/memory/uptime or other operational details (those stay on `/info`).
 *
 * 未鉴权最小发现端点：只返回 apiBase / authBase / PowerSync / GitHub / 最低客户端
 * 版本，供 Capacitor bundled 客户端从单个域名自动解析接入配置。
 */

import type { Request, Response } from 'express';
import type { ServerInfo } from '@memoflow/cloud-auth-contracts';
import { env, getGithubOAuthConfig } from '../../config/env.js';
import { createApiResponseBuilder } from '../response-builder.js';

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * Pure payload builder — kept separate from Express so it can be unit tested
 * without spinning up the app or mutating the env singleton.
 */
export function buildServerInfoPayload(input: {
  /** Canonical Better Auth base URL including `/api/auth`, when configured. */
  readonly authBaseUrl?: string;
  /** Origin derived from the incoming request, used only when authBaseUrl is absent. */
  readonly requestOrigin: string;
  readonly powersyncUrl?: string;
  readonly githubEnabled: boolean;
  readonly minClientVersion: string;
}): ServerInfo {
  const authBase = input.authBaseUrl
    ? stripTrailingSlash(input.authBaseUrl)
    : `${stripTrailingSlash(input.requestOrigin)}/api/auth`;

  let apiBase: string;
  try {
    apiBase = new URL(authBase).origin;
  } catch {
    apiBase = stripTrailingSlash(input.requestOrigin);
  }

  return {
    apiBase,
    authBase,
    powersync: {
      configured: Boolean(input.powersyncUrl),
      url: input.powersyncUrl ?? null,
    },
    github: { enabled: input.githubEnabled },
    minClientVersion: input.minClientVersion,
  };
}

function resolveRequestOrigin(req: Request): string {
  // `req.protocol` already honours `trust proxy`; fall back to a forwarded
  // proto header for deployments that terminate TLS in front of the app.
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(',')[0]?.trim() ||
    req.protocol ||
    'http';
  const host = req.get('host') ?? 'localhost';
  return `${proto}://${host}`;
}

export const serverInfoController = {
  /**
   * @route GET /api/v1/server-info (also /api/server-info)
   */
  getServerInfo: (req: Request, res: Response): void => {
    const payload = buildServerInfoPayload({
      authBaseUrl: env.AUTH_BASE_URL,
      requestOrigin: resolveRequestOrigin(req),
      powersyncUrl: env.POWERSYNC_URL,
      githubEnabled: Boolean(getGithubOAuthConfig()),
      minClientVersion: env.MOBILE_MIN_CLIENT_VERSION,
    });

    // Discovery is static for a deployment; allow short caching so a cold
    // client can resolve without re-hitting the API on every launch.
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(200).json(createApiResponseBuilder(req).success(payload));
  },
};

export default serverInfoController;
