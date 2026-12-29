import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createKybServices } from '../src/index.js';
import { createHttpServer } from '../src/http/server.js';
import { createChargeController } from '../src/actor/main.js';
import { normalizeCountryCode } from '../src/sanctions/countries.js';
import { parseOfacSdnXml, parseUsCslCsv, parseUkOfsiCsv } from '../src/sanctions/parsers.js';
import { SanctionsStore } from '../src/sanctions/store.js';
import { SanctionsMatcher } from '../src/sanctions/matcher.js';
import { ViesClient } from '../src/vies/client.js';

describe('P0/P1 Regression Suite', () => {
  it('exposes fixtureMode + warning and blocks production fixture-mode sanctions with HTTP 503 and zero billing', async () => {
    const services = createKybServices({ inMemory: true });
    const devRes = services.sanctions.screen({ name: 'Mahan Air' });
    assert.equal(devRes.fixtureMode, true);
    assert.ok(typeof devRes.warning === 'string' && devRes.warning.length > 0);

    let billCount = 0;
    const server = createHttpServer({
      services,
      isProduction: true,
      allowFixtureSanctions: false,
      onBillableEvent: () => {
        billCount++;
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/sanctions/screen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Mahan Air' }),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error, 'SERVICE_UNAVAILABLE');
      assert.equal(body.fixtureMode, true);
      assert.equal(billCount, 0, 'Must NOT bill when production fixture-mode blocks screening');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      services.close();
    }
  });

  it('normalizes official country names to ISO-2 and never scrapes US states/street abbreviations from US CSL addresses', () => {
    assert.equal(normalizeCountryCode('Russian Federation'), 'RU');
    assert.equal(normalizeCountryCode('Russia'), 'RU');
    assert.equal(normalizeCountryCode('Iran, Islamic Republic of'), 'IR');
    assert.equal(normalizeCountryCode('Korea, North'), 'KP');
    assert.equal(normalizeCountryCode('Syrian Arab Republic'), 'SY');
    assert.equal(normalizeCountryCode('United Kingdom'), 'GB');

    const ofacXml = `<?xml version="1.0"?>
      <sdnList>
        <publshInformation><Publish_Date>12/29/2026</Publish_Date></publshInformation>
        <sdnEntry>
          <uid>9001</uid>
          <lastName>VOLGA BANK</lastName>
          <sdnType>Entity</sdnType>
          <programList><program>RUSSIA-EO14024</program></programList>
          <addressList><address><country>Russian Federation</country></address></addressList>
        </sdnEntry>
      </sdnList>`;
    const ofacRecs = parseOfacSdnXml(ofacXml);
    assert.deepEqual(ofacRecs[0].countries, ['RU']);

    const ofsiCsv = `Name 6,Group Type,Alias Type,Regime,Country,Group ID,Last Updated
NEVA TRADING,Entity,Primary name,Russia,Russia,7777,29/12/2026`;
    const ofsiRecs = parseUkOfsiCsv(ofsiCsv);
    assert.deepEqual(ofsiRecs[0].countries, ['RU']);

    // US CSL with street/state abbreviations in addresses and empty country column
    const cslCsv = `id,source,type,programs,name,alt_names,country,addresses
CSL-77,EL,Entity,EL,"Sample Corp","","","123 MAIN ST, NEW YORK, NY, PO BOX 44, CA"`;
    const cslRecs = parseUsCslCsv(cslCsv);
    assert.deepEqual(cslRecs[0].countries, [], 'Must NOT scrape ST/NY/PO/CA from addresses');

    // Matcher works with both ISO-2 and full country name on live-ingested records
    const store = new SanctionsStore(':memory:');
    store.ingestRecords([...ofacRecs, ...ofsiRecs], { datasetMode: 'official-live' });
    const matcher = new SanctionsMatcher(store);

    const byIso = matcher.screen({ name: 'Volga Bank', country: 'RU' });
    assert.equal(byIso.hit, true);
    assert.equal(byIso.fixtureMode, false);
    assert.equal(byIso.warning, null);

    const byName = matcher.screen({ name: 'Neva Trading', country: 'Russian Federation' });
    assert.equal(byName.hit, true);
    assert.equal(byName.matches[0].provenance.list, 'UK_OFSI');

    store.close();
  });

  it('serves Streamable HTTP POST /mcp and enforces latched 402 PPE charge limit across HTTP + MCP', async () => {
    const services = createKybServices({
      inMemory: true,
      fetchFn: async (url) => {
        if (String(url).includes('vies/rest-api')) {
          return new Response(
            JSON.stringify({ isValid: true, name: 'STANDBY GMBH', address: 'BERLIN' }),
            { status: 200 },
          );
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    const chargedEvents = [];
    let chargeCallCount = 0;
    const chargeCtrl = createChargeController(async ({ eventName, count }) => {
      chargeCallCount++;
      chargedEvents.push(eventName);
      // Allow 1st charge, then hit limit on 2nd charge
      if (chargeCallCount >= 2) {
        return { eventChargeLimitReached: true, chargedCount: 0 };
      }
      return { eventChargeLimitReached: false, chargedCount: count };
    });

    const server = createHttpServer({
      services,
      isProduction: false,
      checkChargeLimit: () => chargeCtrl.isChargeLimitReached(),
      onBillableEvent: (eventName, count) => chargeCtrl.charge(eventName, count),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Streamable HTTP POST /mcp tools/call -> succeeds and bills 1st event
      const mcpRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'validate_eu_vat',
            arguments: { vat: 'DE811569869' },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = await mcpRes.json();
      assert.equal(mcpJson.result.isError, undefined);
      const toolOutput = JSON.parse(mcpJson.result.content[0].text);
      assert.equal(toolOutput.valid, true);
      assert.equal(toolOutput.name, 'STANDBY GMBH');
      assert.deepEqual(chargedEvents, ['vat-validation']);

      // 2. 2nd billable request hits eventChargeLimitReached -> latches and returns HTTP 402
      const hitLimitRes = await fetch(`${baseUrl}/v1/sanctions/screen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Mahan Air' }),
      });
      assert.equal(hitLimitRes.status, 402);
      const hitLimitJson = await hitLimitRes.json();
      assert.equal(hitLimitJson.error, 'CHARGE_LIMIT_REACHED');
      assert.equal(chargeCtrl.isChargeLimitReached(), true);

      // 3. Subsequent request (including /mcp) is rejected immediately with 402 without calling Actor.charge again
      const callsBefore = chargeCallCount;
      const latchedRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal(latchedRes.status, 402);
      assert.equal(chargeCallCount, callsBefore);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      services.close();
    }
  });

  it('never bills UPSTREAM_UNAVAILABLE (uncached) for VIES or GLEIF, and guards malformed URI params', async () => {
    const services = createKybServices({
      inMemory: true,
      fetchFn: async () => new Response('Service Unavailable', { status: 503 }),
    });
    // Speed up VIES retries for test
    services.vies.maxRetries = 0;
    services.vies.enableSoapFallback = false;
    services.vies.minSpacingMs = 0;

    const billed = [];
    const server = createHttpServer({
      services,
      onBillableEvent: (eventName) => {
        billed.push(eventName);
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const vatRes = await fetch(`${baseUrl}/v1/vat/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vat: 'DE811569869' }),
      });
      assert.equal(vatRes.status, 200);
      const vatJson = await vatRes.json();
      assert.equal(vatJson.status, 'UPSTREAM_UNAVAILABLE');
      assert.equal(vatJson.cached, false);

      const leiRes = await fetch(`${baseUrl}/v1/lei/5493006MHB84DD0ZWV18`);
      assert.equal(leiRes.status, 200);
      const leiJson = await leiRes.json();
      assert.equal(leiJson.status, 'UPSTREAM_UNAVAILABLE');
      assert.equal(leiJson.cached, false);

      assert.deepEqual(billed, [], 'Uncached UPSTREAM_UNAVAILABLE must NEVER be billed');

      // Malformed URI encoding returns 400 instead of 500
      const badUri = await fetch(`${baseUrl}/v1/lei/%E0%A4%A`);
      assert.equal(badUri.status, 400);
      const badUriJson = await badUri.json();
      assert.equal(badUriJson.error, 'BAD_REQUEST');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      services.close();
    }
  });

  it('reserves ViesClient pacing slots synchronously without races and parses SOAP fallback via fast-xml-parser', async () => {
    const waits = [];
    let nowMs = 1000;
    const client = new ViesClient({
      minSpacingMs: 100,
      maxRetries: 0,
      enableSoapFallback: true,
      nowFn: () => nowMs,
      sleepFn: async (ms) => {
        waits.push(ms);
      },
      fetchFn: async (url) => {
        if (String(url).includes('rest-api')) {
          return new Response('Service Unavailable', { status: 503 });
        }
        // SOAP response with namespace prefixes and XML entities
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
            <soap:Body>
              <ns2:checkVatResponse xmlns:ns2="urn:ec.europa.eu:taxud:vies:services:checkVat:types">
                <ns2:countryCode>DE</ns2:countryCode>
                <ns2:vatNumber>811569869</ns2:vatNumber>
                <ns2:requestDate>2026-12-29</ns2:requestDate>
                <ns2:valid>true</ns2:valid>
                <ns2:name>R&amp;D GMBH</ns2:name>
                <ns2:address>BERLIN</ns2:address>
              </ns2:checkVatResponse>
            </soap:Body>
          </soap:Envelope>`,
          { status: 200, headers: { 'Content-Type': 'text/xml' } },
        );
      },
    });

    // Fire 3 concurrent _pace calls for DE -> must reserve 0ms, 100ms, 200ms with zero race
    await Promise.all([client._pace('DE'), client._pace('DE'), client._pace('DE')]);
    assert.deepEqual(waits, [100, 200]);

    // Verify SOAP fallback parses XML entities cleanly
    const res = await client.validate('DE811569869');
    assert.equal(res.valid, true);
    assert.equal(res.source, 'vies-soap');
    assert.equal(res.name, 'R&D GMBH');
  });

  it('caps pathological long query names and handles non-numeric minScore/limit safely', () => {
    const store = new SanctionsStore(':memory:');
    store.seedFromFixturesIfEmpty();
    const matcher = new SanctionsMatcher(store);
    const hugeName = 'A'.repeat(1000) + ' ' + 'B'.repeat(1000);
    const res = matcher.screen({ name: hugeName });
    assert.equal(res.hit, false);
    assert.ok(res.query.name.length <= 200);

    // Non-numeric minScore/limit fall back cleanly instead of producing NaN
    const nanSafe = matcher.screen({ name: 'Mahan Air', minScore: 'abc', limit: 'xyz' });
    assert.equal(nanSafe.hit, true);
    assert.equal(nanSafe.query.minScore, 0.78);
    store.close();
  });

  it('delivers the final paid item when chargedCount=1 & eventChargeLimitReached=true, then blocks the next request with 402', async () => {
    const services = createKybServices({ inMemory: true });
    let chargeCalls = 0;
    const chargeCtrl = createChargeController(async () => {
      chargeCalls++;
      // Final budget event: user paid for 1 unit, and budget is now exhausted
      return { chargedCount: 1, eventChargeLimitReached: true };
    });

    const server = createHttpServer({
      services,
      isProduction: false,
      checkChargeLimit: () => chargeCtrl.isChargeLimitReached(),
      onBillableEvent: (eventName, count) => chargeCtrl.charge(eventName, count),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1st request: chargedCount === 1 -> MUST deliver 200 (fair delivery!) while latching limit
      const first = await fetch(`${baseUrl}/v1/sanctions/screen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Mahan Air' }),
      });
      assert.equal(first.status, 200);
      const firstJson = await first.json();
      assert.equal(firstJson.hit, true);
      assert.equal(chargeCtrl.isChargeLimitReached(), true);
      assert.equal(chargeCalls, 1);

      // 2nd request: latched -> blocked immediately with 402 without charging again
      const second = await fetch(`${baseUrl}/v1/sanctions/screen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Lazarus Group' }),
      });
      assert.equal(second.status, 402);
      const secondJson = await second.json();
      assert.equal(secondJson.error, 'CHARGE_LIMIT_REACHED');
      assert.equal(chargeCalls, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      services.close();
    }
  });
});
