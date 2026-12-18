// Adapted from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream AcpRegistrySupport recorded in THIRD_PARTY_NOTICES.md.
import { createHash } from 'node:crypto';

export const registryRevision = 'd568e535f7dc20b9b85a39e541b7dcc194d0183d';
// Review against registry-support and replay the provider traces before updating.
// These hashes cover agent.json bytes, NOT the software they describe.
const manifests = {
  gemini: '898a58bca22ce3bf12ac0b980a22ba0c6d60a3b75661a30632a3d54552490870',
  opencode: '10601dee6b58008793398ab4d270681f30dece95cfba78e17d75a902f9681f72',
  goose: '85109cb721ece6736a223b65e966bed58b19cf1ab83809ddfb7da27e385f1c91',
};
export type RegistryId = keyof typeof manifests;
export const registryIds = Object.keys(manifests) as RegistryId[];

const limit = 16 * 1024;

export async function readRegistryManifest(id: RegistryId) {
  if (!Object.prototype.hasOwnProperty.call(manifests, id)) throw new Error('Unknown ACP manifest');
  const response = await fetch(
    `https://raw.githubusercontent.com/agentclientprotocol/registry/${registryRevision}/${id}/agent.json`,
    {
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000),
    },
  );
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get('content-length')) > limit
  ) {
    await response.body?.cancel();
    return { status: 'unavailable' } as const;
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) return { status: 'unverified' } as const;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (createHash('sha256').update(bytes).digest('hex') !== manifests[id])
    return { status: 'unverified' } as const;
  return { status: 'verified', data: JSON.parse(bytes.toString('utf8')) as unknown } as const;
}
