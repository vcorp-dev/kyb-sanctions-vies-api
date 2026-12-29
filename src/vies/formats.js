/**
 * Strict country-specific EU VAT format & checksum pre-validator
 * covering all 27 EU member states + XI (Northern Ireland).
 *
 * Rejects syntactically invalid or bad-checksum VAT numbers in <1ms
 * without touching the EU VIES service.
 */

function digitAt(str, idx) {
  return str.charCodeAt(idx) - 48;
}

function luhnCheck(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digitAt(digits, i);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function iso7064Mod11_10(digits) {
  let product = 10;
  for (let i = 0; i < digits.length - 1; i++) {
    let sum = (digitAt(digits, i) + product) % 10;
    if (sum === 0) sum = 10;
    product = (2 * sum) % 11;
  }
  const check = (11 - product) % 10;
  return check === digitAt(digits, digits.length - 1);
}

function mod97Alnum(code) {
  let rem = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      rem = (rem * 10 + (c - 48)) % 97;
    } else if (c >= 65 && c <= 90) {
      rem = (rem * 100 + (c - 55)) % 97;
    } else {
      return -1;
    }
  }
  return rem;
}

/**
 * Country-specific validators keyed by VIES 2-letter member state code.
 * Note: Greece uses `EL` in VIES (`GR` is normalized to `EL`).
 */
const VALIDATORS = {
  // Austria: ATU + 8 digits
  AT: {
    regex: /^U\d{8}$/,
    checksum(n) {
      const weights = [1, 2, 1, 2, 1, 2, 1];
      let sum = 0;
      for (let i = 0; i < 7; i++) {
        let p = digitAt(n, i + 1) * weights[i];
        if (p > 9) p = Math.floor(p / 10) + (p % 10);
        sum += p;
      }
      const check = (10 - ((sum + 4) % 10)) % 10;
      return check === digitAt(n, 8);
    },
  },

  // Belgium: 10 digits starting with 0 or 1, mod-97
  BE: {
    regex: /^[01]\d{9}$/,
    checksum(n) {
      const base = Number(n.slice(0, 8));
      const check = Number(n.slice(8, 10));
      return 97 - (base % 97) === check;
    },
  },

  // Bulgaria: 9 digits (EIK) or 10 digits (EGN/PNF)
  BG: {
    regex: /^\d{9,10}$/,
    checksum(n) {
      if (n.length === 9) {
        let sum = 0;
        for (let i = 0; i < 8; i++) sum += digitAt(n, i) * (i + 1);
        let rem = sum % 11;
        if (rem === 10) {
          sum = 0;
          for (let i = 0; i < 8; i++) sum += digitAt(n, i) * (i + 3);
          rem = sum % 11;
          if (rem === 10) rem = 0;
        }
        return rem === digitAt(n, 8);
      }
      // 10-digit: EGN or PNF or special VAT
      const wEgn = [2, 4, 8, 5, 10, 9, 7, 3, 6];
      let s1 = 0;
      for (let i = 0; i < 9; i++) s1 += digitAt(n, i) * wEgn[i];
      let r1 = s1 % 11;
      if (r1 === 10) r1 = 0;
      if (r1 === digitAt(n, 9)) return true;

      const wPnf = [21, 19, 17, 13, 11, 9, 7, 3, 1];
      let s2 = 0;
      for (let i = 0; i < 9; i++) s2 += digitAt(n, i) * wPnf[i];
      if (s2 % 10 === digitAt(n, 9)) return true;

      const wOther = [4, 3, 2, 7, 6, 5, 4, 3, 2];
      let s3 = 0;
      for (let i = 0; i < 9; i++) s3 += digitAt(n, i) * wOther[i];
      const r3 = 11 - (s3 % 11);
      if (r3 === 10) return false;
      return (r3 === 11 ? 0 : r3) === digitAt(n, 9);
    },
  },

  // Cyprus: 8 digits + 1 letter
  CY: {
    regex: /^[0134569]\d{7}[A-Z]$/,
    checksum(n) {
      const oddMap = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21];
      let sum = 0;
      for (let i = 0; i < 8; i++) {
        const d = digitAt(n, i);
        sum += i % 2 === 0 ? oddMap[d] : d;
      }
      const expected = String.fromCharCode(65 + (sum % 26));
      return n[8] === expected;
    },
  },

  // Czechia: 8, 9, or 10 digits
  CZ: {
    regex: /^\d{8,10}$/,
    checksum(n) {
      if (n.length === 8) {
        if (n[0] === '9') return false;
        const w = [8, 7, 6, 5, 4, 3, 2];
        let sum = 0;
        for (let i = 0; i < 7; i++) sum += digitAt(n, i) * w[i];
        const rem = sum % 11;
        let check;
        if (rem === 0) check = 1;
        else if (rem === 1) check = 0;
        else check = 11 - rem;
        return check === digitAt(n, 7);
      }
      if (n.length === 9 && n[0] === '6') {
        const w = [8, 7, 6, 5, 4, 3, 2];
        let sum = 0;
        for (let i = 1; i < 8; i++) sum += digitAt(n, i) * w[i - 1];
        const rem = sum % 11;
        let check;
        if (rem === 0) check = 8;
        else if (rem === 1) check = 7;
        else check = (8 - ((11 - rem) % 10) + 10) % 10;
        return check === digitAt(n, 8);
      }
      if (n.length === 10) {
        return BigInt(n) % 11n === 0n;
      }
      // 9-digit individuals (birth numbers)
      return true;
    },
  },

  // Germany: 9 digits, ISO 7064 MOD 11,10
  DE: {
    regex: /^[1-9]\d{8}$/,
    checksum(n) {
      return iso7064Mod11_10(n);
    },
  },

  // Denmark: 8 digits, mod-11 weighted
  DK: {
    regex: /^[1-9]\d{7}$/,
    checksum(n) {
      const w = [2, 7, 6, 5, 4, 3, 2, 1];
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += digitAt(n, i) * w[i];
      return sum % 11 === 0;
    },
  },

  // Estonia: 9 digits
  EE: {
    regex: /^10\d{7}$/,
    checksum(n) {
      const w = [3, 7, 1, 3, 7, 1, 3, 7];
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += digitAt(n, i) * w[i];
      const check = (10 - (sum % 10)) % 10;
      return check === digitAt(n, 8);
    },
  },

  // Greece (VIES prefix EL): 9 digits
  EL: {
    regex: /^\d{9}$/,
    checksum(n) {
      const w = [256, 128, 64, 32, 16, 8, 4, 2];
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += digitAt(n, i) * w[i];
      const check = (sum % 11) % 10;
      return check === digitAt(n, 8);
    },
  },

  // Spain: 9 characters (NIF/NIE/CIF)
  ES: {
    regex: /^[A-Z0-9]\d{7}[A-Z0-9]$/,
    checksum(n) {
      const dniLetters = 'TRWAGMYFPDXBNJZSQVHLCKE';
      // National individuals (DNI)
      if (/^\d{8}[A-Z]$/.test(n)) {
        return n[8] === dniLetters[Number(n.slice(0, 8)) % 23];
      }
      // Foreigners (NIE: X/Y/Z)
      if (/^[XYZ]\d{7}[A-Z]$/.test(n)) {
        const prefix = { X: '0', Y: '1', Z: '2' }[n[0]];
        return n[8] === dniLetters[Number(prefix + n.slice(1, 8)) % 23];
      }
      // Legal entities (CIF)
      if (/^[ABCDEFGHJKLMNPQRSUVW]\d{7}[0-9A-J]$/.test(n)) {
        let sum = 0;
        for (let i = 1; i <= 7; i++) {
          const d = digitAt(n, i);
          if (i % 2 === 1) {
            const dbl = d * 2;
            sum += Math.floor(dbl / 10) + (dbl % 10);
          } else {
            sum += d;
          }
        }
        const control = (10 - (sum % 10)) % 10;
        const controlLetter = 'JABCDEFGHI'[control];
        if ('KPQRSW'.includes(n[0])) return n[8] === controlLetter;
        if ('ABEH'.includes(n[0])) return n[8] === String(control);
        return n[8] === String(control) || n[8] === controlLetter;
      }
      return false;
    },
  },

  // Finland: 8 digits
  FI: {
    regex: /^\d{8}$/,
    checksum(n) {
      const w = [7, 9, 10, 5, 8, 4, 2];
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += digitAt(n, i) * w[i];
      const rem = 11 - (sum % 11);
      if (rem === 10) return false;
      const check = rem === 11 ? 0 : rem;
      return check === digitAt(n, 7);
    },
  },

  // France: 2 chars (digits or letters excl. O/I) + 9-digit SIREN
  FR: {
    regex: /^[0-9A-HJ-NP-Z]{2}\d{9}$/,
    checksum(n) {
      if (/^\d{2}/.test(n)) {
        const key = Number(n.slice(0, 2));
        const siren = Number(n.slice(2));
        return (12 + 3 * (siren % 97)) % 97 === key;
      }
      // Alphanumeric key format (newer French VAT numbers)
      const alphabet = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
      const c1 = alphabet.indexOf(n[0]);
      const c2 = alphabet.indexOf(n[1]);
      if (c1 < 0 || c2 < 0) return false;
      const siren = Number(n.slice(2));
      const d1IsDigit = /\d/.test(n[0]);
      const s = d1IsDigit ? c1 * 24 + c2 - 10 : c1 * 34 + c2 - 100;
      const expected = (siren + 1 + Math.floor(s / 11)) % 11;
      return s % 11 === expected;
    },
  },

  // Croatia: 11 digits (OIB), ISO 7064 MOD 11,10
  HR: {
    regex: /^\d{11}$/,
    checksum(n) {
      return iso7064Mod11_10(n);
    },
  },

  // Hungary: 8 digits
  HU: {
    regex: /^\d{8}$/,
    checksum(n) {
      const w = [9, 7, 3, 1, 9, 7, 3];
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += digitAt(n, i) * w[i];
      const check = (10 - (sum % 10)) % 10;
      return check === digitAt(n, 7);
    },
  },

  // Ireland: 7 digits + 1-2 letters OR 1 digit + char + 5 digits + 1 letter
  IE: {
    regex: /^(\d{7}[A-W][A-I]?|\d[A-Z+*]\d{5}[A-W])$/,
    checksum(n) {
      const letters = 'WABCDEFGHIJKLMNOPQRSTUV';
      if (/^\d[A-Z+*]\d{5}[A-W]$/.test(n)) {
        // Old style: 1 digit + char + 5 digits + check letter
        const digits = '0' + n.slice(2, 7) + n[0];
        let sum = 0;
        for (let i = 0; i < 7; i++) sum += digitAt(digits, i) * (8 - i);
        return n[7] === letters[sum % 23];
      }
      // New style: 7 digits + check letter (+ optional 9th char A-I or W)
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += digitAt(n, i) * (8 - i);
      if (n.length === 9 && n[8] !== 'W') {
        const ninthVal = n.charCodeAt(8) - 64; // A=1..I=9
        sum += ninthVal * 9;
      }
      return n[7] === letters[sum % 23];
    },
  },

  // Italy: 11 digits, Luhn-variant + office code check
  IT: {
    regex: /^\d{11}$/,
    checksum(n) {
      const office = Number(n.slice(7, 10));
      if (!((office >= 1 && office <= 100) || office === 120 || office === 121 || office === 888 || office === 999)) {
        return false;
      }
      let sum = 0;
      for (let i = 0; i < 10; i++) {
        let d = digitAt(n, i);
        if (i % 2 === 1) {
          d *= 2;
          if (d > 9) d -= 9;
        }
        sum += d;
      }
      const check = (10 - (sum % 10)) % 10;
      return check === digitAt(n, 10);
    },
  },

  // Lithuania: 9 or 12 digits
  LT: {
    regex: /^(\d{9}|\d{12})$/,
    checksum(n) {
      if (n.length === 9) {
        if (n[7] !== '1') return false;
        let sum = 0;
        for (let i = 0; i < 8; i++) sum += digitAt(n, i) * (i + 1);
        let rem = sum % 11;
        if (rem === 10) {
          const w2 = [3, 4, 5, 6, 7, 8, 9, 1];
          sum = 0;
          for (let i = 0; i < 8; i++) sum += digitAt(n, i) * w2[i];
          rem = sum % 11;
          if (rem === 10) rem = 0;
        }
        return rem === digitAt(n, 8);
      }
      // 12 digits
      if (n[10] !== '1') return false;
      const w1 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 2];
      let sum = 0;
      for (let i = 0; i < 11; i++) sum += digitAt(n, i) * w1[i];
      let rem = sum % 11;
      if (rem === 10) {
        const w2 = [3, 4, 5, 6, 7, 8, 9, 1, 2, 3, 4];
        sum = 0;
        for (let i = 0; i < 11; i++) sum += digitAt(n, i) * w2[i];
        rem = sum % 11;
        if (rem === 10) rem = 0;
      }
      return rem === digitAt(n, 11);
    },
  },

  // Luxembourg: 8 digits, mod-89
  LU: {
    regex: /^\d{8}$/,
    checksum(n) {
      return Number(n.slice(0, 6)) % 89 === Number(n.slice(6, 8));
    },
  },

  // Latvia: 11 digits
  LV: {
    regex: /^\d{11}$/,
    checksum(n) {
      // Natural persons start with 0-3 (date of birth DDMMYY)
      if (digitAt(n, 0) <= 3) {
        const day = Number(n.slice(0, 2));
        const month = Number(n.slice(2, 4));
        return day >= 1 && day <= 31 && month >= 1 && month <= 12;
      }
      // Legal entities start with 4-9
      const w = [9, 1, 4, 8, 3, 10, 2, 5, 7, 6];
      let sum = 0;
      for (let i = 0; i < 10; i++) sum += digitAt(n, i) * w[i];
      let check = 3 - (sum % 11);
      if (check < -1) check += 11;
      if (check === -1) return false;
      return check === digitAt(n, 10);
    },
  },

  // Malta: 8 digits, mod-37
  MT: {
    regex: /^[1-9]\d{7}$/,
    checksum(n) {
      const w = [3, 4, 6, 7, 8, 9];
      let sum = 0;
      for (let i = 0; i < 6; i++) sum += digitAt(n, i) * w[i];
      let check = 37 - (sum % 37);
      if (check === 37) check = 0;
      return check === Number(n.slice(6, 8));
    },
  },

  // Netherlands: 9 digits + B + 2 digits (classic mod-11 OR post-2020 mod-97)
  NL: {
    regex: /^\d{9}B\d{2}$/,
    checksum(n) {
      // Classic 11-proef for legal entities
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += digitAt(n, i) * (9 - i);
      sum -= digitAt(n, 8);
      if (sum % 11 === 0) return true;

      // Post-2020 sole proprietor mod-97 on 'NL' + 12 chars
      return mod97Alnum(`NL${n}`) === 1;
    },
  },

  // Poland: 10 digits (NIP)
  PL: {
    regex: /^\d{10}$/,
    checksum(n) {
      const w = [6, 5, 7, 2, 3, 4, 5, 6, 7];
      let sum = 0;
      for (let i = 0; i < 9; i++) sum += digitAt(n, i) * w[i];
      const rem = sum % 11;
      if (rem === 10) return false;
      return rem === digitAt(n, 9);
    },
  },

  // Portugal: 9 digits (NIF)
  PT: {
    regex: /^[12356789]\d{8}$/,
    checksum(n) {
      const w = [9, 8, 7, 6, 5, 4, 3, 2];
      let sum = 0;
      for (let i = 0; i < 8; i++) sum += digitAt(n, i) * w[i];
      const rem = 11 - (sum % 11);
      const check = rem >= 10 ? 0 : rem;
      return check === digitAt(n, 8);
    },
  },

  // Romania: 2 to 10 digits
  RO: {
    regex: /^[1-9]\d{1,9}$/,
    checksum(n) {
      const w = [7, 5, 3, 2, 1, 7, 5, 3, 2];
      const padded = n.slice(0, -1).padStart(9, '0');
      let sum = 0;
      for (let i = 0; i < 9; i++) sum += digitAt(padded, i) * w[i];
      const check = ((sum * 10) % 11) % 10;
      return check === digitAt(n, n.length - 1);
    },
  },

  // Sweden: 12 digits ending in 01, Luhn on first 10 digits
  SE: {
    regex: /^\d{10}01$/,
    checksum(n) {
      return luhnCheck(n.slice(0, 10));
    },
  },

  // Slovenia: 8 digits
  SI: {
    regex: /^[1-9]\d{7}$/,
    checksum(n) {
      const w = [8, 7, 6, 5, 4, 3, 2];
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += digitAt(n, i) * w[i];
      const rem = 11 - (sum % 11);
      if (rem === 11) return false;
      const check = rem === 10 ? 0 : rem;
      return check === digitAt(n, 7);
    },
  },

  // Slovakia: 10 digits divisible by 11
  SK: {
    regex: /^[1-9]\d{9}$/,
    checksum(n) {
      return BigInt(n) % 11n === 0n;
    },
  },

  // Northern Ireland (XI): UK VAT rules (9 or 12 digits, GD000-499, HA500-999)
  XI: {
    regex: /^(\d{9}|\d{12}|GD[0-4]\d{2}|HA[5-9]\d{2})$/,
    checksum(n) {
      if (n.startsWith('GD') || n.startsWith('HA')) return true;
      const w = [8, 7, 6, 5, 4, 3, 2];
      let sum = 0;
      for (let i = 0; i < 7; i++) sum += digitAt(n, i) * w[i];
      const check = Number(n.slice(7, 9));
      const oldValid = (sum + check) % 97 === 0;
      const newValid = (sum + check + 55) % 97 === 0;
      return oldValid || newValid;
    },
  },
};

export const SUPPORTED_EU_COUNTRIES = Object.freeze(Object.keys(VALIDATORS));

/**
 * Parse and normalize a VAT string (e.g. "DE 811-569-869" -> { countryCode: "DE", vatNumber: "811569869" }).
 * Normalizes Greece `GR` -> `EL` for VIES compatibility.
 *
 * @param {string} rawVat
 * @param {string} [explicitCountryCode]
 */
export function parseVatInput(rawVat, explicitCountryCode) {
  const cleaned = String(rawVat || '')
    .replace(/[\s.\-/]+/g, '')
    .toUpperCase();

  let countryCode = explicitCountryCode
    ? String(explicitCountryCode).trim().toUpperCase()
    : '';
  let vatNumber = cleaned;

  if (!countryCode && /^[A-Z]{2}/.test(cleaned)) {
    countryCode = cleaned.slice(0, 2);
    vatNumber = cleaned.slice(2);
  } else if (countryCode && vatNumber.startsWith(countryCode)) {
    vatNumber = vatNumber.slice(countryCode.length);
  }

  if (countryCode === 'GR') {
    countryCode = 'EL';
  }

  return {
    countryCode,
    vatNumber,
    normalized: `${countryCode}${vatNumber}`,
  };
}

/**
 * Validate EU VAT syntax and country-specific checksum locally (<1ms, zero network).
 * @param {string} rawVat
 * @param {string} [explicitCountryCode]
 * @returns {{
 *   validFormat: boolean,
 *   validChecksum: boolean,
 *   countryCode: string,
 *   vatNumber: string,
 *   normalized: string,
 *   reason: string | null
 * }}
 */
export function validateVatFormat(rawVat, explicitCountryCode) {
  const { countryCode, vatNumber, normalized } = parseVatInput(rawVat, explicitCountryCode);

  if (!countryCode || !VALIDATORS[countryCode]) {
    return {
      validFormat: false,
      validChecksum: false,
      countryCode,
      vatNumber,
      normalized,
      reason: `UNSUPPORTED_COUNTRY: '${countryCode || 'NONE'}' is not one of the 27 EU member states or XI`,
    };
  }

  const spec = VALIDATORS[countryCode];
  if (!spec.regex.test(vatNumber)) {
    return {
      validFormat: false,
      validChecksum: false,
      countryCode,
      vatNumber,
      normalized,
      reason: `INVALID_FORMAT: VAT number '${vatNumber}' does not match ${countryCode} syntax`,
    };
  }

  const validChecksum = spec.checksum(vatNumber);
  if (!validChecksum) {
    return {
      validFormat: true,
      validChecksum: false,
      countryCode,
      vatNumber,
      normalized,
      reason: `INVALID_CHECKSUM: VAT number '${normalized}' failed ${countryCode} check-digit validation`,
    };
  }

  return {
    validFormat: true,
    validChecksum: true,
    countryCode,
    vatNumber,
    normalized,
    reason: null,
  };
}
