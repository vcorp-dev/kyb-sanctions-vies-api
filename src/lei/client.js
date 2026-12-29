import { validateLeiChecksum } from './checksum.js';

const DEFAULT_GLEIF_BASE_URL = 'https://api.gleif.org/api/v1/lei-records';
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Normalize a raw GLEIF JSON:API record into a concise, deterministic KYB shape.
 */
export function normalizeGleifRecord(payload) {
  const data = payload?.data;
  if (!data?.attributes) return null;

  const attr = data.attributes;
  const entity = attr.entity || {};
  const registration = attr.registration || {};
  const legalAddr = entity.legalAddress || {};
  const hqAddr = entity.headquartersAddress || {};

  return {
    lei: attr.lei || data.id,
    legalName: entity.legalName?.name ?? null,
    otherNames: (entity.otherNames || []).map((n) => n.name).filter(Boolean),
    status: entity.status ?? null,
    jurisdiction: entity.jurisdiction ?? null,
    category: entity.category ?? null,
    legalFormCode: entity.legalForm?.id ?? null,
    legalAddress: {
      lines: legalAddr.addressLines || [],
      city: legalAddr.city ?? null,
      region: legalAddr.region ?? null,
      country: legalAddr.country ?? null,
      postalCode: legalAddr.postalCode ?? null,
    },
    headquartersAddress: {
      lines: hqAddr.addressLines || [],
      city: hqAddr.city ?? null,
      region: hqAddr.region ?? null,
      country: hqAddr.country ?? null,
      postalCode: hqAddr.postalCode ?? null,
    },
    registration: {
      status: registration.status ?? null,
      initialRegistrationDate: registration.initialRegistrationDate ?? null,
      lastUpdateDate: registration.lastUpdateDate ?? null,
      nextRenewalDate: registration.nextRenewalDate ?? null,
      managingLou: registration.managingLou ?? null,
      corroborationLevel: registration.corroborationLevel ?? null,
    },
    bic: attr.bic || [],
  };
}

/**
 * Official free GLEIF LEI Registry client with ISO 17442 checksum pre-validation
 * and local SQLite stale-while-revalidate caching.
 */
export class GleifClient {
  /**
   * @param {object} [options]
   * @param {import('../cache/sqliteCache.js').SqliteCache} [options.cache]
   * @param {typeof fetch} [options.fetchFn]
   * @param {string} [options.baseUrl]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.cacheTtlMs]
   * @param {number} [options.staleTtlMs]
   * @param {() => number} [options.nowFn]
   */
  constructor(options = {}) {
    this.cache = options.cache || null;
    this.fetchFn = options.fetchFn || globalThis.fetch.bind(globalThis);
    this.baseUrl = (options.baseUrl || DEFAULT_GLEIF_BASE_URL).replace(/\/$/, '');
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    this.nowFn = options.nowFn || (() => Date.now());
  }

  /**
   * Validate an LEI checksum and resolve the entity record from GLEIF.
   * @param {string} rawLei
   * @param {{ skipCache?: boolean }} [opts]
   */
  async lookup(rawLei, opts = {}) {
    const check = validateLeiChecksum(rawLei);
    const nowIso = new Date(this.nowFn()).toISOString();

    if (!check.valid) {
      return {
        lei: check.normalized || String(rawLei || ''),
        validFormat: false,
        found: false,
        status: 'INVALID_FORMAT',
        reason: check.reason,
        entity: null,
        cached: false,
        stale: false,
        checkedAt: nowIso,
        source: 'local-iso17442',
      };
    }

    const lei = check.normalized;
    const cachedEntry = !opts.skipCache && this.cache
      ? this.cache.get('gleif', lei, this.nowFn())
      : null;

    if (cachedEntry && cachedEntry.fresh) {
      return {
        ...cachedEntry.value,
        cached: true,
        stale: false,
      };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let res;
      try {
        res = await this.fetchFn(`${this.baseUrl}/${encodeURIComponent(lei)}`, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.api+json, application/json',
            'User-Agent': 'kyb-sanctions-vies-api/1.0 (+https://api.gleif.org)',
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 404) {
        const result = {
          lei,
          validFormat: true,
          found: false,
          status: 'NOT_FOUND',
          reason: 'LEI passed ISO 17442 checksum but was not found in GLEIF registry',
          entity: null,
          cached: false,
          stale: false,
          checkedAt: nowIso,
          source: 'gleif-api',
        };
        if (this.cache) {
          this.cache.set('gleif', lei, result, {
            ttlMs: Math.min(this.cacheTtlMs, 60 * 60 * 1000),
            staleTtlMs: this.cacheTtlMs,
            nowMs: this.nowFn(),
          });
        }
        return result;
      }

      if (!res.ok) {
        throw new Error(`GLEIF HTTP ${res.status}`);
      }

      const payload = await res.json();
      const entity = normalizeGleifRecord(payload);
      const result = {
        lei,
        validFormat: true,
        found: Boolean(entity),
        status: entity?.registration?.status || (entity ? 'FOUND' : 'NOT_FOUND'),
        reason: null,
        entity,
        cached: false,
        stale: false,
        checkedAt: nowIso,
        source: 'gleif-api',
      };

      if (this.cache) {
        this.cache.set('gleif', lei, result, {
          ttlMs: this.cacheTtlMs,
          staleTtlMs: this.staleTtlMs,
          nowMs: this.nowFn(),
        });
      }
      return result;
    } catch (err) {
      if (cachedEntry) {
        return {
          ...cachedEntry.value,
          cached: true,
          stale: true,
          upstreamError: err.message,
        };
      }
      return {
        lei,
        validFormat: true,
        found: false,
        status: 'UPSTREAM_UNAVAILABLE',
        reason: err.message,
        entity: null,
        cached: false,
        stale: false,
        checkedAt: nowIso,
        source: 'gleif-api',
      };
    }
  }
}
