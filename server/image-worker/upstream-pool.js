import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { extractYouTubeData } from "./search-response-parser.js";
import { compactYoutubeResponse } from "./compact-response.js";

// Keep HTML download/decompression away from the API event loop. Both queued
// and running work have one deadline and inherit client cancellation.
export class VideoUpstreamPool {
  // null permits queueing without rejection, for the API's local fallback.
  constructor({ workers = 2, perWorker = 8, maximumQueued = 32 } = {}) {
    this.perWorker = perWorker; this.maximumQueued = maximumQueued;
    this.jobs = new Map(); this.queue = []; this.slots = []; this.nextId = 0; this.closed = false;
    for (let i = 0; i < workers; i++) this.spawn();
  }
  spawn() {
    const slot = { worker: new Worker(new URL(import.meta.url), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } }), jobs: new Set() };
    this.slots.push(slot);
    slot.worker.on("message", message => {
      slot.jobs.delete(message.id);
      const job = this.jobs.get(message.id);
      if (job) this.finish(job, message.error ? Object.assign(new Error("Video upstream failed"), message.error) : null, message);
      this.pump();
    });
    slot.worker.on("error", () => {});
    slot.worker.on("exit", () => {
      this.slots = this.slots.filter(s => s !== slot);
      for (const id of slot.jobs) {
        const job = this.jobs.get(id);
        if (job) this.finish(job, Object.assign(new Error("Video worker exited"), { code: "WORKER_EXIT", statusCode: 503 }));
      }
      if (!this.closed) setTimeout(() => { if (!this.closed) { this.spawn(); this.pump(); } }, 500).unref();
    });
  }
  request(url, { headers, signal, timeoutMs = 15000, maximumBytes = 16 * 1024 * 1024,
    method = "GET", body, transform = "raw" } = {}) {
    signal?.throwIfAborted();
    if (this.closed || (this.maximumQueued !== null && this.queue.length >= this.maximumQueued && !this.slots.some(s => s.jobs.size < this.perWorker))) {
      return Promise.reject(Object.assign(new Error("Video upstream is busy"), { statusCode: 503, code: "BUSY" }));
    }
    return new Promise((resolve, reject) => {
      const job = { id: ++this.nextId, url, headers, maximumBytes, timeoutMs, signal, resolve, reject, method, body, transform };
      job.cancel = () => { job.slot?.worker.postMessage({ cancel: job.id }); this.finish(job, signal.reason); };
      job.timer = setTimeout(() => {
        job.slot?.worker.postMessage({ cancel: job.id });
        this.finish(job, Object.assign(new Error("Video upstream timed out"), { name: "TimeoutError", statusCode: 504 }));
      }, timeoutMs);
      job.timer.unref(); signal?.addEventListener("abort", job.cancel, { once: true });
      this.jobs.set(job.id, job); this.queue.push(job); this.pump();
    });
  }
  finish(job, error, value) {
    if (!this.jobs.delete(job.id)) return;
    clearTimeout(job.timer); job.signal?.removeEventListener("abort", job.cancel);
    this.queue = this.queue.filter(j => j !== job);
    if (error) job.reject(error); else job.resolve(value);
  }
  pump() {
    while (this.queue.length) {
      const slot = this.slots.filter(s => s.jobs.size < this.perWorker).sort((a, b) => a.jobs.size - b.jobs.size)[0];
      if (!slot) return;
      const job = this.queue.shift(); job.slot = slot; slot.jobs.add(job.id);
      slot.worker.postMessage({ id: job.id, url: job.url, headers: job.headers, maximumBytes: job.maximumBytes, timeoutMs: job.timeoutMs,
        method: job.method, body: job.body, transform: job.transform });
    }
  }
  stats() { return { workers: this.slots.length, active: this.slots.reduce((n, s) => n + s.jobs.size, 0), queued: this.queue.length, maximumQueued: this.maximumQueued }; }
  async close() {
    this.closed = true;
    for (const job of [...this.jobs.values()]) this.finish(job, new Error("Video upstream closed"));
    await Promise.all(this.slots.map(s => s.worker.terminate()));
  }
}

if (!isMainThread) {
  const controllers = new Map();
  parentPort.on("message", async message => {
    if (message.cancel) { controllers.get(message.cancel)?.abort(); return; }
    const controller = new AbortController(); controllers.set(message.id, controller);
    const timer = setTimeout(() => controller.abort(), message.timeoutMs);
    let response;
    try {
      response = await fetch(message.url, { method: message.method, body: message.body,
        headers: message.headers, signal: controller.signal });
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > message.maximumBytes) throw Object.assign(new Error(), { code: "BODY_LIMIT" });
        chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      const body = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)).toString("utf8");
      const result = { id: message.id, status: response.status, contentType: response.headers.get("content-type") };
      if (message.transform === "watch") {
        const match = body.match(/var ytInitialData\s*=\s*({.*?});/s);
        result.data = match ? compactYoutubeResponse({ contents: JSON.parse(match[1]).contents }) : null;
        result.apiKey = body.match(/"INNERTUBE_API_KEY"\s*:\s*"([A-Za-z0-9_-]+)"/)?.[1];
      } else if (["json", "json-compact", "search"].includes(message.transform) && response.ok) {
        const data = JSON.parse(body);
        result.data = message.transform === "search" ? extractYouTubeData(data)
          : message.transform === "json-compact" ? compactYoutubeResponse(data) : data;
      }
      else result.body = body;
      parentPort.postMessage(result);
    } catch (error) {
      parentPort.postMessage({ id: message.id, error: { name: error.name, code: error.code || error.cause?.code || "FETCH_ERROR" } });
    } finally {
      clearTimeout(timer); controllers.delete(message.id);
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  });
}
