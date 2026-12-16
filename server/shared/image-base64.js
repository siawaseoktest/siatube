import { createImageEncoder as createLocalImageEncoder } from "../image-worker/encoder.js";
import { createImageScope } from "./image-scope.js";
import { thumbnailVideoId, avatarSource } from "./thumbnail-policy.js";

export function createImageEncoder(options = {}) {
  return createLocalImageEncoder({ concurrency: 12, ...options });
}

export function imageConcurrency(encodeImage) {
  const stats = encodeImage.stats?.();
  if (encodeImage.isBusy?.()) {
    const spare = (stats?.concurrency || 12) - (stats?.active || 0);
    return Math.max(1, Math.min(4, spare));
  }
  // Fill spare slots, but let later responses queue only one image at a time.
  // Otherwise 48 admitted API requests each enqueueing 12 images exhaust a
  // bounded image queue even though those pages could take turns successfully.
  return Math.max(1, Math.min(12, (stats?.concurrency || 6) - (stats?.active || 0)));
}

const imageFields = new Set(["thumbnail", "thumbnailUrl", "icon", "iconUrl", "avatar", "banner"]);
const imageArrays = new Set(["thumbnails", "channelIcons", "images"]);

// Preserve response shapes, including legacy *Url names. The youtube mode
// retains thumbnail URLs and encodes other images.
export async function hydrateImageFields(root, encodeImage, { img = "txt", signal, timeoutMs = 12000, maximumBytes = 16 * 1024 * 1024 } = {}) {
  signal?.throwIfAborted();
  const targets = new Map();
  const seen = new WeakSet();
  function collect(object, key, videoId, avatar = false) {
    let source = object[key];
    if (typeof source !== "string" || !source) return;
    const original = source;
    if (avatar) source = avatarSource(source);
    const id = thumbnailVideoId(source, videoId);
    const targetKey = id ? `video:${id}` : source;
    if (!targets.has(targetKey)) targets.set(targetKey, { source, videoId: id, fields: [], fallbackUrls: source !== original ? [original] : [] });
    targets.get(targetKey).fields.push([object, key]);
  }
  function normalizeThumbnail(object, key) {
    const source = object[key];
    if (typeof source === "string" && source.startsWith("//")) object[key] = `https:${source}`;
  }
  function visit(node) {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    const videoId = typeof node.videoId === "string" ? node.videoId : "";
    // One selected thumbnail per video is enough; discard unused resolutions
    // before collecting downloads or allocating Base64 strings.
    if (img === "txt" && videoId && Array.isArray(node.thumbnails) && node.thumbnails.length > 1) {
      node.thumbnails = [node.thumbnails[node.thumbnails.length - 1]];
    }
    for (const [key, value] of Object.entries(node)) {
      if (img === "url" && videoId && ["thumbnail", "thumbnailUrl"].includes(key)) {
        node[key] = videoId;
      } else if (img === "youtube" && ["thumbnail", "thumbnailUrl"].includes(key)) {
        normalizeThumbnail(node, key);
      } else if (imageFields.has(key)) collect(node, key, ["thumbnail", "thumbnailUrl"].includes(key) ? videoId : undefined,
        ["icon", "iconUrl", "avatar"].includes(key));
      if (imageArrays.has(key) && Array.isArray(value)) {
        value.forEach((image, index) => {
          if (img === "url" && videoId && key === "thumbnails") {
            if (typeof image === "string") value[index] = videoId;
            else if (image && typeof image === "object") image.url = videoId;
          } else if (img === "youtube" && key === "thumbnails") {
            if (typeof image === "string") normalizeThumbnail(value, index);
            else if (image && typeof image === "object") normalizeThumbnail(image, "url");
          } else if (typeof image === "string") collect(value, index, key === "thumbnails" ? videoId : undefined, key === "channelIcons");
          else if (image && typeof image === "object") collect(image, "url", key === "thumbnails" ? videoId : undefined, key === "channelIcons");
        });
      }
      visit(value);
    }
    // Aliases are serialized again by JSON.stringify; count those image copies
    // in the response budget while still protecting against actual cycles.
    seen.delete(node);
  }
  visit(root);
  const entries = [...targets.values()];
  const imageCount = entries.filter(({ source }) => !source.startsWith("data:")).length;
  const scope = createImageScope(encodeImage, { signal, timeoutMs, maximumBytes, imageCount });
  // Use all available API download slots on an otherwise idle connection.
  // Keep the existing API/worker-wide limits and reduce fan-out under pressure.
  const concurrency = imageConcurrency(encodeImage);
  let cursor = 0;
  try {
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (cursor < entries.length) {
      signal?.throwIfAborted();
      const { source, videoId, fields, fallbackUrls } = entries[cursor++];
      let small;
      const data = await scope.encode(source, { copies: fields.length, videoId, fallbackUrls, onThumbnailSize: value => { small = value; } });
      signal?.throwIfAborted();
      for (const [object, key] of fields) {
        object[key] = data;
        if (videoId && key === "url" && data) {
          if ("width" in object) object.width = small ? 120 : 320;
          if ("height" in object) object.height = small ? 90 : 180;
        }
      }
    }
  }));
  } finally { scope.close(); }
}
