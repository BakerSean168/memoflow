import { ExternalSubjectRefSchema } from '@memoflow/relation-contracts';
import type { z } from 'zod';

type ExternalRef = z.infer<typeof ExternalSubjectRefSchema>;

/** Independent from selectedEntities: unconfirmed plugin content stays external data. */
export class PluginSelectedContextHydrator {
  constructor(
    private readonly resolve: (
      ref: ExternalRef,
    ) => Promise<{ content: string; confirmed: boolean; revision: string } | null>,
  ) {}

  async hydrate(ref: ExternalRef) {
    const source = ExternalSubjectRefSchema.parse(ref);
    const value = await this.resolve(source);
    if (!value) return { section: 'external' as const, source, status: 'unavailable' as const };
    return {
      section: value.confirmed ? ('memory' as const) : ('external' as const),
      source,
      ...value,
    };
  }
}
