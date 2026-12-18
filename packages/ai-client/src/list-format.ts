/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/listFormat.ts.
 */
type ListFormatter = { format: (items: ReadonlyArray<string>) => string };
type ListFormatConstructor = new (
  locale: string,
  options: { type: 'conjunction' },
) => ListFormatter;
const ListFormatImpl = (Intl as unknown as { ListFormat?: ListFormatConstructor }).ListFormat;
let conjunction: { locale: string; formatter: ListFormatter } | undefined;

/** "A, B, and C" in `locale`. Hermes ships without Intl.ListFormat, so it joins manually. */
export function formatConjunctionList(
  items: ReadonlyArray<string>,
  locale: string,
  resolve: (text: string) => string = (text) => text,
): string {
  if (typeof ListFormatImpl === 'function') {
    if (conjunction?.locale !== locale)
      conjunction = { locale, formatter: new ListFormatImpl(locale, { type: 'conjunction' }) };
    return conjunction.formatter.format(items);
  }
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) {
    return resolve(`${items[0]} and ${items[1]}`);
  }
  let list = resolve(`${items[items.length - 2]}, and ${items[items.length - 1]}`);
  for (let index = items.length - 3; index >= 0; index -= 1) {
    list = resolve(`${items[index]}, ${list}`);
  }
  return list;
}
