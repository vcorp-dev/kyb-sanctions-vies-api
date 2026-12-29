import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createKybServices } from '../index.js';

function mcpError(payload) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Create the KYB MCP Server registering:
 *  - validate_eu_vat
 *  - screen_sanctions
 *  - lookup_gleif_lei
 *
 * @param {{
 *   services?: ReturnType<typeof createKybServices>,
 *   onBillableEvent?: (eventName: string, count?: number) => Promise<{ chargeLimitReached?: boolean } | void> | { chargeLimitReached?: boolean } | void,
 *   checkChargeLimit?: () => boolean,
 *   isFixtureBlocked?: () => boolean,
 * }} [options]
 */
export function createKybMcpServer(options = {}) {
  const services = options.services || createKybServices();
  const onBillableEvent = options.onBillableEvent || null;
  const checkChargeLimit = options.checkChargeLimit || (() => false);
  const isFixtureBlocked = options.isFixtureBlocked || (() => false);

  const server = new McpServer({
    name: 'kyb-sanctions-vies-api',
    version: '1.0.0',
  });

  server.registerTool(
    'validate_eu_vat',
    {
      title: 'Validate EU VAT (Resilient VIES)',
      description:
        'Validate an EU VAT number across all 27 EU member states + XI with <1ms local format/checksum pre-validation and 24h stale-while-revalidate VIES caching.',
      inputSchema: {
        vat: z.string().min(4).describe('EU VAT number with or without country prefix, e.g. DE811569869'),
        countryCode: z
          .string()
          .length(2)
          .optional()
          .describe('Optional 2-letter EU country code if omitted from vat (e.g. DE, FR, EL, XI)'),
        formatOnly: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, perform only local regex and check-digit validation without calling VIES'),
        skipCache: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, bypass fresh cache and query VIES live'),
      },
    },
    async ({ vat, countryCode, formatOnly, skipCache }) => {
      if (checkChargeLimit()) {
        return mcpError({
          error: 'CHARGE_LIMIT_REACHED',
          statusCode: 402,
          message: 'Pay-per-event charge limit reached for this run.',
        });
      }

      const result = await services.vies.validate(vat, {
        countryCode,
        formatOnly,
        skipCache,
      });

      const shouldBill =
        result.validFormat &&
        result.validChecksum &&
        !formatOnly &&
        !(result.status === 'UPSTREAM_UNAVAILABLE' && !result.cached);

      if (onBillableEvent && shouldBill) {
        const chargeRes = await onBillableEvent('vat-validation', 1);
        if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
          return mcpError({
            error: 'CHARGE_LIMIT_REACHED',
            statusCode: 402,
            message: 'Pay-per-event charge limit reached for this run.',
          });
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    'screen_sanctions',
    {
      title: 'Screen Public-Domain Sanctions Lists',
      description:
        'Fuzzy-screen an entity or individual against 100% public-domain government sanctions lists (OFAC SDN, US CSL, UN SC, UK OFSI) with alias matching and provenance.',
      inputSchema: {
        name: z.string().min(2).max(200).describe('Entity or individual name to screen'),
        country: z
          .string()
          .min(2)
          .max(60)
          .optional()
          .describe('Optional country code or name filter (e.g. RU, Russian Federation, IR, KP)'),
        dob: z
          .string()
          .optional()
          .describe('Optional date of birth or birth year filter (e.g. 1967-01-13 or 1967)'),
        entityType: z
          .enum(['any', 'individual', 'entity'])
          .optional()
          .default('any')
          .describe('Filter by individual or entity'),
        lists: z
          .array(z.enum(['OFAC_SDN', 'US_CSL', 'UN_SC', 'UK_OFSI']))
          .optional()
          .describe('Optional subset of official lists to screen'),
        minScore: z
          .number()
          .min(0.5)
          .max(1.0)
          .optional()
          .default(0.78)
          .describe('Minimum fuzzy match score (0.50-1.00)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe('Maximum number of matches to return'),
      },
    },
    async ({ name, country, dob, entityType, lists, minScore, limit }) => {
      if (checkChargeLimit()) {
        return mcpError({
          error: 'CHARGE_LIMIT_REACHED',
          statusCode: 402,
          message: 'Pay-per-event charge limit reached for this run.',
        });
      }

      if (isFixtureBlocked()) {
        return mcpError({
          error: 'SERVICE_UNAVAILABLE',
          statusCode: 503,
          message:
            'Sanctions screening is disabled in production while running on bundled 8-entity fixtures. Run "npm run sync:sanctions" or set ALLOW_FIXTURE_SANCTIONS=true.',
        });
      }

      const result = services.sanctions.screen({
        name,
        country,
        dob,
        entityType,
        lists,
        minScore,
        limit,
      });

      if (onBillableEvent) {
        const chargeRes = await onBillableEvent('sanctions-screen', 1);
        if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
          return mcpError({
            error: 'CHARGE_LIMIT_REACHED',
            statusCode: 402,
            message: 'Pay-per-event charge limit reached for this run.',
          });
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.registerTool(
    'lookup_gleif_lei',
    {
      title: 'Lookup GLEIF LEI Record',
      description:
        'Validate a 20-character ISO 17442 Legal Entity Identifier (LEI) mod-97 checksum locally and resolve the official GLEIF registry record with local caching.',
      inputSchema: {
        lei: z.string().min(18).describe('20-character ISO 17442 LEI code'),
        skipCache: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, bypass fresh cache and query api.gleif.org live'),
      },
    },
    async ({ lei, skipCache }) => {
      if (checkChargeLimit()) {
        return mcpError({
          error: 'CHARGE_LIMIT_REACHED',
          statusCode: 402,
          message: 'Pay-per-event charge limit reached for this run.',
        });
      }

      const result = await services.gleif.lookup(lei, { skipCache });

      const shouldBill =
        result.validFormat && !(result.status === 'UPSTREAM_UNAVAILABLE' && !result.cached);

      if (onBillableEvent && shouldBill) {
        const chargeRes = await onBillableEvent('lei-lookup', 1);
        if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
          return mcpError({
            error: 'CHARGE_LIMIT_REACHED',
            statusCode: 402,
            message: 'Pay-per-event charge limit reached for this run.',
          });
        }
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  return { server, services };
}
