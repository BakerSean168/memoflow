import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const adapterCalls: unknown[][] = [];
  const clientCalls: unknown[][] = [];
  class PrismaPg {
    constructor(...args: unknown[]) {
      adapterCalls.push(args);
    }
  }
  class PrismaClient {
    constructor(...args: unknown[]) {
      clientCalls.push(args);
    }
  }
  return { adapterCalls, clientCalls, PrismaPg, PrismaClient };
});

vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: mocks.PrismaPg }));
vi.mock('./generated/prisma/client.js', () => ({ PrismaClient: mocks.PrismaClient }));

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  delete globalThis.__memoflow_prisma;
  mocks.adapterCalls.length = 0;
  mocks.clientCalls.length = 0;
});

describe('database Prisma client', () => {
  it('pins the Prisma pg adapter session timezone to UTC', async () => {
    process.env.DATABASE_URL = 'postgresql://memoflow:secret@postgres:5432/memoflow?schema=public';
    delete globalThis.__memoflow_prisma;

    await import('./client.js');

    expect(mocks.adapterCalls).toEqual([
      [
        {
          connectionString: process.env.DATABASE_URL,
          options: '-c timezone=UTC',
        },
      ],
    ]);
  });
});
