export type UrlInspection =
  | {
      ok: true;
      source: string;
      removedQuery: boolean;
      removedFragment: boolean;
      sensitiveParams: string[];
    }
  | { ok: false; reason: string };
export function inspectUrl(raw: string): UrlInspection;
export function cleanUrl(raw: string): string;
