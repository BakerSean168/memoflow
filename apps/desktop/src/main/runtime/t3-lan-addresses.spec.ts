import { describe, expect, it } from 'vitest';
import { buildLanCandidateUrls, collectLanIpv4Addresses } from './t3-lan-addresses';

const entries = (address: string, family: string | number = 'IPv4', internal = false) => [
  { address, family, internal },
];

describe('T3 LAN candidate addresses', () => {
  it('returns non-loopback IPv4 LAN addresses and skips link-local/loopback', () => {
    const interfaces = {
      lo: entries('127.0.0.1', 'IPv4', true),
      eth0: [
        ...entries('192.168.1.20'),
        ...entries('fe80::1', 'IPv6'),
        ...entries('169.254.10.2'),
        ...entries('10.0.0.5', 4),
      ],
      docker0: entries('172.17.0.1'),
      wifi: entries('192.168.1.20'),
    };
    expect(collectLanIpv4Addresses(interfaces)).toEqual(['10.0.0.5', '172.17.0.1', '192.168.1.20']);
    expect(buildLanCandidateUrls(4001, interfaces)).toEqual([
      'http://10.0.0.5:4001',
      'http://172.17.0.1:4001',
      'http://192.168.1.20:4001',
    ]);
  });

  it('returns no candidates when only loopback or link-local interfaces exist', () => {
    const interfaces = {
      lo: entries('127.0.0.1', 'IPv4', true),
      link: entries('169.254.1.1'),
      v6: entries('::1', 'IPv6'),
    };
    expect(buildLanCandidateUrls(4001, interfaces)).toEqual([]);
  });

  it('rejects invalid ports and malformed addresses', () => {
    expect(() => buildLanCandidateUrls(0, {})).toThrow(RangeError);
    expect(() => buildLanCandidateUrls(70000, {})).toThrow(RangeError);
    expect(() => buildLanCandidateUrls(1.5, {})).toThrow(RangeError);
    expect(
      collectLanIpv4Addresses({
        eth0: entries('999.1.1.1'),
        eth1: entries('not-an-ip'),
      }),
    ).toEqual([]);
  });
});
