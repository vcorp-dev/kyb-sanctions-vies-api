# KYB Sanctions, EU VIES VAT & GLEIF LEI Compliance API

Deterministic KYB verification engine built on Node.js 22 ESM + `node:sqlite`. Ships from a single MIT-licensed codebase across **Apify Standby HTTP + Streamable HTTP MCP**, **Apify Batch PPE Actor**, and **self-hosted REST / local `stdio` MCP** (256 MB RAM).

- **Zero-cost local VAT pre-validation:** Rejects malformed or bad-checksum VAT strings across all **27 EU member states + XI (Northern Ireland)** in `<1 ms` before touching EU VIES (never billed on Apify PPE).
- **Resilient EU VIES client:** Race-free per-country pacing, automatic retry on `MS_MAX_CONCURRENT_REQ`, REST + SOAP fallback, and a **24h stale-while-revalidate SQLite cache** so member-state outages never break B2B checkout flows.
- **100% public-domain sanctions screening:** Local trigram + Jaro-Winkler + Cyrillic/NFD transliteration matcher over official government lists (**US OFAC SDN, US CSL, UN Security Council, UK OFSI**) with canonical country-name-to-ISO-2 normalization and full source-list provenance. **Never ingests OpenSanctions (`CC-BY-NC-4.0`).**
- **GLEIF LEI lookup:** Local ISO 17442 MOD-97-10 checksum validation + cached resolution against `api.gleif.org`.

---

## Hosted API (Apify Standby — Pay-Per-Event)

Call the hosted Standby endpoint directly with your Apify API token:

```bash
curl -X POST https://grant-mckinsey--kyb-sanctions-vies-api.apify.actor/v1/vat/validate \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"vat":"DE811569869"}'
```

### Apify Pay-Per-Event Pricing

| Event | Price (USD) | Trigger |
| :--- | :--- | :--- |
| `actor-start` | `$0.0005` | Batch actor initialization (not charged in Standby mode) |
| `vat-validation` | `$0.002` | Per format- and checksum-valid EU VAT checked via VIES/cache. **Invalid VATs, `formatOnly`, and uncached `UPSTREAM_UNAVAILABLE` are free.** |
| `sanctions-screen` | `$0.003` | Per entity or individual screened against synced official lists |
| `lei-lookup` | `$0.002` | Per ISO 17442 checksum-valid LEI resolved via GLEIF/cache. **Invalid LEIs and uncached `UPSTREAM_UNAVAILABLE` are free.** |

### Remote Streamable HTTP MCP (Hosted)

Connect any Streamable HTTP MCP client to:
- **URL:** `https://grant-mckinsey--kyb-sanctions-vies-api.apify.actor/mcp`
- **Header:** `Authorization: Bearer <APIFY_TOKEN>`

---

## Legal & Data-Source Provenance

Every upstream source is an official public-domain or commercial-permitted government/regulatory feed:

| Source | Endpoint / Feed | License / Commercial Terms | Usage |
| :--- | :--- | :--- | :--- |
| **US Treasury OFAC SDN** | `treasury.gov/ofac/downloads/sdn.xml` | Public Domain (US Federal Work, 17 U.S.C. § 105) | Sanctions screening |
| **US Trade.gov CSL** | `data.trade.gov/.../consolidated.csv` | Public Domain (US Dept. of Commerce / ITA) | Sanctions & export controls |
| **UN Security Council** | `scsanctions.un.org/resources/xml/en/consolidated.xml` | Public Official UN Sanctions Feed | Sanctions screening |
| **UK HM Treasury OFSI** | `ofsistorage.blob.core.windows.net/.../ConList.csv` | UK Open Government Licence v3.0 (Commercial permitted) | UK financial sanctions |
| **European Commission VIES** | `ec.europa.eu/taxation_customs/vies/rest-api/...` | Official EU Commission Public Service | EU VAT validation |
| **GLEIF LEI Registry** | `api.gleif.org/api/v1/lei-records/{lei}` | CC0 1.0 Universal (Public Domain Dedication) | Global Legal Entity Identifier |

> **Compliance Notice:** OpenSanctions bulk datasets are licensed `CC-BY-NC-4.0` (non-commercial) and are **explicitly excluded** from this codebase and ingester.

---

## API Reference & Response Examples

### `POST /v1/vat/validate`

Healthy live response (`stale: false`):
```json
{
  "vat": "DE811569869",
  "countryCode": "DE",
  "vatNumber": "811569869",
  "validFormat": true,
  "validChecksum": true,
  "valid": true,
  "status": "VALID",
  "reason": null,
  "name": "Example GmbH",
  "address": "Berlin, DE",
  "requestIdentifier": "WAPIAAAA...",
  "cached": false,
  "stale": false,
  "checkedAt": "2026-12-29T00:15:00.000Z",
  "source": "vies-rest"
}
```
If VIES returns `MS_MAX_CONCURRENT_REQ` or `MS_UNAVAILABLE` within the 24-hour stale-while-revalidate window, the last verified record is returned with `cached: true`, `stale: true`, `upstreamError: "MS_MAX_CONCURRENT_REQ"`, and the original `checkedAt` timestamp.

### `POST /v1/sanctions/screen`

```bash
curl -X POST https://grant-mckinsey--kyb-sanctions-vies-api.apify.actor/v1/sanctions/screen \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Victor Bout","country":"Russian Federation","dob":"1967"}'
```
```json
{
  "query": {
    "name": "Victor Bout",
    "normalized": "victor bout",
    "country": "RU",
    "dob": "1967",
    "entityType": "any",
    "minScore": 0.78
  },
  "hit": true,
  "matchCount": 1,
  "matches": [
    {
      "score": 1,
      "matchedName": "Victor Bout",
      "isAlias": true,
      "name": "Viktor Anatolyevich Bout",
      "aliases": ["Victor Bout", "Viktor But", "Borisov, Vadim", "Виктор Анатольевич Бут"],
      "entityType": "individual",
      "countries": ["RU", "TJ"],
      "dobs": ["1967-01-13"],
      "provenance": {
        "list": "OFAC_SDN",
        "sourceId": "OFAC-7142",
        "program": "LIBERIA",
        "programs": ["LIBERIA", "SDNTK"],
        "lastUpdated": "2026-12-01"
      }
    }
  ],
  "fixtureMode": false,
  "warning": null,
  "latencyMs": 1.42,
  "checkedAt": "2026-12-29T00:20:00.000Z"
}
```

### `GET /v1/lei/:lei`

```bash
curl https://grant-mckinsey--kyb-sanctions-vies-api.apify.actor/v1/lei/5493006MHB84DD0ZWV18 \
  -H "Authorization: Bearer $APIFY_TOKEN"
```
```json
{
  "lei": "5493006MHB84DD0ZWV18",
  "validFormat": true,
  "found": true,
  "status": "ISSUED",
  "reason": null,
  "entity": {
    "lei": "5493006MHB84DD0ZWV18",
    "legalName": "Google LLC",
    "status": "ACTIVE",
    "jurisdiction": "US-DE",
    "registration": {
      "status": "ISSUED",
      "nextRenewalDate": "2027-06-01T00:00:00Z"
    }
  },
  "cached": false,
  "stale": false,
  "checkedAt": "2026-12-29T00:21:00.000Z",
  "source": "gleif-api"
}
```

---

## Self-Hosted & Local MCP Quickstart (MIT)

### 1. Sync Live Official Sanctions Lists (Required for Production)

```bash
npm install
npm run sync:sanctions
```

Downloads live OFAC SDN XML, US CSL CSV, UN SC XML, and UK OFSI CSV into `data/live/sanctions.sqlite` (override with `KYB_DATA_DIR`).

> **Production Safety Guard:** In development/tests, an 8-entity offline fixture set loads automatically (`fixtureMode: true` + `warning` field). In production (`NODE_ENV=production` or `APIFY_IS_AT_HOME=1`), sanctions screening **refuses to run or bill** (`HTTP 503 SERVICE_UNAVAILABLE`) while on bundled fixtures unless live lists have been synced or `ALLOW_FIXTURE_SANCTIONS=true` is explicitly set.

### 2. Local HTTP + Streamable HTTP MCP Server

```bash
SERVER_API_KEY="sk_live_change_me" PORT=8080 npm start
```

Exposes `/health`, `/v1/vat/validate`, `/v1/sanctions/screen`, `/v1/lei/:lei`, and `POST /mcp`.

### 3. Local `stdio` MCP Server (Cursor / Claude Code / Claude Desktop)

```json
{
  "mcpServers": {
    "kyb-compliance": {
      "command": "npx",
      "args": ["-y", "@vcorp-dev/kyb-sanctions-vies-api"]
    }
  }
}
```

Exposed MCP tools: `validate_eu_vat`, `screen_sanctions`, `lookup_gleif_lei`.

### 4. Run Tests

```bash
npm test
```
