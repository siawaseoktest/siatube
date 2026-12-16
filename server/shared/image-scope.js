import { thumbnailSources } from "./thumbnail-policy.js";

// The whole response gets one image budget, including queue waits and fallbacks.
export function createImageScope(encodeImage, {
  signal, timeoutMs = 12000, maximumBytes = 16 * 1024 * 1024, imageCount = 0,
} = {}) {
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer, bytes = 0, degraded = false, congested = !!encodeImage.isBusy?.();
  let largeBatch = imageCount >= 30;
  let small = largeBatch || congested;
  return {
    get degraded() { return degraded; },
    get exhausted() { return combined.aborted || bytes >= maximumBytes; },
    get small() { return small; },
    get temporaryQualityReduction() { return congested && !largeBatch; },
    setImageCount(count) { largeBatch ||= count >= 30; small ||= largeBatch; },
    async encode(source, { copies = 1, videoId, onThumbnailSize, fallbackUrls: sourceFallbacks = [] } = {}) {
      if (combined.aborted || bytes >= maximumBytes) { degraded = true; return ""; }
      timer ||= setTimeout(() => controller.abort(new Error("Image response budget exceeded")), timeoutMs);
      timer.unref();
      try {
        congested ||= !!encodeImage.isBusy?.();
        small ||= congested;
        onThumbnailSize?.(small);
        const [primary, ...thumbnailFallbacks] = thumbnailSources(source, { videoId, small });
        const data = await encodeImage(primary, { signal: combined,
          fallbackUrls: thumbnailFallbacks.length ? thumbnailFallbacks : sourceFallbacks });
        const size = Buffer.byteLength(data || "") * copies;
        if (!data || combined.aborted) { degraded = true; return ""; }
        if (bytes + size > maximumBytes) { bytes = maximumBytes; degraded = true; return ""; }
        bytes += size;
        return data;
      } catch { degraded = true; return ""; }
    },
    close() { clearTimeout(timer); controller.abort(new Error("Image response finished")); },
  };
}
