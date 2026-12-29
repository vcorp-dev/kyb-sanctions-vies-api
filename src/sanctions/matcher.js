import {
  normalizeText,
  tokenize,
  extractTrigrams,
  computeCompositeScore,
} from './normalize.js';
import { normalizeCountryCode } from './countries.js';

const MAX_QUERY_NAME_LEN = 200;
const FIXTURE_MODE_WARNING =
  'Sanctions index is running on bundled 8-entity sample fixtures, not live official government lists. Run "npm run sync:sanctions" before production use.';

function extractYear(dobStr) {
  if (!dobStr) return null;
  const m = String(dobStr).match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : null;
}

function matchesDobFilter(entityDobs, queryDob) {
  if (!queryDob) return true;
  if (!entityDobs || entityDobs.length === 0) return false;
  const qClean = String(queryDob).trim();
  const qYear = extractYear(qClean);

  return entityDobs.some((d) => {
    const dStr = String(d).trim();
    if (dStr === qClean) return true;
    if (qYear && extractYear(dStr) === qYear) return true;
    return false;
  });
}

function matchesCountryFilter(entityCountries, queryCountry) {
  if (!queryCountry) return true;
  if (!entityCountries || entityCountries.length === 0) return false;
  const qNorm = normalizeCountryCode(queryCountry);
  if (!qNorm) return true;
  return entityCountries.some((c) => normalizeCountryCode(String(c || '')) === qNorm);
}

/**
 * Fast local fuzzy sanctions matcher backed by `SanctionsStore`.
 */
export class SanctionsMatcher {
  /**
   * @param {import('./store.js').SanctionsStore} store
   */
  constructor(store) {
    this.store = store;
  }

  /**
   * Returns true if the underlying sanctions store is running on bundled sample fixtures.
   */
  isFixtureMode() {
    return this.store.getStats().datasetMode === 'bundled-fixtures';
  }

  /**
   * Screen an individual or entity name against official public-domain sanctions lists.
   *
   * @param {object} query
   * @param {string} query.name
   * @param {string} [query.country] Country code or name filter (e.g. "RU" or "Russian Federation")
   * @param {string} [query.dob] Date of birth or year filter (e.g. "1967-01-13" or "1967")
   * @param {'individual' | 'entity' | 'any'} [query.entityType]
   * @param {string[]} [query.lists] Restrict to subset of lists (e.g. ['OFAC_SDN', 'UN_SC'])
   * @param {number} [query.minScore] Fuzzy score threshold (0.5..1.0, default 0.78)
   * @param {number} [query.limit] Max returned matches (default 10)
   */
  screen(query) {
    const startedAt = performance.now();
    const rawName = String(query?.name || '').trim().slice(0, MAX_QUERY_NAME_LEN);
    const rawMinScore = Number(query?.minScore ?? 0.78);
    const minScore = Math.min(1, Math.max(0.5, Number.isFinite(rawMinScore) ? rawMinScore : 0.78));
    const rawLimit = Number(query?.limit ?? 10);
    const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 10));
    const entityType = query?.entityType && query.entityType !== 'any'
      ? String(query.entityType).toLowerCase()
      : null;
    const allowedLists = Array.isArray(query?.lists) && query.lists.length > 0
      ? new Set(query.lists.map((l) => String(l).toUpperCase()))
      : null;

    const indexStats = this.store.getStats();
    const fixtureMode = indexStats.datasetMode === 'bundled-fixtures';
    const warning = fixtureMode ? FIXTURE_MODE_WARNING : null;

    const normQuery = normalizeText(rawName);
    if (!normQuery) {
      return {
        query: { name: rawName },
        hit: false,
        matchCount: 0,
        matches: [],
        fixtureMode,
        warning,
        latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
        checkedAt: new Date().toISOString(),
        indexStats,
      };
    }

    const strippedQuery = tokenize(normQuery, true).join(' ') || normQuery;
    const trigrams = [...extractTrigrams(strippedQuery)];
    const candidates = this.store.findCandidatesByTrigrams(trigrams, 250);

    const bestByEntity = new Map();

    for (const row of candidates) {
      if (allowedLists && !allowedLists.has(String(row.list).toUpperCase())) continue;
      if (entityType && row.entity_type !== entityType) continue;

      const countries = JSON.parse(row.countries_json || '[]');
      if (!matchesCountryFilter(countries, query?.country)) continue;

      const dobs = JSON.parse(row.dobs_json || '[]');
      if (!matchesDobFilter(dobs, query?.dob)) continue;

      const score = computeCompositeScore(normQuery, row.norm_name);
      if (score < minScore) continue;

      const existing = bestByEntity.get(row.entity_id);
      if (!existing || score > existing.score) {
        const programs = JSON.parse(row.programs_json || '[]');
        const aliases = JSON.parse(row.aliases_json || '[]');
        bestByEntity.set(row.entity_id, {
          score,
          matchedName: row.raw_name,
          isAlias: Boolean(row.is_alias),
          name: row.primary_name,
          aliases,
          entityType: row.entity_type,
          countries,
          dobs,
          provenance: {
            list: row.list,
            sourceId: row.source_id,
            program: programs[0] || null,
            programs,
            lastUpdated: row.last_updated,
          },
        });
      }
    }

    const matches = [...bestByEntity.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      query: {
        name: rawName,
        normalized: normQuery,
        country: query?.country ? normalizeCountryCode(query.country) : null,
        dob: query?.dob || null,
        entityType: entityType || 'any',
        minScore,
      },
      hit: matches.length > 0,
      matchCount: matches.length,
      matches,
      fixtureMode,
      warning,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
      checkedAt: new Date().toISOString(),
      indexStats,
    };
  }
}
