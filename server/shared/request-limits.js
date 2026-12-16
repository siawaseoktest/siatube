import { AsyncLocalStorage } from "node:async_hooks";

const requests = new AsyncLocalStorage();
export const getRequestSignal = () => requests.getStore();

// Used by youtubei.js too, so its internal requests inherit the caller's
// cancellation and keep their deadline while response bodies are consumed.
export function fetchWithDeadline(input, options = {}) {
  const signals = [getRequestSignal(), options.signal, input?.signal, AbortSignal.timeout(15000)].filter(Boolean);
  return fetch(input, { ...options, signal: AbortSignal.any(signals) });
}

export function withRequestLimits(handler, { maximumActive = 24, timeoutMs = 30000 } = {}) {
  let active = 0;
  const queued = new Map();
  const releaseSlot = () => {
    active--;
    const next = queued.values().next().value;
    if (next) next();
  };
  const run = async (req, res) => {
    if (req.aborted || res.destroyed) return;
    if (active >= maximumActive) {
      const admitted = await new Promise(resolve => {
        const key = Symbol();
        const cleanup = () => {
          queued.delete(key);
          req.off("aborted", cancelled); res.off("close", cancelled);
        };
        const cancelled = () => { cleanup(); resolve(false); };
        queued.set(key, () => { cleanup(); active++; resolve(true); });
        req.once("aborted", cancelled); res.once("close", cancelled);
      });
      if (!admitted) return;
    } else active++;
    if (req.aborted || res.destroyed) { releaseSlot(); return; }
    // The processing deadline starts after admission; queueing is not a failure.
    const controller = new AbortController();
    let workDone = false, responseDone = false, released = false;
    const release = () => {
      if (workDone && responseDone && !released) {
        released = true; releaseSlot(); clearTimeout(timer);
        req.off("aborted", disconnected); res.off("close", closed); res.off("finish", finished);
      }
    };
    const disconnected = () => controller.abort(new Error("Client disconnected"));
    const closed = () => { responseDone = true; if (!res.writableFinished) disconnected(); release(); };
    const finished = () => { responseDone = true; release(); };
    const timer = setTimeout(() => {
      controller.abort(Object.assign(new Error("Request timed out"), { statusCode: 504 }));
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) res.destroy(); else res.status(504).json({ error: "Request timed out" });
      }
    }, timeoutMs);
    timer.unref();
    req.once("aborted", disconnected); res.once("close", closed); res.once("finish", finished);
    res.locals.requestSignal = controller.signal;
    try { await requests.run(controller.signal, () => handler(req, res)); }
    catch (error) {
      if (!res.destroyed && !res.writableEnded && !res.headersSent) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        res.status(reason.statusCode || (reason.name === "TimeoutError" ? 504 : 500)).json({ error: "Request failed" });
      }
    } finally { workDone = true; release(); }
  };
  run.stats = () => ({ active, queued: queued.size, maximumActive });
  return run;
}
