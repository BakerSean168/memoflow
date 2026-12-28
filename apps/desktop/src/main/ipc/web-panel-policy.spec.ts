import { describe, expect, it, vi } from 'vitest';
import {
  checkWebPanelNavigation,
  checkWebPanelResource,
  createWebPanelPolicy,
  isBlockedHostname,
  isBlockedIp,
} from '../web-panel/web-panel-policy';

describe('web panel URL policy', () => {
  it('accepts public HTTPS targets and normalizes the URL', () => {
    const result = checkWebPanelNavigation('https://Docs.Example.com:8443/a?b=1#c');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.url.href).toBe('https://docs.example.com:8443/a?b=1#c');
    expect(checkWebPanelNavigation('https://[2606:4700:4700::1111]/').ok).toBe(true);
  });

  it('rejects non-HTTPS protocols and embedded credentials', () => {
    expect(checkWebPanelNavigation('http://example.com')).toMatchObject({
      ok: false,
      code: 'blocked-protocol',
    });
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'blob:https://example.com/id',
      'memoflow://open',
      'ws://example.com/socket',
    ]) {
      expect(checkWebPanelNavigation(url)).toMatchObject({
        ok: false,
        code: 'blocked-protocol',
      });
    }
    expect(checkWebPanelNavigation('https://user:pass@example.com/')).toMatchObject({
      ok: false,
      code: 'blocked-credentials',
    });
    expect(checkWebPanelNavigation('not a url')).toMatchObject({ ok: false, code: 'invalid-url' });
  });

  it('blocks local, private, link-local, CGNAT, metadata and tailnet hosts', () => {
    for (const host of [
      'localhost',
      'app.localhost',
      'printer.local',
      'service.internal',
      'node.ts.net',
      'intranet',
      'metadata',
    ]) {
      expect(isBlockedHostname(host), host).toBe(true);
      expect(checkWebPanelNavigation(`https://${host}/`), host).toMatchObject({
        ok: false,
        code: 'blocked-local',
      });
    }
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.10',
      '172.31.255.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
    expect(checkWebPanelNavigation('https://127.0.0.1/')).toMatchObject({
      ok: false,
      code: 'blocked-local',
    });
    expect(checkWebPanelNavigation('https://[::1]/')).toMatchObject({
      ok: false,
      code: 'blocked-local',
    });
  });

  it('honors an explicit blocked port list', () => {
    expect(
      checkWebPanelNavigation('https://example.com:4001/', { blockedPorts: [4001] }),
    ).toMatchObject({ ok: false, code: 'blocked-port' });
  });

  it('rejects hostnames that resolve to private addresses or fail lookup', async () => {
    const resolveHost = vi.fn(async (host: string) => {
      if (host === 'public.example') return ['93.184.216.34'];
      if (host === 'mixed.example') return ['93.184.216.34', '10.0.0.5'];
      if (host === 'broken.example') throw new Error('ENOTFOUND');
      return ['192.168.1.20'];
    });
    const policy = createWebPanelPolicy({ resolveHost, cacheTtlMs: 0 });
    await expect(policy.validate('https://public.example/docs')).resolves.toMatchObject({
      ok: true,
    });
    await expect(policy.validate('https://private.example/')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-private',
    });
    await expect(policy.validate('https://mixed.example/')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-private',
    });
    await expect(policy.validate('https://broken.example/')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-dns',
    });
    // Syntax blocks never trigger a DNS lookup.
    resolveHost.mockClear();
    await expect(policy.validate('http://public.example/')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-protocol',
    });
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it('caches host validation within the TTL and rechecks after it expires', async () => {
    let now = 0;
    const resolveHost = vi.fn(async () => ['93.184.216.34']);
    const policy = createWebPanelPolicy({
      resolveHost,
      cacheTtlMs: 100,
      now: () => now,
    });
    await policy.validate('https://cached.example/a');
    await policy.validate('https://cached.example/b');
    expect(resolveHost).toHaveBeenCalledTimes(1);
    now = 200;
    await policy.validate('https://cached.example/c');
    expect(resolveHost).toHaveBeenCalledTimes(2);
  });

  it('only allows HTTPS or local data/blob documents for subresources', async () => {
    const policy = createWebPanelPolicy({
      resolveHost: async (host) => (host === 'private.example' ? ['127.0.0.1'] : ['93.184.216.34']),
      cacheTtlMs: 0,
    });
    await expect(policy.validateResource('https://cdn.example/app.js')).resolves.toEqual({
      ok: true,
    });
    await expect(policy.validateResource('data:image/png;base64,AA==')).resolves.toEqual({
      ok: true,
    });
    await expect(policy.validateResource('blob:https://docs.example/123')).resolves.toEqual({
      ok: true,
    });
    await expect(policy.validateResource('http://cdn.example/app.js')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-protocol',
    });
    await expect(policy.validateResource('file:///etc/passwd')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-protocol',
    });
    await expect(policy.validateResource('https://private.example/api')).resolves.toMatchObject({
      ok: false,
      code: 'blocked-private',
    });
    expect(checkWebPanelResource('memoflow://internal')).toMatchObject({
      ok: false,
      code: 'blocked-protocol',
    });
  });
});
