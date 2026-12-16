// These are telemetry/ad payloads, never API output or continuation commands.
// Keep navigation, continuation tokens, text, accessibility and player metadata.
const unused = new Set(["trackingParams", "clickTrackingParams", "loggingDirectives",
  "adTrackingParams", "impressionTrackingUrls", "adPlacements", "playerAds"]);

export function compactYoutubeResponse(root) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    for (const key of Object.keys(node)) {
      if (unused.has(key)) delete node[key];
      else if (node[key] && typeof node[key] === "object") pending.push(node[key]);
    }
  }
  return root;
}
