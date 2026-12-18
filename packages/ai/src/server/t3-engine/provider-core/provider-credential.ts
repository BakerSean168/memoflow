// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { AIProviderCredentialRefSchema } from '@memoflow/ai-contracts';
import { z } from 'zod';

/**
 * Port of the credential half of T3's provider contracts
 * (`packages/contracts/src/secretReference.ts`).
 *
 * T3 never stores a provider credential in provider configuration. Settings hold
 * a `SecretReference` (`provider` + `reference`) that points at a secret
 * provider, and host-managed credentials are written through
 * `ProviderHost.credentials` into the server secret store under a digest key
 * (`apps/server/src/provider/ProviderCredentialStore.ts`).
 *
 * MemoFlow already owns that boundary: `IAIProviderSecretVault`
 * (`packages/ai/src/server/application/ports/provider-secret-vault.port.ts`)
 * issues opaque `AIProviderCredentialRef` handles and resolves plaintext only at
 * the request/probe/model edge. A provider definition may therefore carry this
 * reference and nothing else; the shape has no field that accepts a credential
 * value.
 */
export const ProviderCredentialReferenceSchema = z
  .object({
    /** Opaque handle minted by the host vault. It is a locator, never a credential. */
    credentialRef: AIProviderCredentialRefSchema,
    /** User-visible secret name, for settings lists and log lines. */
    label: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ProviderCredentialReference = z.infer<typeof ProviderCredentialReferenceSchema>;

/** Validated constructor for call sites that only have a vault handle. */
export function providerCredentialReference(
  credentialRef: string,
  label?: string,
): ProviderCredentialReference {
  return ProviderCredentialReferenceSchema.parse({
    credentialRef,
    ...(label === undefined ? {} : { label }),
  });
}
