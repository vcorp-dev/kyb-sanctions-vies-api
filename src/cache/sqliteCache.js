import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight SQLite key-value cache with TTL and stale-while-revalidate support.
 * Uses Node.js 22 built-in `node:sqlite` (zero native build dependencies).
 */
export class SqliteCache {
  /**
   * @param {string} dbPath Path to SQLite file or ':memory:'
   */
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv_cache (
        namespace TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        stale_until INTEGER NOT NULL,
        PRIMARY KEY (namespace, cache_key)
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_stale_until
        ON kv_cache (stale_until);
    `);

    this._stmtGet = this.db.prepare(`
      SELECT value_json, created_at, expires_at, stale_until
      FROM kv_cache
      WHERE namespace = ? AND cache_key = ?
    `);
    this._stmtSet = this.db.prepare(`
      INSERT INTO kv_cache (namespace, cache_key, value_json, created_at, expires_at, stale_until)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(namespace, cache_key) DO UPDATE SET
        value_json = excluded.value_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        stale_until = excluded.stale_until
    `);
    this._stmtDelete = this.db.prepare(`
      DELETE FROM kv_cache WHERE namespace = ? AND cache_key = ?
    `);
    this._stmtPrune = this.db.prepare(`
      DELETE FROM kv_cache WHERE stale_until < ?
    `);
  }

  /**
   * Retrieve an entry from cache.
   * Returns `{ value, createdAt, expiresAt, staleUntil, fresh, stale }` or `null` if missing/expired beyond stale window.
   */
  get(namespace, key, nowMs = Date.now()) {
    const row = this._stmtGet.get(namespace, key);
    if (!row) return null;
    if (nowMs > row.stale_until) {
      this._stmtDelete.run(namespace, key);
      return null;
    }
    const fresh = nowMs <= row.expires_at;
    return {
      value: JSON.parse(row.value_json),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      staleUntil: row.stale_until,
      fresh,
      stale: !fresh,
    };
  }

  /**
   * Store an entry with fresh TTL and optional stale-while-revalidate window.
   */
  set(namespace, key, value, { ttlMs, staleTtlMs = ttlMs, nowMs = Date.now() }) {
    const expiresAt = nowMs + ttlMs;
    const staleUntil = nowMs + Math.max(ttlMs, staleTtlMs);
    this._stmtSet.run(
      namespace,
      key,
      JSON.stringify(value),
      nowMs,
      expiresAt,
      staleUntil,
    );
  }

  delete(namespace, key) {
    this._stmtDelete.run(namespace, key);
  }

  prune(nowMs = Date.now()) {
    this._stmtPrune.run(nowMs);
  }

  close() {
    this.db.close();
  }
}
