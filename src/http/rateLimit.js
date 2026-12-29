/**
 * Lightweight fixed/sliding-window in-memory rate limiter.
 */
export class RateLimiter {
  /**
   * @param {{ maxRequests?: number, windowMs?: number, nowFn?: () => number }} [options]
   */
  constructor(options = {}) {
    this.maxRequests = options.maxRequests ?? 120;
    this.windowMs = options.windowMs ?? 60_000;
    this.nowFn = options.nowFn || (() => Date.now());
    this.buckets = new Map();
  }

  /**
   * Check and consume 1 request token for `clientKey`.
   * @param {string} clientKey
   * @returns {{ allowed: boolean, limit: number, remaining: number, resetAtMs: number }}
   */
  consume(clientKey) {
    const now = this.nowFn();
    let bucket = this.buckets.get(clientKey);
    if (!bucket || now >= bucket.resetAtMs) {
      bucket = { count: 0, resetAtMs: now + this.windowMs };
      this.buckets.set(clientKey, bucket);
    }

    if (bucket.count >= this.maxRequests) {
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAtMs: bucket.resetAtMs,
      };
    }

    bucket.count += 1;

    // Periodic cleanup to keep memory bounded
    if (this.buckets.size > 10_000) {
      for (const [k, b] of this.buckets) {
        if (now >= b.resetAtMs) this.buckets.delete(k);
      }
    }

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - bucket.count),
      resetAtMs: bucket.resetAtMs,
    };
  }
}
