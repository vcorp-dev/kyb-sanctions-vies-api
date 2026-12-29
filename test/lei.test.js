import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateLeiChecksum,
  computeLeiCheckDigits,
  normalizeLei,
} from '../src/lei/checksum.js';
import { GleifClient } from '../src/lei/client.js';
import { SqliteCache } from '../src/cache/sqliteCache.js';

describe('ISO 17442 LEI mod-97 checksum & GLEIF client', () => {
  it('validates real ISO 17442 LEI codes with mod-97 checksum', () => {
    // Verified real LEIs: Apple Inc. (HWUPKR0MPOU8FGXBT394), Google LLC (5493006MHB84DD0ZWV18)
    for (const lei of ['HWUPKR0MPOU8FGXBT394', '5493006MHB84DD0ZWV18', '5493-006M-HB84-DD0Z-WV18']) {
      const res = validateLeiChecksum(lei);
      assert.equal(res.valid, true, `Expected ${lei} to be valid: ${res.reason}`);
      assert.equal(res.reason, null);
    }
  });

  it('computes check digits matching ISO 17442 specification', () => {
    assert.equal(computeLeiCheckDigits('HWUPKR0MPOU8FGXBT3'), '94');
    assert.equal(computeLeiCheckDigits('5493006MHB84DD0ZWV'), '18');
  });

  it('rejects bad checksum, wrong length, and non-alphanumeric characters', () => {
    const badCheck = validateLeiChecksum('5493006MHB84DD0ZWV19');
    assert.equal(badCheck.valid, false);
    assert.match(badCheck.reason, /INVALID_CHECKSUM/);

    const shortLei = validateLeiChecksum('5493006MHB84');
    assert.equal(shortLei.valid, false);
    assert.match(shortLei.reason, /INVALID_LENGTH/);

    const badFmt = validateLeiChecksum('5493006MHB84DD0ZWVAB');
    assert.equal(badFmt.valid, false);
    assert.match(badFmt.reason, /INVALID_FORMAT/);

    assert.equal(normalizeLei(' 5493-006m-hb84-dd0z-wv18 '), '5493006MHB84DD0ZWV18');
  });

  it('caches GLEIF responses in SQLite and avoids duplicate upstream calls', async () => {
    let calls = 0;
    const cache = new SqliteCache(':memory:');
    const client = new GleifClient({
      cache,
      fetchFn: async () => {
        calls++;
        return new Response(
          JSON.stringify({
            data: {
              id: '5493006MHB84DD0ZWV18',
              attributes: {
                lei: '5493006MHB84DD0ZWV18',
                entity: {
                  legalName: { name: 'Google LLC' },
                  status: 'ACTIVE',
                  jurisdiction: 'US-DE',
                  legalAddress: { city: 'Wilmington', country: 'US' },
                  headquartersAddress: { city: 'Mountain View', country: 'US' },
                },
                registration: {
                  status: 'ISSUED',
                  managingLou: '5493001KJTIIGC8Y1R12',
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/vnd.api+json' } },
        );
      },
    });

    const first = await client.lookup('5493006MHB84DD0ZWV18');
    assert.equal(calls, 1);
    assert.equal(first.found, true);
    assert.equal(first.cached, false);
    assert.equal(first.entity.legalName, 'Google LLC');

    const second = await client.lookup('5493006MHB84DD0ZWV18');
    assert.equal(calls, 1);
    assert.equal(second.found, true);
    assert.equal(second.cached, true);
    assert.equal(second.entity.legalName, 'Google LLC');

    // Invalid checksum never hits GLEIF
    const invalid = await client.lookup('5493006MHB84DD0ZWV99');
    assert.equal(calls, 1);
    assert.equal(invalid.validFormat, false);
    assert.equal(invalid.status, 'INVALID_FORMAT');

    cache.close();
  });
});
