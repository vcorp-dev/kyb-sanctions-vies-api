import { XMLParser } from 'fast-xml-parser';
import { validateVatFormat } from './formats.js';

const DEFAULT_VIES_REST_URL =
  'https://ec.europa.eu/taxation_customs/vies/rest-api/ms';
const DEFAULT_VIES_SOAP_URL =
  'https://ec.europa.eu/taxation_customs/vies/services/checkVatService';

const DEFAULT_FRESH_TTL_MS = 6 * 60 * 60 * 1000; // 6h fresh
const DEFAULT_STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24h stale-while-revalidate

const RETRYABLE_VIES_ERRORS = new Set([
  'MS_MAX_CONCURRENT_REQ',
  'GLOBAL_MAX_CONCURRENT_REQ',
  'MS_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  'SERVER_BUSY',
  'TIMEOUT',
]);

const soapXmlParser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseSoapResponse(xml) {
  const parsed = soapXmlParser.parse(xml);
  const body = parsed?.Envelope?.Body;
  if (!body) return { fault: null, response: null };
  if (body.Fault) {
    const fault =
      body.Fault.faultstring ||
      body.Fault.Reason?.Text ||
      'SOAP_FAULT';
    return { fault: String(fault).trim(), response: null };
  }
  return { fault: null, response: body.checkVatResponse || null };
}

/**
 * Resilient EU VIES VAT validation client.
 *
 * Features:
 * - <1ms local format + checksum pre-validation across all 27 EU states + XI
 * - Race-free polite per-member-state pacing
 * - Automatic retry with backoff on MS_MAX_CONCURRENT_REQ / transient VIES errors
 * - REST primary + SOAP fallback (parsed via fast-xml-parser)
 * - 24h stale-while-revalidate SQLite cache for zero-downtime checkout fallback
 */
export class ViesClient {
  /**
   * @param {object} [options]
   * @param {import('../cache/sqliteCache.js').SqliteCache} [options.cache]
   * @param {typeof fetch} [options.fetchFn]
   * @param {string} [options.restBaseUrl]
   * @param {string} [options.soapUrl]
   * @param {boolean} [options.enableSoapFallback]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries]
   * @param {number} [options.baseRetryDelayMs]
   * @param {number} [options.minSpacingMs]
   * @param {number} [options.freshTtlMs]
   * @param {number} [options.staleTtlMs]
   * @param {() => number} [options.nowFn]
   * @param {(ms: number) => Promise<void>} [options.sleepFn]
   */
  constructor(options = {}) {
    this.cache = options.cache || null;
    this.fetchFn = options.fetchFn || globalThis.fetch.bind(globalThis);
    this.restBaseUrl = (options.restBaseUrl || DEFAULT_VIES_REST_URL).replace(/\/$/, '');
    this.soapUrl = options.soapUrl || DEFAULT_VIES_SOAP_URL;
    this.enableSoapFallback = options.enableSoapFallback ?? true;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 350;
    this.minSpacingMs = options.minSpacingMs ?? 150;
    this.freshTtlMs = options.freshTtlMs ?? DEFAULT_FRESH_TTL_MS;
    this.staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    this.nowFn = options.nowFn || (() => Date.now());
    this.sleepFn = options.sleepFn || sleep;
    this._nextSlotByCountry = new Map();
  }

  /**
   * Reserve the next per-country time slot synchronously before awaiting,
   * eliminating concurrency races under parallel calls.
   */
  async _pace(countryCode) {
    if (this.minSpacingMs <= 0) return;
    const now = this.nowFn();
    const prevSlot = this._nextSlotByCountry.get(countryCode) || 0;
    const scheduled = Math.max(now, prevSlot);
    this._nextSlotByCountry.set(countryCode, scheduled + this.minSpacingMs);
    const waitMs = scheduled - now;
    if (waitMs > 0) {
      await this.sleepFn(waitMs);
    }
  }

  async _callRest(countryCode, vatNumber) {
    const url = `${this.restBaseUrl}/${encodeURIComponent(countryCode)}/vat/${encodeURIComponent(vatNumber)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'kyb-sanctions-vies-api/1.0',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const bodyText = await res.text();
    let json = null;
    try {
      json = JSON.parse(bodyText);
    } catch {
      json = null;
    }

    if (json && Array.isArray(json.errorWrappers) && json.errorWrappers.length > 0) {
      const code = json.errorWrappers[0].error || 'VIES_ERROR';
      const err = new Error(`VIES REST error: ${code}`);
      err.viesCode = code;
      err.retryable = RETRYABLE_VIES_ERRORS.has(code);
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`VIES REST HTTP ${res.status}`);
      err.viesCode = res.status === 429 ? 'MS_MAX_CONCURRENT_REQ' : `HTTP_${res.status}`;
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }

    if (!json || typeof json.isValid !== 'boolean') {
      const err = new Error('Malformed VIES REST response');
      err.viesCode = 'MALFORMED_RESPONSE';
      err.retryable = true;
      throw err;
    }

    return {
      valid: json.isValid,
      name: json.name && json.name !== '---' ? json.name.trim() : null,
      address: json.address && json.address !== '---' ? json.address.trim() : null,
      requestDate: json.requestDate || new Date(this.nowFn()).toISOString(),
      requestIdentifier: json.requestIdentifier || null,
      protocol: 'vies-rest',
    };
  }

  async _callSoap(countryCode, vatNumber) {
    const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:ec.europa.eu:taxud:vies:services:checkVat:types">
  <soapenv:Header/>
  <soapenv:Body>
    <urn:checkVat>
      <urn:countryCode>${escapeXml(countryCode)}</urn:countryCode>
      <urn:vatNumber>${escapeXml(vatNumber)}</urn:vatNumber>
    </urn:checkVat>
  </soapenv:Body>
</soapenv:Envelope>`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetchFn(this.soapUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: '',
          'User-Agent': 'kyb-sanctions-vies-api/1.0',
        },
        body: soapEnvelope,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const xml = await res.text();
    const { fault, response } = parseSoapResponse(xml);
    if (fault) {
      const err = new Error(`VIES SOAP fault: ${fault}`);
      err.viesCode = fault;
      err.retryable = RETRYABLE_VIES_ERRORS.has(fault);
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`VIES SOAP HTTP ${res.status}`);
      err.viesCode = `HTTP_${res.status}`;
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }

    const validStr = response ? String(response.valid) : '';
    if (validStr !== 'true' && validStr !== 'false') {
      const err = new Error('Malformed VIES SOAP response');
      err.viesCode = 'MALFORMED_RESPONSE';
      err.retryable = true;
      throw err;
    }

    const name = response.name ? String(response.name).trim() : null;
    const address = response.address ? String(response.address).trim() : null;
    return {
      valid: validStr === 'true',
      name: name && name !== '---' ? name : null,
      address: address && address !== '---' ? address : null,
      requestDate: response.requestDate || new Date(this.nowFn()).toISOString(),
      requestIdentifier: null,
      protocol: 'vies-soap',
    };
  }

  /**
   * Validate an EU VAT number with local pre-validation, polite pacing, retry,
   * and 24h stale-while-revalidate cache fallback.
   *
   * @param {string} rawVat
   * @param {{ countryCode?: string, formatOnly?: boolean, skipCache?: boolean }} [opts]
   */
  async validate(rawVat, opts = {}) {
    const precheck = validateVatFormat(rawVat, opts.countryCode);
    const nowIso = new Date(this.nowFn()).toISOString();

    if (!precheck.validFormat || !precheck.validChecksum) {
      return {
        vat: precheck.normalized || String(rawVat || ''),
        countryCode: precheck.countryCode,
        vatNumber: precheck.vatNumber,
        validFormat: precheck.validFormat,
        validChecksum: precheck.validChecksum,
        valid: false,
        status: precheck.validFormat ? 'INVALID_CHECKSUM' : 'INVALID_FORMAT',
        reason: precheck.reason,
        name: null,
        address: null,
        cached: false,
        stale: false,
        checkedAt: nowIso,
        source: 'local-precheck',
      };
    }

    if (opts.formatOnly) {
      return {
        vat: precheck.normalized,
        countryCode: precheck.countryCode,
        vatNumber: precheck.vatNumber,
        validFormat: true,
        validChecksum: true,
        valid: null,
        status: 'FORMAT_VALID_ONLY',
        reason: null,
        name: null,
        address: null,
        cached: false,
        stale: false,
        checkedAt: nowIso,
        source: 'local-precheck',
      };
    }

    const cacheKey = precheck.normalized;
    const cachedEntry = !opts.skipCache && this.cache
      ? this.cache.get('vies', cacheKey, this.nowFn())
      : null;

    if (cachedEntry && cachedEntry.fresh) {
      return {
        ...cachedEntry.value,
        cached: true,
        stale: false,
      };
    }

    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        await this._pace(precheck.countryCode);
        const live = await this._callRest(precheck.countryCode, precheck.vatNumber);
        const result = {
          vat: precheck.normalized,
          countryCode: precheck.countryCode,
          vatNumber: precheck.vatNumber,
          validFormat: true,
          validChecksum: true,
          valid: live.valid,
          status: live.valid ? 'VALID' : 'INVALID',
          reason: null,
          name: live.name,
          address: live.address,
          requestIdentifier: live.requestIdentifier,
          cached: false,
          stale: false,
          checkedAt: new Date(this.nowFn()).toISOString(),
          source: live.protocol,
        };
        if (this.cache) {
          this.cache.set('vies', cacheKey, result, {
            ttlMs: this.freshTtlMs,
            staleTtlMs: this.staleTtlMs,
            nowMs: this.nowFn(),
          });
        }
        return result;
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries && (err.retryable || err.name === 'AbortError')) {
          const delay = this.baseRetryDelayMs * Math.pow(2, attempt);
          await this.sleepFn(delay);
          continue;
        }
        break;
      }
    }

    if (this.enableSoapFallback && lastError) {
      try {
        await this._pace(precheck.countryCode);
        const live = await this._callSoap(precheck.countryCode, precheck.vatNumber);
        const result = {
          vat: precheck.normalized,
          countryCode: precheck.countryCode,
          vatNumber: precheck.vatNumber,
          validFormat: true,
          validChecksum: true,
          valid: live.valid,
          status: live.valid ? 'VALID' : 'INVALID',
          reason: null,
          name: live.name,
          address: live.address,
          requestIdentifier: null,
          cached: false,
          stale: false,
          checkedAt: new Date(this.nowFn()).toISOString(),
          source: live.protocol,
        };
        if (this.cache) {
          this.cache.set('vies', cacheKey, result, {
            ttlMs: this.freshTtlMs,
            staleTtlMs: this.staleTtlMs,
            nowMs: this.nowFn(),
          });
        }
        return result;
      } catch (soapErr) {
        lastError = soapErr;
      }
    }

    if (cachedEntry) {
      return {
        ...cachedEntry.value,
        cached: true,
        stale: true,
        upstreamError: lastError?.viesCode || lastError?.message || 'VIES_UNAVAILABLE',
      };
    }

    return {
      vat: precheck.normalized,
      countryCode: precheck.countryCode,
      vatNumber: precheck.vatNumber,
      validFormat: true,
      validChecksum: true,
      valid: null,
      status: 'UPSTREAM_UNAVAILABLE',
      reason: `VIES upstream unavailable (${lastError?.viesCode || lastError?.message || 'UNKNOWN'}); format and checksum are valid`,
      upstreamError: lastError?.viesCode || lastError?.message || 'VIES_UNAVAILABLE',
      name: null,
      address: null,
      cached: false,
      stale: false,
      checkedAt: new Date(this.nowFn()).toISOString(),
      source: 'local-fallback',
    };
  }
}
