/**
 * Public server discovery contract (issue #1687, M1-A "single address discovery").
 *
 * The unauthenticated `GET /api/v1/server-info` returns ONLY this minimal,
 * non-operational metadata so a bundled Capacitor client (origin
 * `https://localhost`) can resolve the API/auth base, PowerSync availability,
 * GitHub login availability and the minimum supported client version from a
 * single hostname. Version/memory/uptime and other ops details stay behind the
 * ops-only `/info` endpoint.
 *
 * 未鉴权的最小发现契约：只暴露接入所需信息，不回版本/内存等运维数据。
 */
import { z } from 'zod';

/** Canonical, versioned path served by the API (also mirrored under `/api`). */
export const SERVER_INFO_PATH = '/api/v1/server-info';

export const ServerInfoPowersyncSchema = z.object({
  configured: z.boolean(),
  url: z.string().url().nullable(),
});
export type ServerInfoPowersync = z.infer<typeof ServerInfoPowersyncSchema>;

export const ServerInfoGithubSchema = z.object({
  enabled: z.boolean(),
});
export type ServerInfoGithub = z.infer<typeof ServerInfoGithubSchema>;

export const ServerInfoSchema = z.object({
  /** API origin, e.g. `https://memoflow.example.com`. */
  apiBase: z.string().url(),
  /** Better Auth base, e.g. `https://memoflow.example.com/api/auth`. */
  authBase: z.string().url(),
  powersync: ServerInfoPowersyncSchema,
  github: ServerInfoGithubSchema,
  /** Lowest supported bundled client version (semver-ish string). */
  minClientVersion: z.string().min(1),
});
export type ServerInfo = z.infer<typeof ServerInfoSchema>;
