const EDUCATION_HOST = "https://www.youtubeeducation.com";
const WIDGET_API_SCRIPT_ID = "youtube-education-widget-api";

let widgetApiPromise = null;

function createYoutubeEducationParameters(
  parameterText,
  { autoplay = false } = {},
) {
  const normalizedParameterText = String(parameterText || "")
    .trim()
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/gi, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/^\?/, "");
  const params = new URLSearchParams(normalizedParameterText);

  params.set("enablejsapi", "1");
  params.set("controls", "1");
  params.set("playsinline", "1");
  params.set("autoplay", autoplay ? "1" : "0");
  if (!params.has("widgetid")) params.set("widgetid", "1");

  if (
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" ||
      window.location.protocol === "https:")
  ) {
    params.set("origin", window.location.origin);
    params.set("forigin", window.location.href);
  }

  return params;
}

export function createYoutubeEducationEmbedUrl(videoId, parameterText, options = {}) {
  const params = createYoutubeEducationParameters(parameterText, options);
  return `${EDUCATION_HOST}/embed/${encodeURIComponent(videoId)}?${params}`;
}

export function configureYoutubeEducationEmbedUrl(url, options = {}) {
  const parsed = new URL(url);
  parsed.search = createYoutubeEducationParameters(parsed.search, options).toString();
  return parsed.href;
}

export function ensureYoutubeEducationPlayerApi() {
  if (window.YT && typeof window.YT.Player === "function") {
    return Promise.resolve(window.YT);
  }
  if (widgetApiPromise) return widgetApiPromise;

  widgetApiPromise = new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;

    const cleanupTimers = () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
    };
    const finish = () => {
      if (settled || !window.YT || typeof window.YT.Player !== "function") {
        return false;
      }
      settled = true;
      cleanupTimers();
      resolve(window.YT);
      return true;
    };

    const previousReadyCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = (...args) => {
      if (typeof previousReadyCallback === "function") {
        try {
          previousReadyCallback(...args);
        } catch {}
      }
      finish();
    };

    pollTimer = window.setInterval(finish, 50);
    timeoutTimer = window.setTimeout(() => {
      if (finish()) return;
      settled = true;
      cleanupTimers();
      document.getElementById(WIDGET_API_SCRIPT_ID)?.remove();
      reject(new Error("IFrame Player APIの初期化がタイムアウトしました"));
    }, 5000);

    let script = document.getElementById(WIDGET_API_SCRIPT_ID);
    if (!script) {
      script = document.createElement("script");
      script.id = WIDGET_API_SCRIPT_ID;
      script.src = "https://www.youtube.com/iframe_api";
      document.head.appendChild(script);
    }
    finish();
  }).catch((error) => {
    widgetApiPromise = null;
    throw error;
  });

  return widgetApiPromise;
}
