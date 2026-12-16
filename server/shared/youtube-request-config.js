export const REQUEST_CLIENTS = {
  comment: {
    clientVersion: "2.20260515.01.00",
    userAgent:
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    secChUa:
      '"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"',
    secChUaPlatform: '"Chrome OS"',
  },
  playlist: {
    clientVersion: "2.20260206.01.00",
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    secChUa:
      '"Chromium";v="121", "Google Chrome";v="121", "Not A(Brand";v="99"',
    secChUaPlatform: '"Windows"',
  },
  search: {
    clientVersion: "2.20260428.07.00",
    userAgent:
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
  },
  suggest: {
    userAgent: "Mozilla/5.0",
  },
  video: {
    clientVersion: "2.20240214.01.00",
    userAgent:
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
    headers: {
      accept: "*/*",
      "accept-encoding": "gzip, deflate, br, zstd",
      "accept-language": "ja,en;q=0.9",
      "cache-control": "no-cache",
      "device-memory": "8",
      origin: "https://www.youtube.com",
      pragma: "no-cache",
      priority: "u=1, i",
      referer: "https://www.youtube.com/",
      "sec-ch-dpr": "1",
      "sec-ch-ua": '"Not(A:Brand";v="8", "Chromium";v="144", "Google Chrome";v="144"',
      "sec-ch-ua-arch": '"x86"',
      "sec-ch-ua-bitness": '"64"',
      "sec-ch-ua-form-factors": '"Desktop"',
      "sec-ch-ua-full-version": '"144.0.7559.221"',
      "sec-ch-ua-full-version-list":
        '"Not(A:Brand";v="8.0.0.0", "Chromium";v="144.0.7559.221", "Google Chrome";v="144.0.7559.221"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-model": '""',
      "sec-ch-ua-platform": '"Chrome OS"',
      "sec-ch-ua-platform-version": '"16503.76.0"',
      "sec-ch-ua-wow64": "?0",
      "sec-ch-viewport-width": "915",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
    },
  },
};

export function createPlaylistHeaders() {
  return {
    "Content-Type": "application/json",
    "User-Agent": REQUEST_CLIENTS.playlist.userAgent,
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": "ja,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "sec-ch-ua": REQUEST_CLIENTS.playlist.secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": REQUEST_CLIENTS.playlist.secChUaPlatform,
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-User": "?1",
    "x-youtube-client-name": "1",
    "x-youtube-client-version": REQUEST_CLIENTS.playlist.clientVersion,
    Origin: "https://www.youtube.com",
    Referer: "https://www.youtube.com/",
  };
}

export function createSearchHeaders(referer) {
  return {
    "content-type": "application/json",
    "x-youtube-client-name": "1",
    "x-youtube-client-version": REQUEST_CLIENTS.search.clientVersion,
    "user-agent": REQUEST_CLIENTS.search.userAgent,
    origin: "https://www.youtube.com",
    referer,
  };
}

export function createCommentHeaders(videoId, contentLength) {
  return {
    accept: "*/*",
    origin: "https://www.youtube.com",
    referer: `https://www.youtube.com/watch?v=${videoId}`,
    "user-agent": REQUEST_CLIENTS.comment.userAgent,
    "accept-language": "ja,en;q=0.9",
    "accept-encoding": "gzip, deflate, br",
    "content-encoding": "gzip",
    "content-type": "application/json",
    "content-length": contentLength,
    "x-youtube-client-name": "1",
    "x-youtube-client-version": REQUEST_CLIENTS.comment.clientVersion,
    "x-youtube-bootstrap-logged-in": "false",
    "sec-ch-ua": REQUEST_CLIENTS.comment.secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": REQUEST_CLIENTS.comment.secChUaPlatform,
    pragma: "no-cache",
    "cache-control": "no-cache",
  };
}

export function createCommentContext() {
  return {
    client: {
      hl: "ja",
      gl: "JP",
      clientName: "WEB",
      clientVersion: REQUEST_CLIENTS.comment.clientVersion,
      platform: "DESKTOP",
    },
  };
}

export function createVideoRequestHeaders() {
  return {
    ...REQUEST_CLIENTS.video.headers,
    "user-agent": REQUEST_CLIENTS.video.userAgent,
  };
}

export function createVideoClientContext() {
  return {
    client: {
      hl: "ja",
      gl: "JP",
      clientName: "WEB",
      clientVersion: REQUEST_CLIENTS.video.clientVersion,
      ua: REQUEST_CLIENTS.video.userAgent,
    },
  };
}

export function createGoogleSuggestHeaders() {
  return {
    "User-Agent": REQUEST_CLIENTS.suggest.userAgent,
  };
}
