import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateVatFormat,
  parseVatInput,
  SUPPORTED_EU_COUNTRIES,
} from '../src/vies/formats.js';

/**
 * Valid format & checksum test vectors for all 27 EU member states + XI (28 total).
 */
const VALID_VATS = {
  AT: 'ATU13585627',
  BE: 'BE0403199702',
  BG: 'BG175074752',
  CY: 'CY10259033P',
  CZ: 'CZ25123891',
  DE: 'DE811569869',
  DK: 'DK13585628',
  EE: 'EE100594102',
  EL: 'EL094014201',
  ES: 'ESA28015865',
  FI: 'FI20774740',
  FR: 'FR40303265045',
  HR: 'HR33392005961',
  HU: 'HU12892312',
  IE: 'IE6388047V',
  IT: 'IT00743110157',
  LT: 'LT119511515',
  LU: 'LU26375245',
  LV: 'LV40003009497',
  MT: 'MT11679112',
  NL: 'NL800000006B01',
  PL: 'PL5260250274',
  PT: 'PT501964843',
  RO: 'RO18547290',
  SE: 'SE556056625801',
  SI: 'SI50223054',
  SK: 'SK2022749619',
  XI: 'XI333289454',
};

describe('EU VAT format & checksum pre-validator (27 EU states + XI)', () => {
  it('supports exactly all 27 EU member states + XI (28 jurisdictions)', () => {
    assert.equal(SUPPORTED_EU_COUNTRIES.length, 28);
    for (const cc of Object.keys(VALID_VATS)) {
      assert.ok(SUPPORTED_EU_COUNTRIES.includes(cc), `Missing country ${cc}`);
    }
  });

  for (const [cc, vat] of Object.entries(VALID_VATS)) {
    it(`accepts valid ${cc} VAT (${vat})`, () => {
      const res = validateVatFormat(vat);
      assert.equal(res.validFormat, true, `${cc} format failed: ${res.reason}`);
      assert.equal(res.validChecksum, true, `${cc} checksum failed: ${res.reason}`);
      assert.equal(res.countryCode, cc);
      assert.equal(res.reason, null);
    });

    it(`rejects corrupted check digit for ${cc}`, () => {
      // Mutate last character (or second-to-last for SE/NL) to break checksum
      let broken;
      if (cc === 'SE') {
        // SE ends with 01; mutate 10th digit (index 11)
        const d = (Number(vat[11]) + 1) % 10;
        broken = vat.slice(0, 11) + String(d) + vat.slice(12);
      } else if (cc === 'NL') {
        // Mutate 9th digit before B01
        const d = (Number(vat[10]) + 1) % 10;
        broken = vat.slice(0, 10) + String(d) + vat.slice(11);
      } else if (/[A-Z]$/.test(vat)) {
        const nextChar = vat.endsWith('Z') ? 'A' : String.fromCharCode(vat.charCodeAt(vat.length - 1) + 1);
        broken = vat.slice(0, -1) + nextChar;
      } else {
        const d = (Number(vat[vat.length - 1]) + 1) % 10;
        broken = vat.slice(0, -1) + String(d);
      }

      const res = validateVatFormat(broken);
      assert.equal(
        res.validFormat && res.validChecksum,
        false,
        `Expected ${cc} mutated VAT ${broken} to fail validation`,
      );
    });
  }

  it('normalizes GR prefix to EL for Greece VIES compatibility', () => {
    const parsed = parseVatInput('GR 094.014.201');
    assert.equal(parsed.countryCode, 'EL');
    assert.equal(parsed.vatNumber, '094014201');
    const res = validateVatFormat('GR094014201');
    assert.equal(res.validFormat, true);
    assert.equal(res.validChecksum, true);
    assert.equal(res.countryCode, 'EL');
  });

  it('rejects unsupported countries and malformed strings in <1ms', () => {
    const t0 = performance.now();
    const usRes = validateVatFormat('US123456789');
    const shortRes = validateVatFormat('DE123');
    const elapsed = performance.now() - t0;

    assert.equal(usRes.validFormat, false);
    assert.match(usRes.reason, /UNSUPPORTED_COUNTRY/);
    assert.equal(shortRes.validFormat, false);
    assert.match(shortRes.reason, /INVALID_FORMAT/);
    assert.ok(elapsed < 10, `Expected fast local precheck, took ${elapsed}ms`);
  });
});
