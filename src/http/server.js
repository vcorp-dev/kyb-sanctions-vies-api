#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createKybServices, isFixtureSanctionsBlocked } from '../index.js';
import { createKybMcpServer } from '../mcp/server.js';
import { RateLimiter } from './rateLimit.js';

const MAX_BODY_BYTES = 256 * 1024; // 256 KB

function timingSafeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function extractApiKey(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string') return headerKey.trim();
  return '';
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
      return xff.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Create the KYB HTTP REST + Streamable HTTP MCP API server.
 *
 * Routes:
 * - GET  /health
 * - POST /v1/vat/validate
 * - POST /v1/sanctions/screen
 * - GET  /v1/lei/:lei
 * - POST /mcp (Streamable HTTP MCP endpoint)
 *
 * @param {object} [options]
 * @param {ReturnType<typeof createKybServices>} [options.services]
 * @param {string} [options.apiKey]
 * @param {number} [options.rateLimitMax]
 * @param {number} [options.rateLimitWindowMs]
 * @param {boolean} [options.trustProxy]
 * @param {boolean} [options.isProduction]
 * @param {boolean} [options.allowFixtureSanctions]
 * @param {() => boolean} [options.checkChargeLimit]
 * @param {(eventName: string, count?: number) => Promise<{ chargeLimitReached?: boolean } | void> | { chargeLimitReached?: boolean } | void} [options.onBillableEvent]
 */
export function createHttpServer(options = {}) {
  const ownsServices = !options.services;
  const services = options.services || createKybServices();
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.SERVER_API_KEY || '');
  const trustProxy =
    options.trustProxy !== undefined
      ? Boolean(options.trustProxy)
      : process.env.TRUST_PROXY === 'true';
  const rateLimiter = new RateLimiter({
    maxRequests: options.rateLimitMax ?? Number(process.env.RATE_LIMIT_MAX || 120),
    windowMs: options.rateLimitWindowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
  });
  const onBillableEvent = options.onBillableEvent || null;
  const checkChargeLimit = options.checkChargeLimit || (() => false);
  const isFixtureBlocked = () =>
    isFixtureSanctionsBlocked(services, {
      isProduction: options.isProduction,
      allowFixtureSanctions: options.allowFixtureSanctions,
    });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const method = (req.method || 'GET').toUpperCase();

      // Health check (always public, zero-auth, handles Apify Standby readiness probe)
      if (method === 'GET' && (pathname === '/health' || pathname === '/')) {
        const stats = services.sanctionsStore.getStats();
        return sendJson(res, 200, {
          status: 'ok',
          service: 'kyb-sanctions-vies-api',
          version: '1.0.0',
          fixtureMode: stats.datasetMode === 'bundled-fixtures',
          sanctionsIndex: stats,
          timestamp: new Date().toISOString(),
        });
      }

      // Auth guard when SERVER_API_KEY is configured
      if (apiKey) {
        const provided = extractApiKey(req);
        if (!provided || !timingSafeCompare(provided, apiKey)) {
          return sendJson(res, 401, {
            error: 'UNAUTHORIZED',
            message: 'Missing or invalid API key. Supply Authorization: Bearer <SERVER_API_KEY> or X-API-Key header.',
          });
        }
      }

      // Rate limiting
      const rlKey = apiKey ? `key:${extractApiKey(req)}` : `ip:${getClientIp(req, trustProxy)}`;
      const rl = rateLimiter.consume(rlKey);
      const rlHeaders = {
        'X-RateLimit-Limit': String(rl.limit),
        'X-RateLimit-Remaining': String(rl.remaining),
        'X-RateLimit-Reset': String(Math.ceil(rl.resetAtMs / 1000)),
      };
      if (!rl.allowed) {
        return sendJson(
          res,
          429,
          {
            error: 'RATE_LIMIT_EXCEEDED',
            message: 'Too many requests. Please retry after rate limit window resets.',
            resetAt: new Date(rl.resetAtMs).toISOString(),
          },
          rlHeaders,
        );
      }

      // Latched PPE charge limit enforcement (402 Payment Required)
      if (checkChargeLimit()) {
        return sendJson(
          res,
          402,
          {
            error: 'CHARGE_LIMIT_REACHED',
            message: 'Pay-per-event charge limit reached for this run.',
          },
          rlHeaders,
        );
      }

      // POST /mcp — Streamable HTTP MCP transport (stateless JSON response mode)
      if (pathname === '/mcp') {
        if (method !== 'POST') {
          return sendJson(
            res,
            405,
            { error: 'METHOD_NOT_ALLOWED', message: 'Use POST /mcp for Streamable HTTP MCP requests.' },
            { ...rlHeaders, Allow: 'POST' },
          );
        }
        const body = await readJsonBody(req);
        const { server: mcpServer } = createKybMcpServer({
          services,
          onBillableEvent,
          checkChargeLimit,
          isFixtureBlocked,
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on('close', () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // POST /v1/vat/validate
      if (method === 'POST' && pathname === '/v1/vat/validate') {
        const body = await readJsonBody(req);
        if (!body.vat || typeof body.vat !== 'string') {
          return sendJson(
            res,
            400,
            { error: 'BAD_REQUEST', message: 'Field "vat" (string) is required.' },
            rlHeaders,
          );
        }
        const result = await services.vies.validate(body.vat, {
          countryCode: body.countryCode,
          formatOnly: Boolean(body.formatOnly),
          skipCache: Boolean(body.skipCache),
        });
        const shouldBill =
          result.validFormat &&
          result.validChecksum &&
          !body.formatOnly &&
          !(result.status === 'UPSTREAM_UNAVAILABLE' && !result.cached);

        if (onBillableEvent && shouldBill) {
          const chargeRes = await onBillableEvent('vat-validation', 1);
          if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
            return sendJson(
              res,
              402,
              {
                error: 'CHARGE_LIMIT_REACHED',
                message: 'Pay-per-event charge limit reached for this run.',
              },
              rlHeaders,
            );
          }
        }
        return sendJson(res, 200, result, rlHeaders);
      }

      // POST /v1/sanctions/screen
      if (method === 'POST' && pathname === '/v1/sanctions/screen') {
        if (isFixtureBlocked()) {
          return sendJson(
            res,
            503,
            {
              error: 'SERVICE_UNAVAILABLE',
              message:
                'Sanctions screening is disabled in production while running on bundled 8-entity fixtures. Run "npm run sync:sanctions" or set ALLOW_FIXTURE_SANCTIONS=true.',
              fixtureMode: true,
            },
            rlHeaders,
          );
        }
        const body = await readJsonBody(req);
        if (!body.name || typeof body.name !== 'string') {
          return sendJson(
            res,
            400,
            { error: 'BAD_REQUEST', message: 'Field "name" (string) is required.' },
            rlHeaders,
          );
        }
        const result = services.sanctions.screen({
          name: body.name,
          country: body.country,
          dob: body.dob,
          entityType: body.entityType,
          lists: body.lists,
          minScore: body.minScore,
          limit: body.limit,
        });
        if (onBillableEvent) {
          const chargeRes = await onBillableEvent('sanctions-screen', 1);
          if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
            return sendJson(
              res,
              402,
              {
                error: 'CHARGE_LIMIT_REACHED',
                message: 'Pay-per-event charge limit reached for this run.',
              },
              rlHeaders,
            );
          }
        }
        return sendJson(res, 200, result, rlHeaders);
      }

      // GET /v1/lei/:lei
      if (method === 'GET' && pathname.startsWith('/v1/lei/')) {
        let lei;
        try {
          lei = decodeURIComponent(pathname.slice('/v1/lei/'.length));
        } catch {
          return sendJson(
            res,
            400,
            { error: 'BAD_REQUEST', message: 'Malformed URI encoding in LEI path parameter.' },
            rlHeaders,
          );
        }
        if (!lei) {
          return sendJson(
            res,
            400,
            { error: 'BAD_REQUEST', message: 'LEI path parameter is required.' },
            rlHeaders,
          );
        }
        const skipCache = url.searchParams.get('skipCache') === 'true';
        const result = await services.gleif.lookup(lei, { skipCache });
        const shouldBill =
          result.validFormat && !(result.status === 'UPSTREAM_UNAVAILABLE' && !result.cached);

        if (onBillableEvent && shouldBill) {
          const chargeRes = await onBillableEvent('lei-lookup', 1);
          if (chargeRes?.chargeLimitReached && (chargeRes.chargedCount ?? 0) < 1) {
            return sendJson(
              res,
              402,
              {
                error: 'CHARGE_LIMIT_REACHED',
                message: 'Pay-per-event charge limit reached for this run.',
              },
              rlHeaders,
            );
          }
        }
        const status = result.validFormat ? 200 : 400;
        return sendJson(res, status, result, rlHeaders);
      }

      return sendJson(
        res,
        404,
        { error: 'NOT_FOUND', message: `No route for ${method} ${pathname}` },
        rlHeaders,
      );
    } catch (err) {
      const status = err.statusCode || 500;
      if (!res.headersSent) {
        return sendJson(res, status, {
          error: status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST',
          message: err.message,
        });
      }
    }
  });

  if (ownsServices) {
    server.on('close', () => services.close());
  }

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const server = createHttpServer();
  server.listen(port, host, () => {
    console.log(`[kyb-http] listening on http://${host}:${port}`);
  });
}
