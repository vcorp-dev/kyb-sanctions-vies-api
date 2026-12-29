import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createKybServices } from '../src/index.js';
import { createHttpServer } from '../src/http/server.js';

describe('HTTP REST API server (auth guard, rate limit, endpoints)', () => {
  let services;
  let server;
  let baseUrl;
  const API_KEY = 'test-secret-key-123';

  before(async () => {
    const mockFetch = async (url) => {
      if (String(url).includes('vies/rest-api')) {
        return new Response(
          JSON.stringify({ isValid: true, name: 'TEST GMBH', address: 'BERLIN' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (String(url).includes('api.gleif.org')) {
        return new Response(
          JSON.stringify({
            data: {
              id: '5493006MHB84DD0ZWV18',
              attributes: {
                lei: '5493006MHB84DD0ZWV18',
                entity: { legalName: { name: 'Google LLC' }, status: 'ACTIVE', jurisdiction: 'US-DE' },
                registration: { status: 'ISSUED' },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    services = createKybServices({ inMemory: true, fetchFn: mockFetch });
    server = createHttpServer({
      services,
      apiKey: API_KEY,
      rateLimitMax: 5,
      rateLimitWindowMs: 60_000,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    services.close();
  });

  it('serves GET /health without authentication', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.ok(body.sanctionsIndex.totalEntities > 0);
  });

  it('rejects unauthenticated requests with 401 when SERVER_API_KEY is set', async () => {
    const res = await fetch(`${baseUrl}/v1/sanctions/screen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mahan Air' }),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error, 'UNAUTHORIZED');
  });

  it('handles POST /v1/vat/validate, POST /v1/sanctions/screen, and GET /v1/lei/:lei with valid API key', async () => {
    const headers = {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    };

    const vatRes = await fetch(`${baseUrl}/v1/vat/validate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ vat: 'DE811569869' }),
    });
    assert.equal(vatRes.status, 200);
    const vatJson = await vatRes.json();
    assert.equal(vatJson.valid, true);
    assert.equal(vatJson.name, 'TEST GMBH');

    const sancRes = await fetch(`${baseUrl}/v1/sanctions/screen`, {
      method: 'POST',
      headers: { 'X-API-Key': API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mahan Air', country: 'IR' }),
    });
    assert.equal(sancRes.status, 200);
    const sancJson = await sancRes.json();
    assert.equal(sancJson.hit, true);
    assert.equal(sancJson.matches[0].provenance.list, 'OFAC_SDN');

    const leiRes = await fetch(`${baseUrl}/v1/lei/5493006MHB84DD0ZWV18`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    assert.equal(leiRes.status, 200);
    const leiJson = await leiRes.json();
    assert.equal(leiJson.found, true);
    assert.equal(leiJson.entity.legalName, 'Google LLC');
  });

  it('enforces rate limiting and returns 429 when exceeded', async () => {
    // 3 requests already used in previous test; limit is 5 -> next 2 pass, 3rd gets 429
    const headers = { Authorization: `Bearer ${API_KEY}` };
    const r4 = await fetch(`${baseUrl}/v1/lei/5493006MHB84DD0ZWV18`, { headers });
    const r5 = await fetch(`${baseUrl}/v1/lei/5493006MHB84DD0ZWV18`, { headers });
    const r6 = await fetch(`${baseUrl}/v1/lei/5493006MHB84DD0ZWV18`, { headers });

    assert.equal(r4.status, 200);
    assert.equal(r5.status, 200);
    assert.equal(r6.status, 429);
    const body = await r6.json();
    assert.equal(body.error, 'RATE_LIMIT_EXCEEDED');
  });
});
