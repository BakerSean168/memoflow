import { z } from 'zod';
import {
  PreferenceNamespaceSchema,
  PresentationMutationReceiptSchema,
  PresentationPreferencesPatchSchema,
  RegionalMutationReceiptSchema,
  RegionalPreferencesPatchSchema,
} from '../preferences/canonical';

const ExpectedRevisionSchema = z.number().int().nonnegative().optional();

export const PatchPreferenceNamespaceBodySchema = z
  .object({
    patch: z.union([PresentationPreferencesPatchSchema, RegionalPreferencesPatchSchema]),
    expectedRevision: ExpectedRevisionSchema,
  })
  .strict();
export type PatchPreferenceNamespaceBody = z.infer<typeof PatchPreferenceNamespaceBodySchema>;

export const ResetPreferenceNamespaceBodySchema = z
  .object({ expectedRevision: ExpectedRevisionSchema })
  .strict();
export type ResetPreferenceNamespaceBody = z.infer<typeof ResetPreferenceNamespaceBodySchema>;

export const ResetUserPreferencesBodySchema = z
  .object({
    expectedRevisions: z
      .object({
        presentation: z.number().int().nonnegative().optional(),
        regional: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ResetUserPreferencesBody = z.infer<typeof ResetUserPreferencesBodySchema>;

export const ResetUserPreferencesResponseSchema = z
  .object({
    presentation: PresentationMutationReceiptSchema,
    regional: RegionalMutationReceiptSchema,
  })
  .strict();
export type ResetUserPreferencesResponse = z.infer<typeof ResetUserPreferencesResponseSchema>;

export const PreferenceNamespacePathSchema = z
  .object({ namespace: PreferenceNamespaceSchema })
  .strict();
