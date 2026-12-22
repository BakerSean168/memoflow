import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MobilePairingPreference } from './mobile-pairing-preference';

describe('MobilePairingPreference', () => {
  let dataRoot: string;

  beforeEach(async () => {
    dataRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mobile-pairing-pref-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dataRoot, { recursive: true, force: true });
  });

  it('defaults to disabled per Profile and persists explicit opt-in', () => {
    const preference = new MobilePairingPreference(dataRoot);
    expect(preference.get('profile-a')).toBe(false);
    preference.set('profile-a', true);
    expect(preference.get('profile-a')).toBe(true);
    expect(preference.get('profile-b')).toBe(false);

    const reloaded = new MobilePairingPreference(dataRoot);
    expect(reloaded.get('profile-a')).toBe(true);
    expect(reloaded.get('profile-b')).toBe(false);
  });

  it('writes atomically and never stores credentials or grant secrets', () => {
    const preference = new MobilePairingPreference(dataRoot);
    preference.set('profile-a', true);
    const files = fs.readdirSync(dataRoot);
    expect(files).toEqual(['mobile-pairing-preferences.json']);
    const raw = fs.readFileSync(path.join(dataRoot, files[0]!), 'utf8');
    expect(JSON.parse(raw)).toEqual({ version: 1, profiles: { 'profile-a': true } });
    expect(raw).not.toMatch(/credential|token|secret|grant/i);
    expect(fs.statSync(path.join(dataRoot, files[0]!)).mode & 0o077).toBe(0);
  });

  it('disabling removes the opt-in and malformed files fall back to off', async () => {
    const preference = new MobilePairingPreference(dataRoot);
    preference.set('profile-a', true);
    preference.set('profile-a', false);
    expect(new MobilePairingPreference(dataRoot).get('profile-a')).toBe(false);

    await fs.promises.writeFile(
      path.join(dataRoot, 'mobile-pairing-preferences.json'),
      '{not json',
      'utf8',
    );
    expect(new MobilePairingPreference(dataRoot).get('profile-a')).toBe(false);
  });
});
