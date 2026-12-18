/**
 * Ported from pingdotgg/t3code (MIT, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/server/src/mcp/mcpUpstreamDestination.ts
 */
import * as NodeNet from 'node:net';

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (NodeNet.isIPv4(host)) return host.startsWith('127.');
  return host === '::1';
};

export const parseCredentialDestination = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.protocol === 'https:') return url;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname) ? url : undefined;
};
