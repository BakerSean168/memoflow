/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/baseSchemas.ts (MemoFlow subset, Effect Schema translated to zod).
 *
 * MemoFlow keeps its zod-based contract surface; these helpers mirror the upstream
 * decode semantics: trimming, non-blank checks, forward-compatible arrays and
 * optional keys, and the entity-id brand types referenced by provider contracts.
 */
import { z } from 'zod';

export const TrimmedStringSchema = z.string().trim();

export const TrimmedNonEmptyStringSchema = TrimmedStringSchema.min(1);

/** Keeps edge whitespace, like upstream `NonBlankString`. */
export const NonBlankStringSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'Expected a non-blank string',
});

export const NonNegativeIntSchema = z.number().int().min(0);
export const PositiveIntSchema = z.number().int().min(1);
export const IsoDateTimeSchema = z.string();

export function forwardCompatibleArraySchema<T extends z.ZodType>(
  element: T,
): z.ZodType<ReadonlyArray<z.infer<T>>> {
  return z
    .array(z.unknown())
    .transform((values) => {
      const decoded: Array<z.infer<T>> = [];
      for (const value of values) {
        if (value === undefined) continue;
        const parsed = element.safeParse(value);
        if (parsed.success) decoded.push(parsed.data);
      }
      return decoded;
    }) as unknown as z.ZodType<ReadonlyArray<z.infer<T>>>;
}

/** Missing or unreadable values drop the key instead of rejecting the payload. */
export function forwardCompatibleOptionalSchema<T extends z.ZodType>(
  schema: T,
): z.ZodType<z.infer<T> | undefined> {
  return z
    .unknown()
    .optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      const parsed = schema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    }) as unknown as z.ZodType<z.infer<T> | undefined>;
}

/** Missing or unreadable values decode to null. */
export function forwardCompatibleNullableSchema<T extends z.ZodType>(
  schema: T,
): z.ZodType<z.infer<T> | null> {
  return z.unknown().transform((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : null;
  }) as unknown as z.ZodType<z.infer<T> | null>;
}

const entityId = <Brand extends string>(brand: Brand) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((value) => value as string & { readonly __brand: Brand });

export const ThreadIdSchema = entityId('ThreadId');
export type ThreadId = z.infer<typeof ThreadIdSchema>;
export const ProjectIdSchema = entityId('ProjectId');
export type ProjectId = z.infer<typeof ProjectIdSchema>;
export const EnvironmentIdSchema = entityId('EnvironmentId');
export type EnvironmentId = z.infer<typeof EnvironmentIdSchema>;
export const ProviderThreadIdSchema = entityId('ProviderThreadId');
export type ProviderThreadId = z.infer<typeof ProviderThreadIdSchema>;
export const SecretProviderIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
  .transform((value) => value as string & { readonly __brand: 'SecretProviderId' });
export type SecretProviderId = z.infer<typeof SecretProviderIdSchema>;
