import path from 'node:path';
import { SqliteCache } from './cache/sqliteCache.js';
import { ViesClient } from './vies/client.js';
import { validateVatFormat, parseVatInput, SUPPORTED_EU_COUNTRIES } from './vies/formats.js';
import { GleifClient } from './lei/client.js';
import { validateLeiChecksum, normalizeLei, computeLeiCheckDigits } from './lei/checksum.js';
import { SanctionsStore } from './sanctions/store.js';
import { SanctionsMatcher } from './sanctions/matcher.js';
import { normalizeCountryCode } from './sanctions/countries.js';

/**
 * True when running in a production environment (Apify Cloud or NODE_ENV=production).
 */
export function isProductionMode(env = process.env) {
  return env.APIFY_IS_AT_HOME === '1' || env.NODE_ENV === 'production';
}

/**
 * True when sanctions screening must be blocked because the index is running on bundled
 * 8-entity fixtures in production without explicit `ALLOW_FIXTURE_SANCTIONS=true`.
 */
export function isFixtureSanctionsBlocked(services, opts = {}) {
  const prod = opts.isProduction !== undefined ? Boolean(opts.isProduction) : isProductionMode();
  const allowFixtures =
    opts.allowFixtureSanctions !== undefined
      ? Boolean(opts.allowFixtureSanctions)
      : process.env.ALLOW_FIXTURE_SANCTIONS === 'true';
  return prod && !allowFixtures && services.sanctions.isFixtureMode();
}

/**
 * Create a unified KYB services bundle (VIES + GLEIF + Sanctions + SQLite caches).
 * @param {{ dataDir?: string, inMemory?: boolean, fetchFn?: typeof fetch }} [options]
 */
export function createKybServices(options = {}) {
  const inMemory = Boolean(options.inMemory);
  const dataDir = options.dataDir || process.env.KYB_DATA_DIR || path.resolve(process.cwd(), 'data/live');

  const cache = new SqliteCache(inMemory ? ':memory:' : path.join(dataDir, 'cache.sqlite'));
  const sanctionsStore = new SanctionsStore(
    inMemory ? ':memory:' : path.join(dataDir, 'sanctions.sqlite'),
  );
  sanctionsStore.seedFromFixturesIfEmpty();

  const vies = new ViesClient({ cache, fetchFn: options.fetchFn });
  const gleif = new GleifClient({ cache, fetchFn: options.fetchFn });
  const sanctions = new SanctionsMatcher(sanctionsStore);

  return {
    cache,
    sanctionsStore,
    vies,
    gleif,
    sanctions,
    close() {
      cache.close();
      sanctionsStore.close();
    },
  };
}

export {
  SqliteCache,
  ViesClient,
  validateVatFormat,
  parseVatInput,
  SUPPORTED_EU_COUNTRIES,
  GleifClient,
  validateLeiChecksum,
  normalizeLei,
  computeLeiCheckDigits,
  SanctionsStore,
  SanctionsMatcher,
  normalizeCountryCode,
};
