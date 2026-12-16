import { LRUCache } from "lru-cache";

// A download belongs to its subscribers; the last one leaving cancels it.
export function createImageEncoder({
  fetchImage = (...args) => fetch(...args), concurrency = 6, timeoutMs = 8000,
  maximumBytes = 5 * 1024 * 1024, maximumQueued = 48, queueTimeoutMs = 2000,
  cacheBytes = 8 * 1024 * 1024, cacheEntries = 1000,
  perHostConcurrency = concurrency,
} = {}) {
  const cache = new LRUCache({ max: cacheEntries, maxSize: cacheBytes,
    sizeCalculation: value => value.length, ttl: 10 * 60 * 1000 });
  // A single unreferenced timer also removes expired images on idle services.
  // Store owned ASCII buffers so cached Base64 does not retain V8 string trees.
  const expiryTimer = setInterval(() => cache.purgeStale(), 30000);
  expiryTimer.unref();
  const pending = new Map(), queue = [], hosts = new Map();
  const totals = { hits: 0, shared: 0, rejected: 0, expired: 0, cancelled: 0, failed: 0, completed: 0 };
  let active = 0;

  function finish(job, value) {
    if (job.finished) return;
    job.finished = true;
    clearTimeout(job.timer);
    if (pending.get(job.url) === job) pending.delete(job.url);
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    job.resolve(value);
  }

  async function download(job) {
    let response;
    const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      let data = "";
      signal.throwIfAborted();
      for (const url of [job.url, ...job.fallbackUrls]) {
        // A failed WebP is followed by JPEG within the same slot and deadline.
        try {
        const target = new URL(url);
        if (target.protocol !== "https:" || target.port || !/(^|\.)(ytimg|youtube|ggpht|googleusercontent)\.com$/i.test(target.hostname)) continue;
        response = await fetchImage(url, {
          redirect: "error", headers: { Accept: "image/avif,image/webp,image/*;q=0.8" }, signal,
        });
        const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
        if (!response.ok || !/^image\/[a-z0-9.+-]+$/.test(type || "") ||
            Number(response.headers.get("content-length")) > maximumBytes) continue;
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          size += chunk.byteLength;
          if (size > maximumBytes) throw new Error("Image body limit exceeded");
          chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        }
        if (!size) continue;
        data = `data:${type};base64,${(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)).toString("base64")}`;
        break;
        } catch { signal.throwIfAborted(); }
        finally {
          if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
          response = undefined;
        }
      }
      if (!data) { totals.failed++; return ""; }
      signal.throwIfAborted();
      cache.set(job.url, Buffer.from(data, "ascii"));
      totals.completed++;
      return data;
    } catch { totals.failed++; return ""; }
    finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }

  function pump() {
    while (active < concurrency) {
      const index = queue.findIndex(job => (hosts.get(job.host) || 0) < perHostConcurrency);
      if (index < 0) return;
      const [job] = queue.splice(index, 1);
      clearTimeout(job.timer);
      job.started = true;
      active++;
      hosts.set(job.host, (hosts.get(job.host) || 0) + 1);
      download(job).then(value => finish(job, value), () => finish(job, "")).finally(() => {
        active--;
        const count = hosts.get(job.host) - 1;
        if (count) hosts.set(job.host, count); else hosts.delete(job.host);
        pump();
      });
    }
  }

  function encode(source, { signal, fallbackUrls = [] } = {}) {
    signal?.throwIfAborted();
    if (!source || typeof source !== "string") return Promise.resolve("");
    if (/^data:image\/[^;,]+;base64,/i.test(source)) return Promise.resolve(source);
    const url = source.startsWith("//") ? `https:${source}` : source;
    let host;
    try { const parsed = new URL(url); if (!["http:", "https:"].includes(parsed.protocol)) return Promise.resolve(""); host = parsed.hostname; }
    catch { return Promise.resolve(""); }
    const cached = cache.get(url);
    if (cached) { totals.hits++; return Promise.resolve(cached.toString("ascii")); }
    let job = pending.get(url);
    if (job) totals.shared++;
    else {
      const canStart = active < concurrency && (hosts.get(host) || 0) < perHostConcurrency;
      if (!canStart && queue.length >= maximumQueued) { totals.rejected++; return Promise.resolve(""); }
      job = { url, host, fallbackUrls: fallbackUrls.slice(0, 1), controller: new AbortController(), users: 0, started: false, finished: false };
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      pending.set(url, job);
      queue.push(job);
      job.timer = setTimeout(() => { totals.expired++; finish(job, ""); pump(); }, queueTimeoutMs);
      pump();
    }
    job.users++;
    return waitForImage(job.promise, signal).finally(() => {
      job.users--;
      if (!job.users && !job.finished) {
        totals.cancelled++;
        job.controller.abort(new Error("No image subscribers remain"));
        finish(job, "");
        pump();
      }
    });
  }
  encode.stats = () => ({ active, queued: queue.length, pending: pending.size,
    concurrency, maximumQueued, maximumCacheBytes: cacheBytes, cacheEntries: cache.size, cacheBytes: cache.calculatedSize, ...totals });
  encode.close = () => { clearInterval(expiryTimer); cache.clear(); };
  encode.isBusy = () => queue.length > 0;
  return encode;
}

export function waitForImage(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}
