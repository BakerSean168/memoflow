import { derivePrefixedId } from './uuid';
import { afterEach, expect, it, vi } from 'vitest';
import { generateUUID, isValidUUID, newId } from './uuid';

it('derives versioned natural-key ids without delimiter or tenant collisions', () => {
  expect(derivePrefixedId('Fact', ['tenant', 'key'])).toBe(
    derivePrefixedId('Fact', ['tenant', 'key']),
  );
  expect(derivePrefixedId('Fact', ['a:b', 'c'])).not.toBe(derivePrefixedId('Fact', ['a', 'b:c']));
  expect(derivePrefixedId('Fact', ['other', 'key'])).not.toBe(
    derivePrefixedId('Fact', ['tenant', 'key']),
  );
});

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['newId', newId],
  ['generateUUID', generateUUID],
] as const)('%s allocates distinct valid UUIDs', (_name, allocate) => {
  const first = allocate();
  expect(isValidUUID(first)).toBe(true);
  expect(isValidUUID(allocate())).toBe(true);
  expect(allocate()).not.toBe(first);
});

it('allocates a valid UUID when the host has no native crypto', () => {
  vi.stubGlobal('crypto', undefined);
  expect(isValidUUID(generateUUID())).toBe(true);
});
