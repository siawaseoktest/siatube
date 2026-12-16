const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;

export function thumbnailVideoId(source, videoId) {
  if (typeof source !== "string" || source.startsWith("data:")) return "";
  if (videoIdPattern.test(videoId || "")) return videoId;
  try {
    const url = new URL(source.startsWith("//") ? `https:${source}` : source);
    if (url.hostname !== "img.youtube.com" && !/^(?:i\d*|img)\.ytimg\.com$/.test(url.hostname)) return "";
    return url.pathname.match(/^\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//)?.[1] || "";
  } catch { return ""; }
}

export function thumbnailSources(source, { videoId, small = false } = {}) {
  const id = thumbnailVideoId(source, videoId);
  if (!id) return [source];
  const size = small ? "default" : "mqdefault";
  return [`https://img.youtube.com/vi_webp/${id}/${size}.webp`,
    `https://img.youtube.com/vi/${id}/${size}.jpg`];
}

// Profile images can appear hundreds of times in compatibility response fields.
// Ask the original CDN to resize; keep unknown URL formats unchanged.
export function avatarSource(source) {
  try {
    const url = new URL(source.startsWith("//") ? `https:${source}` : source);
    if (!["ggpht.com", "googleusercontent.com"].some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return source;
    const match = url.pathname.match(/=s(\d+)(?=-|$)/);
    if (!match || Number(match[1]) <= 96) return source;
    url.pathname = url.pathname.replace(/=s\d+(?=-|$)/, "=s96");
    return url.href;
  } catch { return source; }
}
