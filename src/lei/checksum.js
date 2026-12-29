/**
 * ISO 17442 Legal Entity Identifier (LEI) format & MOD-97-10 (ISO 7064) checksum validator.
 *
 * Structure: 20 alphanumeric characters [0-9A-Z]:
 *  - Chars 1-4:  LOU prefix (4 alphanumeric)
 *  - Chars 5-18: Entity-specific part (14 alphanumeric)
 *  - Chars 19-20: 2 numeric check digits (ISO 7064 MOD 97-10)
 */

const LEI_REGEX = /^[0-9A-Z]{18}[0-9]{2}$/;

/**
 * Normalize an LEI string (trim, strip spaces/hyphens, uppercase).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeLei(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\s-]+/g, '').toUpperCase();
}

/**
 * Compute ISO 7064 MOD 97-10 remainder for an alphanumeric string
 * (A=10, B=11, ..., Z=35).
 * @param {string} code
 * @returns {number}
 */
export function mod97(code) {
  let remainder = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      remainder = (remainder * 10 + (ch - 48)) % 97;
    } else if (ch >= 65 && ch <= 90) {
      const val = ch - 55; // 'A' (65) -> 10
      remainder = (remainder * 100 + val) % 97;
    } else {
      return -1;
    }
  }
  return remainder;
}

/**
 * Compute the 2-digit ISO 17442 check digits for an 18-character LEI prefix.
 * @param {string} prefix18
 * @returns {string}
 */
export function computeLeiCheckDigits(prefix18) {
  const normalized = normalizeLei(prefix18);
  if (!/^[0-9A-Z]{18}$/.test(normalized)) {
    throw new Error('LEI prefix must be exactly 18 alphanumeric characters');
  }
  const rem = mod97(`${normalized}00`);
  const check = 98 - rem;
  return String(check).padStart(2, '0');
}

/**
 * Validate an LEI format and ISO 17442 MOD-97-10 checksum.
 * @param {string} rawLei
 * @returns {{ valid: boolean, normalized: string, reason: string | null }}
 */
export function validateLeiChecksum(rawLei) {
  const normalized = normalizeLei(rawLei);
  if (normalized.length !== 20) {
    return {
      valid: false,
      normalized,
      reason: `INVALID_LENGTH: expected 20 characters, got ${normalized.length}`,
    };
  }
  if (!LEI_REGEX.test(normalized)) {
    return {
      valid: false,
      normalized,
      reason: 'INVALID_FORMAT: must be 18 alphanumeric characters followed by 2 check digits',
    };
  }
  const rem = mod97(normalized);
  if (rem !== 1) {
    return {
      valid: false,
      normalized,
      reason: `INVALID_CHECKSUM: ISO 17442 mod-97 remainder was ${rem}, expected 1`,
    };
  }
  return {
    valid: true,
    normalized,
    reason: null,
  };
}
