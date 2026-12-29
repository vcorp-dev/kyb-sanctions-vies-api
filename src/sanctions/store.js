import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeText, tokenize, extractTrigrams } from './normalize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURES_PATH = path.resolve(
  __dirname,
  '../../data/fixtures/sanctions-sample.json',
);

const MAX_INDEXED_NAME_LEN = 200;
const MAX_QUERY_TRIGRAMS = 250; // Safely below SQLite SQLITE_MAX_VARIABLE_NUMBER (999)

/**
 * SQLite-backed sanctions index with character-trigram inverted index
 * for sub-10ms local fuzzy candidate retrieval within 256MB RAM.
 */
export class SanctionsStore {
  /**
   * @param {string} [dbPath] Path to SQLite file or ':memory:'
   */
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS sanctions_entities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        list TEXT NOT NULL,
        source_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        name TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        programs_json TEXT NOT NULL,
        countries_json TEXT NOT NULL,
        dobs_json TEXT NOT NULL,
        last_updated TEXT NOT NULL,
        UNIQUE(list, source_id)
      );

      CREATE TABLE IF NOT EXISTS sanctions_names (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_id INTEGER NOT NULL,
        raw_name TEXT NOT NULL,
        norm_name TEXT NOT NULL,
        is_alias INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (entity_id) REFERENCES sanctions_entities(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sanctions_trigrams (
        trigram TEXT NOT NULL,
        name_id INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sanctions_trigrams_tg
        ON sanctions_trigrams(trigram);
      CREATE INDEX IF NOT EXISTS idx_sanctions_names_entity
        ON sanctions_names(entity_id);
      CREATE INDEX IF NOT EXISTS idx_sanctions_entities_list
        ON sanctions_entities(list);

      CREATE TABLE IF NOT EXISTS sanctions_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  /**
   * Replace all records for a specific list (or replace entire store if `listName` omitted).
   * @param {Array<object>} records
   * @param {{ listName?: string, datasetMode?: string }} [opts]
   */
  ingestRecords(records, opts = {}) {
    const insertEntity = this.db.prepare(`
      INSERT INTO sanctions_entities
        (list, source_id, entity_type, name, aliases_json, programs_json, countries_json, dobs_json, last_updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertName = this.db.prepare(`
      INSERT INTO sanctions_names (entity_id, raw_name, norm_name, is_alias)
      VALUES (?, ?, ?, ?)
    `);
    const insertTrigram = this.db.prepare(`
      INSERT INTO sanctions_trigrams (trigram, name_id)
      VALUES (?, ?)
    `);
    const setMeta = this.db.prepare(`
      INSERT INTO sanctions_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    this.db.exec('BEGIN TRANSACTION');
    try {
      if (opts.listName) {
        this.db.prepare(`
          DELETE FROM sanctions_trigrams
          WHERE name_id IN (
            SELECT n.id FROM sanctions_names n
            JOIN sanctions_entities e ON e.id = n.entity_id
            WHERE e.list = ?
          )
        `).run(opts.listName);
        this.db.prepare(`
          DELETE FROM sanctions_names
          WHERE entity_id IN (SELECT id FROM sanctions_entities WHERE list = ?)
        `).run(opts.listName);
        this.db.prepare(`DELETE FROM sanctions_entities WHERE list = ?`).run(opts.listName);
      } else {
        this.db.exec(`
          DELETE FROM sanctions_trigrams;
          DELETE FROM sanctions_names;
          DELETE FROM sanctions_entities;
        `);
      }

      const seenKeys = new Set();
      let insertedCount = 0;

      for (const rec of records) {
        if (!rec.list || !rec.sourceId || !rec.name) continue;
        const dedupKey = `${rec.list}::${rec.sourceId}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        const aliases = Array.isArray(rec.aliases) ? rec.aliases : [];
        const programs = Array.isArray(rec.programs) ? rec.programs : [];
        const countries = Array.isArray(rec.countries) ? rec.countries : [];
        const dobs = Array.isArray(rec.dobs) ? rec.dobs : [];

        const info = insertEntity.run(
          rec.list,
          String(rec.sourceId),
          rec.entityType || 'entity',
          rec.name,
          JSON.stringify(aliases),
          JSON.stringify(programs),
          JSON.stringify(countries),
          JSON.stringify(dobs),
          String(rec.lastUpdated || new Date().toISOString()),
        );
        const entityId = Number(info.lastInsertRowid);
        insertedCount++;

        const allNames = [
          { raw: rec.name, isAlias: 0 },
          ...aliases.map((a) => ({ raw: a, isAlias: 1 })),
        ];

        for (const item of allNames) {
          const norm = normalizeText(String(item.raw || '').slice(0, MAX_INDEXED_NAME_LEN));
          if (!norm) continue;
          const nameInfo = insertName.run(entityId, item.raw, norm, item.isAlias);
          const nameId = Number(nameInfo.lastInsertRowid);
          // Strip common legal suffixes before indexing trigrams so corporate stopwords don't pollute postings
          const strippedForIndex = tokenize(norm, true).join(' ');
          const trigrams = extractTrigrams(strippedForIndex || norm);
          for (const tg of trigrams) {
            insertTrigram.run(tg, nameId);
          }
        }
      }

      setMeta.run('lastSyncedAt', new Date().toISOString());
      if (opts.datasetMode) {
        setMeta.run('datasetMode', opts.datasetMode);
      }
      this.db.exec('COMMIT');
      return insertedCount;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Load bundled public-domain sample fixtures if the store is currently empty.
   * @param {string} [fixturesPath]
   */
  seedFromFixturesIfEmpty(fixturesPath = DEFAULT_FIXTURES_PATH) {
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM sanctions_entities').get();
    if (countRow && countRow.cnt > 0) return false;
    const raw = fs.readFileSync(fixturesPath, 'utf8');
    const records = JSON.parse(raw);
    this.ingestRecords(records, { datasetMode: 'bundled-fixtures' });
    return true;
  }

  /**
   * Retrieve top candidate names sharing trigrams with the query.
   * Caps trigram count to prevent SQLite SQLITE_MAX_VARIABLE_NUMBER errors.
   * @param {string[]} trigrams
   * @param {number} [candidateLimit]
   */
  findCandidatesByTrigrams(trigrams, candidateLimit = 200) {
    if (!trigrams || trigrams.length === 0) return [];
    const safeTrigrams = trigrams.slice(0, MAX_QUERY_TRIGRAMS);
    const placeholders = safeTrigrams.map(() => '?').join(',');
    const sql = `
      SELECT
        n.id AS name_id,
        n.entity_id,
        n.raw_name,
        n.norm_name,
        n.is_alias,
        COUNT(*) AS tg_hits,
        e.list,
        e.source_id,
        e.entity_type,
        e.name AS primary_name,
        e.aliases_json,
        e.programs_json,
        e.countries_json,
        e.dobs_json,
        e.last_updated
      FROM sanctions_trigrams t
      JOIN sanctions_names n ON n.id = t.name_id
      JOIN sanctions_entities e ON e.id = n.entity_id
      WHERE t.trigram IN (${placeholders})
      GROUP BY n.id
      ORDER BY tg_hits DESC
      LIMIT ?
    `;
    const stmt = this.db.prepare(sql);
    return stmt.all(...safeTrigrams, candidateLimit);
  }

  /**
   * Return store statistics and provenance metadata.
   */
  getStats() {
    const counts = this.db.prepare(`
      SELECT list, COUNT(*) AS count, MAX(last_updated) AS lastUpdated
      FROM sanctions_entities
      GROUP BY list
    `).all();

    const metaRows = this.db.prepare('SELECT key, value FROM sanctions_meta').all();
    const meta = {};
    for (const row of metaRows) meta[row.key] = row.value;

    const totalEntities = counts.reduce((acc, r) => acc + Number(r.count), 0);
    return {
      totalEntities,
      lists: counts,
      datasetMode: meta.datasetMode || 'custom',
      lastSyncedAt: meta.lastSyncedAt || null,
    };
  }

  close() {
    this.db.close();
  }
}
