import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Actor } from 'apify';
import { createKybServices, isFixtureSanctionsBlocked } from '../index.js';
import { createHttpServer } from '../http/server.js';

/**
 * Create a latched Apify PPE billing controller for the current run.
 * Once `eventChargeLimitReached` is observed, all subsequent billable calls
 * immediately see `isChargeLimitReached() === true`.
 */
export function createChargeController(chargeFn = (opts) => Actor.charge(opts)) {
  let chargeLimitReached = false;

  return {
    isChargeLimitReached() {
      return chargeLimitReached;
    },
    async charge(eventName, count = 1) {
      if (chargeLimitReached) {
        return { chargeLimitReached: true, chargedCount: 0 };
      }
      try {
        const res = await chargeFn({ eventName, count });
        const limitHit = Boolean(
          res?.eventChargeLimitReached ||
            (typeof res?.chargedCount === 'number' && res.chargedCount < count),
        );
        if (limitHit) {
          chargeLimitReached = true;
          return { chargeLimitReached: true, chargedCount: res?.chargedCount ?? 0 };
        }
        return { chargeLimitReached: false, chargedCount: res?.chargedCount ?? count };
      } catch (err) {
        if (process.env.APIFY_IS_AT_HOME === '1') {
          throw err;
        }
        return { chargeLimitReached: false, chargedCount: 0 };
      }
    },
  };
}

async function runStandby(services, chargeCtrl) {
  const port = Number(
    process.env.ACTOR_STANDBY_PORT || process.env.APIFY_CONTAINER_PORT || process.env.PORT || 8080,
  );
  const server = createHttpServer({
    services,
    apiKey: process.env.SERVER_API_KEY || '',
    trustProxy: true,
    checkChargeLimit: () => chargeCtrl.isChargeLimitReached(),
    onBillableEvent: async (eventName, count) => chargeCtrl.charge(eventName, count),
  });

  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`[kyb-actor] Standby HTTP + MCP server listening on port ${port}`);

  const shutdown = async () => {
    server.close();
    services.close();
    await Actor.exit();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runBatch(services, chargeCtrl) {
  const startCharge = await chargeCtrl.charge('actor-start', 1);
  if (startCharge.chargeLimitReached) {
    console.warn('[kyb-actor] Charge limit reached on actor-start; exiting cleanly.');
    services.close();
    await Actor.exit();
    return;
  }

  const input = (await Actor.getInput()) || {};
  const vatNumbers = Array.isArray(input.vatNumbers) ? input.vatNumbers : [];
  const viesFormatOnly = Boolean(input.viesFormatOnly);
  const sanctionsQueries = Array.isArray(input.sanctionsQueries) ? input.sanctionsQueries : [];
  const sanctionsMinScore = Number(input.sanctionsMinScore ?? 0.78);
  const leiCodes = Array.isArray(input.leiCodes) ? input.leiCodes : [];

  // 1. EU VIES VAT Validation
  for (const rawVat of vatNumbers) {
    if (chargeCtrl.isChargeLimitReached()) break;
    const vatStr = typeof rawVat === 'string' ? rawVat : String(rawVat || '');
    if (!vatStr.trim()) continue;
    const res = await services.vies.validate(vatStr, { formatOnly: viesFormatOnly });
    const shouldBill =
      res.validFormat &&
      res.validChecksum &&
      !viesFormatOnly &&
      !(res.status === 'UPSTREAM_UNAVAILABLE' && !res.cached);

    let chargeAfterPushBreak = false;
    if (shouldBill) {
      const c = await chargeCtrl.charge('vat-validation', 1);
      if (c.chargeLimitReached && c.chargedCount < 1) break;
      if (c.chargeLimitReached) chargeAfterPushBreak = true;
    }

    await Actor.pushData({
      checkType: 'vat',
      input: vatStr,
      entityName: res.name || null,
      status: res.status,
      valid: res.valid,
      matchCount: null,
      stale: Boolean(res.stale),
      reason: res.reason || res.upstreamError || null,
      source: res.source,
      checkedAt: res.checkedAt,
      result: res,
    });
    if (chargeAfterPushBreak) break;
  }

  // 2. Public-Domain Sanctions Screening
  if (sanctionsQueries.length > 0 && isFixtureSanctionsBlocked(services)) {
    throw new Error(
      'Sanctions screening blocked in production while running on bundled 8-entity fixtures. Run "npm run sync:sanctions" during build or set ALLOW_FIXTURE_SANCTIONS=true.',
    );
  }

  for (const rawQuery of sanctionsQueries) {
    if (chargeCtrl.isChargeLimitReached()) break;
    const q = typeof rawQuery === 'string' ? { name: rawQuery } : rawQuery;
    if (!q?.name) continue;
    const res = services.sanctions.screen({
      name: q.name,
      country: q.country,
      dob: q.dob,
      entityType: q.entityType,
      lists: q.lists,
      minScore: q.minScore ?? sanctionsMinScore,
      limit: q.limit ?? 10,
    });
    const c = await chargeCtrl.charge('sanctions-screen', 1);
    if (c.chargeLimitReached && c.chargedCount < 1) break;

    const topMatch = res.matches[0] || null;
    await Actor.pushData({
      checkType: 'sanctions',
      input: q.name,
      entityName: topMatch ? topMatch.name : q.name,
      status: res.hit ? 'MATCH_FOUND' : 'CLEAR',
      valid: null,
      matchCount: res.matchCount,
      stale: false,
      reason: topMatch
        ? `${topMatch.provenance.list}:${topMatch.provenance.sourceId} (score ${topMatch.score})`
        : res.warning || null,
      source: res.fixtureMode ? 'bundled-fixtures' : 'official-sanctions-index',
      checkedAt: res.checkedAt,
      result: res,
    });
    if (c.chargeLimitReached) break;
  }

  // 3. GLEIF LEI Lookup
  for (const rawLei of leiCodes) {
    if (chargeCtrl.isChargeLimitReached()) break;
    const leiStr = typeof rawLei === 'string' ? rawLei : String(rawLei || '');
    if (!leiStr.trim()) continue;
    const res = await services.gleif.lookup(leiStr);
    const shouldBill =
      res.validFormat && !(res.status === 'UPSTREAM_UNAVAILABLE' && !res.cached);

    let chargeAfterPushBreak = false;
    if (shouldBill) {
      const c = await chargeCtrl.charge('lei-lookup', 1);
      if (c.chargeLimitReached && c.chargedCount < 1) break;
      if (c.chargeLimitReached) chargeAfterPushBreak = true;
    }

    await Actor.pushData({
      checkType: 'lei',
      input: leiStr,
      entityName: res.entity?.legalName || null,
      status: res.status,
      valid: res.validFormat ? Boolean(res.found) : false,
      matchCount: null,
      stale: Boolean(res.stale),
      reason: res.reason || res.upstreamError || null,
      source: res.source,
      checkedAt: res.checkedAt,
      result: res,
    });
    if (chargeAfterPushBreak) break;
  }

  services.close();
  await Actor.exit();
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await Actor.init();
  const services = createKybServices();
  const chargeCtrl = createChargeController();

  if (process.env.APIFY_META_ORIGIN === 'STANDBY') {
    await runStandby(services, chargeCtrl);
  } else {
    await runBatch(services, chargeCtrl);
  }
}
