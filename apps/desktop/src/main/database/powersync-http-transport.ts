import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

/**
 * Keep fetch and its dispatcher on the same undici implementation. Older SDKs
 * paired their own EnvHttpProxyAgent with Node/Electron's global fetch, causing
 * UND_ERR_INVALID_ARG when the dispatcher hooks differed. PowerSync Node 1.4
 * uses undici for both. We retain explicit proxy selection and profile cleanup.
 * The SDK still owns retries, auth and the HTTP sync-stream protocol.
 */
let httpAgent: EnvHttpProxyAgent | null = null;

function proxyFor(protocol: 'http' | 'https'): string | undefined {
  return (
    process.env[`${protocol}_proxy`] ??
    process.env[`${protocol.toUpperCase()}_PROXY`] ??
    process.env.all_proxy ??
    process.env.ALL_PROXY
  );
}

function getAgent(): EnvHttpProxyAgent {
  httpAgent ??= new EnvHttpProxyAgent({
    httpProxy: proxyFor('http'),
    httpsProxy: proxyFor('https'),
  });
  return httpAgent;
}

/** Compatible with NodeRemoteOptions.customFetch, including the streaming body. */
export const powerSyncHttpFetch: typeof fetch = (input, init) => {
  return undiciFetch(input as unknown as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: getAgent(),
  }) as unknown as Promise<Response>;
};

/** Called only after the Profile SDK has disconnected and its DB has closed. */
export async function closePowerSyncHttpTransport(): Promise<void> {
  const agent = httpAgent;
  httpAgent = null;
  await agent?.close();
}
