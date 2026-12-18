/**
 * Message resolution seam for the T3 timeline projection.
 *
 * Components pass `useMessages()` so labels follow a language switch; the
 * projection itself stays framework-free and defaults to the template resolver.
 */

export type MessageResolver = (
  template: string,
  params?: Readonly<Record<string, string | number>>,
) => string;

export const defaultResolver: MessageResolver = (template, params) =>
  params === undefined
    ? template
    : template.replace(/\{(\w+)\}/g, (match, key: string) =>
        Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
      );

function t(template: string, params?: Readonly<Record<string, string | number>>): string {
  return defaultResolver(template, params);
}
