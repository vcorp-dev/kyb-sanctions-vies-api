import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteCache } from '../src/cache/sqliteCache.js';
import { ViesClient } from '../src/vies/client.js';

describe('Resilient EU VIES client', () => {
  it('rejects syntactically invalid VATs locally without calling VIES', async () => {
    let fetchCalls = 0;
    const client = new ViesClient({
      fetchFn: async () => {
        fetchCalls++;
        throw new Error('Should not be called');
      },
    });

    const res = await client.validate('DE12345');
    assert.equal(fetchCalls, 0);
    assert.equal(res.validFormat, false);
    assert.equal(res.valid, false);
    assert.equal(res.status, 'INVALID_FORMAT');
    assert.equal(res.source, 'local-precheck');
  });

  it('retries on MS_MAX_CONCURRENT_REQ and succeeds when VIES recovers', async () => {
    let calls = 0;
    const cache = new SqliteCache(':memory:');
    const client = new ViesClient({
      cache,
      maxRetries: 2,
      baseRetryDelayMs: 1,
      minSpacingMs: 0,
      sleepFn: async () => {},
      fetchFn: async () => {
        calls++;
        if (calls === 1) {
          return new Response(
            JSON.stringify({
              actionSucceed: false,
              errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            isValid: true,
            name: 'ACME GMBH',
            address: 'BERLIN',
            requestDate: '2026-12-29T00:00:00Z',
            requestIdentifier: 'REQ-123',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const res = await client.validate('DE811569869');
    assert.equal(calls, 2);
    assert.equal(res.valid, true);
    assert.equal(res.status, 'VALID');
    assert.equal(res.name, 'ACME GMBH');
    assert.equal(res.stale, false);
    assert.equal(res.cached, false);
    cache.close();
  });

  it('falls back to 24h stale-while-revalidate SQLite cache on MS_MAX_CONCURRENT_REQ', async () => {
    let nowMs = Date.parse('2026-12-29T00:00:00.000Z');
    const cache = new SqliteCache(':memory:');
    let failUpstream = false;

    const client = new ViesClient({
      cache,
      enableSoapFallback: false,
      maxRetries: 1,
      baseRetryDelayMs: 1,
      minSpacingMs: 0,
      freshTtlMs: 60 * 60 * 1000, // 1h fresh
      staleTtlMs: 24 * 60 * 60 * 1000, // 24h stale window
      nowFn: () => nowMs,
      sleepFn: async () => {},
      fetchFn: async () => {
        if (failUpstream) {
          return new Response(
            JSON.stringify({
              actionSucceed: false,
              errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            isValid: true,
            name: 'SIEMENS AG',
            address: 'MUNICH',
          }),
          { status: 200 },
        );
      },
    });

    // 1. Initial live call populates cache
    const first = await client.validate('DE811569869');
    assert.equal(first.valid, true);
    assert.equal(first.cached, false);
    assert.equal(first.stale, false);
    const originalCheckedAt = first.checkedAt;

    // 2. Advance 30 minutes (within fresh TTL) -> fresh cache hit
    nowMs += 30 * 60 * 1000;
    failUpstream = true;
    const second = await client.validate('DE811569869');
    assert.equal(second.valid, true);
    assert.equal(second.cached, true);
    assert.equal(second.stale, false);

    // 3. Advance 4 hours (past 1h fresh TTL, within 24h stale window) with VIES throwing MS_MAX_CONCURRENT_REQ
    nowMs += 4 * 60 * 60 * 1000;
    const third = await client.validate('DE811569869');
    assert.equal(third.valid, true);
    assert.equal(third.status, 'VALID');
    assert.equal(third.name, 'SIEMENS AG');
    assert.equal(third.cached, true);
    assert.equal(third.stale, true);
    assert.equal(third.checkedAt, originalCheckedAt);
    assert.equal(third.upstreamError, 'MS_MAX_CONCURRENT_REQ');

    cache.close();
  });

  it('degrades gracefully to UPSTREAM_UNAVAILABLE with validFormat=true when cache is cold', async () => {
    const client = new ViesClient({
      enableSoapFallback: false,
      maxRetries: 0,
      minSpacingMs: 0,
      fetchFn: async () => new Response(
        JSON.stringify({ errorWrappers: [{ error: 'MS_UNAVAILABLE' }] }),
        { status: 200 },
      ),
    });

    const res = await client.validate('DE811569869');
    assert.equal(res.validFormat, true);
    assert.equal(res.validChecksum, true);
    assert.equal(res.valid, null);
    assert.equal(res.status, 'UPSTREAM_UNAVAILABLE');
    assert.equal(res.upstreamError, 'MS_UNAVAILABLE');
  });
});
