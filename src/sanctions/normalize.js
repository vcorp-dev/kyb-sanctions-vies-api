/**
 * Fast, deterministic Unicode transliteration, tokenization, character trigrams,
 * and Jaro-Winkler similarity for sanctions entity/person screening.
 */

const CYRILLIC_TO_LATIN = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g',
};

const SPECIAL_LATIN = {
  ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th',
};

const LEGAL_SUFFIX_STOPWORDS = new Set([
  'llc', 'ltd', 'limited', 'inc', 'incorporated', 'corp', 'corporation',
  'gmbh', 'ag', 'sa', 'sarl', 'bv', 'nv', 'plc', 'co', 'company',
  'jsc', 'ojsc', 'pjsc', 'ao', 'pao', 'ooo', 'zao', 'srl', 'spa', 'sl',
  'fzco', 'fze', 'dmcc', 'pte', 'sdn', 'bhd', 'the',
]);

/**
 * Transliterate Unicode text (diacritics + Cyrillic + special Latin) to lowercase ASCII.
 * @param {string} input
 * @returns {string}
 */
export function normalizeText(input) {
  if (!input || typeof input !== 'string') return '';
  let str = input.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (CYRILLIC_TO_LATIN[ch] !== undefined) {
      out += CYRILLIC_TO_LATIN[ch];
    } else if (SPECIAL_LATIN[ch] !== undefined) {
      out += SPECIAL_LATIN[ch];
    } else if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      out += ch;
    } else {
      out += ' ';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Tokenize normalized text, optionally stripping common corporate legal suffixes.
 * @param {string} normalized
 * @param {boolean} [stripLegalSuffixes]
 * @returns {string[]}
 */
export function tokenize(normalized, stripLegalSuffixes = true) {
  if (!normalized) return [];
  const raw = normalized.split(' ').filter(Boolean);
  if (!stripLegalSuffixes) return raw;
  const filtered = raw.filter((t) => !LEGAL_SUFFIX_STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : raw;
}

/**
 * Produce a canonical form with sorted tokens (helps match "LAST, FIRST" vs "FIRST LAST").
 * @param {string} input
 * @returns {string}
 */
export function canonicalTokenString(input) {
  const norm = normalizeText(input);
  const tokens = tokenize(norm, true);
  return [...tokens].sort().join(' ');
}

/**
 * Extract unique character trigrams (padded with spaces like Postgres pg_trgm).
 * @param {string} normalized
 * @returns {Set<string>}
 */
export function extractTrigrams(normalized) {
  const grams = new Set();
  if (!normalized) return grams;
  const padded = `  ${normalized} `;
  for (let i = 0; i <= padded.length - 3; i++) {
    grams.add(padded.slice(i, i + 3));
  }
  return grams;
}

/**
 * Trigram Jaccard similarity (equivalent to Postgres pg_trgm similarity).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function trigramSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = extractTrigrams(a);
  const setB = extractTrigrams(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const g of setA) {
    if (setB.has(g)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Jaro-Winkler similarity between two normalized strings (0..1).
 * @param {string} s1
 * @param {string} s2
 * @returns {number}
 */
export function jaroWinkler(s1, s2) {
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;

  const len1 = s1.length;
  const len2 = s2.length;
  const matchDist = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);

  const s1Matches = new Uint8Array(len1);
  const s2Matches = new Uint8Array(len2);

  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDist);
    const end = Math.min(i + matchDist + 1, len2);
    for (let j = start; j < end; j++) {
      if (s2Matches[j] || s1[i] !== s2[j]) continue;
      s1Matches[i] = 1;
      s2Matches[j] = 1;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }

  const jaro =
    (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;

  let prefix = 0;
  const maxPrefix = Math.min(4, len1, len2);
  while (prefix < maxPrefix && s1[prefix] === s2[prefix]) {
    prefix++;
  }

  return jaro + prefix * 0.1 * (1 - jaro);
}

/**
 * Token-level fuzzy overlap score: handles reordered names ("Ivanov, Viktor" vs "Viktor Ivanov")
 * and minor spelling differences across individual tokens.
 * @param {string[]} tokensA
 * @param {string[]} tokensB
 * @returns {number}
 */
export function tokenFuzzySimilarity(tokensA, tokensB) {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];

  let total = 0;
  for (const tA of shorter) {
    let best = 0;
    for (const tB of longer) {
      const sim = tA === tB ? 1 : jaroWinkler(tA, tB);
      if (sim > best) best = sim;
    }
    total += best;
  }

  const recall = total / shorter.length;
  const lengthPenalty = shorter.length / longer.length;
  // Blend recall with length ratio so single-word queries don't score 1.0 on 5-word names
  return recall * (0.65 + 0.35 * lengthPenalty);
}

/**
 * Combined fuzzy score (0..1) blending Jaro-Winkler, trigram Jaccard,
 * sorted-token Jaro-Winkler, and token-level fuzzy overlap.
 * @param {string} queryNorm
 * @param {string} candidateNorm
 * @returns {number}
 */
export function computeCompositeScore(queryNorm, candidateNorm) {
  if (!queryNorm || !candidateNorm) return 0;
  if (queryNorm === candidateNorm) return 1;

  const qTokens = tokenize(queryNorm, true);
  const cTokens = tokenize(candidateNorm, true);
  const qSorted = [...qTokens].sort().join(' ');
  const cSorted = [...cTokens].sort().join(' ');

  if (qSorted && qSorted === cSorted) return 0.99;

  const jwRaw = jaroWinkler(queryNorm, candidateNorm);
  const jwSorted = jaroWinkler(qSorted, cSorted);
  const triRaw = trigramSimilarity(queryNorm, candidateNorm);
  const triSorted = trigramSimilarity(qSorted, cSorted);
  const tokSim = tokenFuzzySimilarity(qTokens, cTokens);

  const jw = Math.max(jwRaw, jwSorted);
  const tri = Math.max(triRaw, triSorted);

  // Weighted blend: balances typo tolerance (JW), substring/n-gram precision (trigram),
  // and word-order invariance (token overlap).
  const score = 0.40 * jw + 0.30 * tri + 0.30 * tokSim;
  return Math.round(Math.min(1, Math.max(0, score)) * 10000) / 10000;
}
