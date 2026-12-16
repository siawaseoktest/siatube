import { createResponseCacheMiddleware, ResponseCacheStore } from "../video/response-cache.js";

// Briefly share repeated browse/search results on workers, including concurrent
// requests. Every query parameter (raw, img, continuation tokens) is in the key.
export function createApiResponseCache({ enabled = true, ttlMs = 15000 } = {}) {
  const store = new ResponseCacheStore(32 * 1024 * 1024, ttlMs);
  const cache = createResponseCacheMiddleware(store, { degradedTtlMs: ttlMs });
  const middleware = (req, res, next) => enabled ? cache(req, res, next) : next();
  middleware.stats = () => ({ entries: store.size, bytes: store.bytes, ttlMs, enabled });
  return middleware;
}
