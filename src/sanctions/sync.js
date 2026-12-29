#!/usr/bin/env node
/**
 * Standalone public-domain government sanctions ingester (`npm run sync:sanctions`).
 *
 * Fetches ONLY 100% legally clean official government sources:
 *  - US Treasury OFAC SDN XML (Public Domain, 17 U.S.C. § 105)
 *  - US Trade.gov Consolidated Screening List CSV (Public Domain)
 *  - UN Security Council Consolidated XML (Public UN official feed)
 *  - UK HM Treasury OFSI Consolidated CSV (Open Government Licence v3.0)
 *
 * NEVER ingests OpenSanctions (CC-BY-NC-4.0) or non-commercial third-party aggregators.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SanctionsStore } from './store.js';
import {
  parseOfacSdnXml,
  parseUsCslCsv,
  parseUnConsolidatedXml,
  parseUkOfsiCsv,
} from './parsers.js';

export const OFFICIAL_FEEDS = Object.freeze({
  OFAC_SDN: {
    url: 'https://www.treasury.gov/ofac/downloads/sdn.xml',
    license: 'Public Domain (US Federal Government)',
    parser: parseOfacSdnXml,
  },
  US_CSL: {
    url: 'https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv',
    license: 'Public Domain (US Dept. of Commerce / ITA)',
    parser: parseUsCslCsv,
  },
  UN_SC: {
    url: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml',
    license: 'Public Official UN Security Council Feed',
    parser: parseUnConsolidatedXml,
  },
  UK_OFSI: {
    url: 'https://ofsistorage.blob.core.windows.net/publishlive/2022format/ConList.csv',
    license: 'UK Open Government Licence v3.0 (Commercial Permitted)',
    parser: parseUkOfsiCsv,
  },
});

export async function syncOfficialSanctions({
  dbPath,
  feeds = OFFICIAL_FEEDS,
  fetchFn = globalThis.fetch.bind(globalThis),
  timeoutMs = 60_000,
  logger = console,
} = {}) {
  const store = new SanctionsStore(dbPath);
  const summary = { syncedAt: new Date().toISOString(), results: {} };

  try {
    for (const [listName, feed] of Object.entries(feeds)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        logger.log(`[sync:sanctions] Downloading ${listName} from ${feed.url} ...`);
        const res = await fetchFn(feed.url, {
          headers: { 'User-Agent': 'kyb-sanctions-vies-api/1.0' },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const text = await res.text();
        const records = feed.parser(text, summary.syncedAt);
        const inserted = store.ingestRecords(records, {
          listName,
          datasetMode: 'official-live',
        });
        summary.results[listName] = { ok: true, records: inserted, license: feed.license };
        logger.log(`[sync:sanctions] ${listName}: ingested ${inserted} entities.`);
      } catch (err) {
        summary.results[listName] = { ok: false, error: err.message };
        logger.error(`[sync:sanctions] ${listName} failed: ${err.message}`);
      } finally {
        clearTimeout(timer);
      }
    }
    return summary;
  } finally {
    store.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dataDir = process.env.KYB_DATA_DIR || path.resolve(process.cwd(), 'data/live');
  const dbPath = path.join(dataDir, 'sanctions.sqlite');
  syncOfficialSanctions({ dbPath })
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      const anyOk = Object.values(summary.results).some((r) => r.ok);
      if (!anyOk) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
