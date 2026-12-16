import { waitForImage } from "../image-worker/encoder.js";

/**
 * 容量制限・TTL・LRU方式のインメモリレスポンスキャッシュ。
 */
export class ResponseCacheStore {
  constructor(maxBytes, ttlMs, { maxEntries = 4096 } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.expiryTimer = null;
    this.ttlMs = ttlMs;
    this.cache = new Map();
    this.currentBytes = 0;
  }

  get(key) {
    const entry = this.cache.get(key);

    if (!entry) return null;

    if (Date.now() - entry.timestamp > (entry.ttlMs ?? this.ttlMs)) {
      this.delete(key);
      return null;
    }

    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  set(key, status, headers, body, { ttlMs = this.ttlMs } = {}) {
    const buffer = Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const size = buffer.length;

    if (size > this.maxBytes) return;
    if (this.cache.has(key)) this.delete(key);

    this.cleanExpired();
    while ((this.currentBytes + size > this.maxBytes || this.cache.size >= this.maxEntries) && this.cache.size > 0) {
      this.delete(this.cache.keys().next().value);
    }
    if (this.currentBytes + size > this.maxBytes) return;

    this.cache.set(key, {
      status,
      headers,
      body: buffer,
      size,
      timestamp: Date.now(),
      ttlMs,
    });
    this.currentBytes += size;
    this.scheduleExpiry();
  }

  delete(key) {
    const entry = this.cache.get(key);
    if (!entry) return;

    this.currentBytes = Math.max(0, this.currentBytes - entry.size);
    this.cache.delete(key);
  }

  cleanExpired() {
    for (const [key, entry] of this.cache.entries()) {
      if (Date.now() - entry.timestamp > (entry.ttlMs ?? this.ttlMs)) this.delete(key);
    }
  }

  scheduleExpiry() {
    if (this.expiryTimer || !this.cache.size) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.cleanExpired();
      this.scheduleExpiry();
    }, Math.max(1, Math.min(this.ttlMs, 30000)));
    this.expiryTimer.unref();
  }

  clear() {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.cache.clear();
    this.currentBytes = 0;
  }

  get size() {
    return this.cache.size;
  }

  get bytes() {
    return this.currentBytes;
  }
}

const sendCachedResponse = (res, cached) => {
  res.status(cached.status);
  for (const [header, value] of Object.entries(cached.headers)) {
    res.setHeader(header, value);
  }
  res.setHeader("X-Cache", "HIT");
  return res.send(cached.body);
};

/**
 * GETレスポンスをキャッシュし、同一URLの同時処理を1件にまとめる。
 */
export function createResponseCacheMiddleware(cacheStore, { degradedTtlMs = 30000 } = {}) {
  const inFlightResponses = new Map();

  return async (req, res, next) => {
    if (req.aborted || res.destroyed) return;
    if (req.method !== "GET") return next();

    const cacheKey = req.originalUrl || req.url;
    const cached = cacheStore.get(cacheKey);
    if (cached) return sendCachedResponse(res, cached);

    let pending;
    while ((pending = inFlightResponses.get(cacheKey))) {
      const controller = new AbortController();
      const disconnected = () => controller.abort(new Error("Client disconnected"));
      res.once("close", disconnected);
      try {
        await waitForImage(pending, AbortSignal.any([
          controller.signal, res.locals.requestSignal,
        ].filter(Boolean)));
        if (req.aborted || res.destroyed) return;
        const cachedAfterWait = cacheStore.get(cacheKey);
        if (cachedAfterWait) return sendCachedResponse(res, cachedAfterWait);
      } catch {
        return;
      } finally {
        res.off("close", disconnected);
      }
    }

    res.setHeader("X-Cache", "MISS");
    let resolveFlight;
    const flightDone = new Promise((resolve) => {
      resolveFlight = resolve;
    });
    inFlightResponses.set(cacheKey, flightDone);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (inFlightResponses.get(cacheKey) === flightDone) {
        inFlightResponses.delete(cacheKey);
      }
      resolveFlight();
    };

    res.once("finish", cleanup);
    res.once("close", cleanup);

    const originalSend = res.send.bind(res);
    res.send = function (body) {
      if (res.statusCode >= 200 && res.statusCode < 300 &&
          (typeof body === "string" || Buffer.isBuffer(body))) {
        cacheStore.set(cacheKey, res.statusCode, res.getHeaders(), body,
          res.locals.skipResponseCache ? { ttlMs: degradedTtlMs } : undefined);
      }
      return originalSend(body);
    };

    // Express json() serializes with its configured replacer/escaping and then
    // calls send(). Capture those exact bytes once instead of serializing twice.

    try {
      return next();
    } catch (error) {
      cleanup();
      throw error;
    }
  };
}
