import { createApiResponseCache } from "../shared/api-response-cache.js";
import express from "express";
import fetch from "node-fetch";
import https from "https";
import { withRequestLimits } from "../shared/request-limits.js";
import { imageModeMiddleware } from "../shared/image-mode.js";
import { createImageEncoder, hydrateImageFields } from "../shared/image-base64.js";
import {
  REQUEST_CLIENTS,
  createPlaylistHeaders,
} from "../shared/youtube-request-config.js";
import { isRawResponseRequested } from "../shared/raw-response.js";
import {
  mapWithConcurrency,
  normalizePlaylistIds,
} from "./resource-limits.js";
import {
  getContinuationPlaylistEntries,
  getInitialPlaylistEntries,
  getTokenFromPlaylistEntries,
  parsePlaylistMetadata,
  parsePlaylistVideoEntry,
} from "./response-parser.js";

const app = express.Router();
const apiResponseCache = createApiResponseCache();
app.use("/api/playlist", apiResponseCache);


// エンドポイント
const YT_API = "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false";

// Client Version (debug_rd.jsonから取得した最新版)

const LIMITS = Object.freeze({
  activeRequests: 4,
  playlistIds: 32,
  playlistsPerRequest: 2,
  thumbnailsPerPlaylist: 4,
  videosPerPage: 500,
  requestMs: 120000,
  upstreamMs: 15000,
  thumbnailMs: 6000,
  jsonBytes: 8 * 1024 * 1024,
  htmlBytes: 16 * 1024 * 1024,
  thumbnailBytes: 256 * 1024,
  totalJsonBytes: 16 * 1024 * 1024,
  retainedThumbnailBytes: 16 * 1024 * 1024,
});

// メモリリーク対策: 通信エージェント
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 32,
  maxTotalSockets: 32,
  maxFreeSockets: 8,
  timeout: 30000,
});

// ヘッダー設定
const headers = createPlaylistHeaders();

// Keep the deadline active through body consumption, not just response headers.
async function fetchBody(url, options, mode, maximumBytes, timeoutMs, signal, context) {
  const controller = new AbortController();
  const fetchSignal = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(
    Object.assign(new Error("Upstream timed out"), { statusCode: 504 })
  ), timeoutMs);
  timer.unref();
  let response;
  try {
    fetchSignal.throwIfAborted();
    const requestOptions = {
      ...options,
      agent: httpsAgent,
      signal: fetchSignal,
      size: maximumBytes,
    };
    response = await fetch(url, requestOptions);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (mode === "json") {
      const text = await response.text();
      const bytes = Buffer.byteLength(text);
      if (context.jsonBytes + bytes > LIMITS.totalJsonBytes) {
        throw Object.assign(new Error("Combined upstream playlist data is too large"), { statusCode: 502 });
      }
      context.jsonBytes += bytes;
      return JSON.parse(text);
    }
    return await response[mode]();
  } catch (error) {
    if (fetchSignal.aborted) throw fetchSignal.reason;
    if (error.type === "max-size") error.statusCode = 502;
    throw error;
  } finally {
    clearTimeout(timer);
    // Non-success bodies must be disposed of as well as successfully read ones.
    if (response?.body?.destroy) response.body.destroy();
    else if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    controller.abort();
  }
}

// ==================================================
// ヘルパー関数
// ==================================================

// テキスト抽出 (runs配列 または simpleText)
function extractTitle(t) {
  if (!t) return null;
  if (t.simpleText) return t.simpleText;
  if (Array.isArray(t.runs)) return t.runs.map((r) => r.text).join("");
  if (t.text) return t.text; // 古い形式への備え
  return null;
}

// 時間表記パース
function parsePublishedToSeconds(publishedStr, durationStr) {
  if (!publishedStr) {
    if (durationStr === "配信予定") return -1;
    return 0;
  }

  const cleanStr = publishedStr.replace(" に配信済み", "").trim();
  const regex = /(\d+)\s*(秒|分|時間|日|週間|か?月|年)前/;
  const match = cleanStr.match(regex);

  if (match) {
    const num = parseInt(match[1], 10);
    const unit = match[2];
    let multiplier = 1;

    switch (unit) {
      case "秒": multiplier = 1; break;
      case "分": multiplier = 60; break;
      case "時間": multiplier = 3600; break;
      case "日": multiplier = 86400; break;
      case "週間": multiplier = 604800; break;
      case "か":
      case "か月":
      case "月": multiplier = 2592000; break;
      case "年": multiplier = 31536000; break;
    }
    return num * multiplier;
  }
  return 9999999999;
}

const encodePlaylistImage = createImageEncoder({
  concurrency: LIMITS.thumbnailsPerPlaylist * 2,
  timeoutMs: LIMITS.thumbnailMs,
  maximumBytes: LIMITS.thumbnailBytes,
});

// Metadata for every requested list is collected before conversion so the
// 30-image threshold applies to the complete HTTP response, including merges.
function thumbnailUrl(videoId) {
  return videoId ? `https://i.ytimg.com/vi_webp/${videoId}/default.webp` : null;
}
async function hydratePlaylistImages(response, context, signal) {
  await hydrateImageFields(response, encodePlaylistImage, {
    img: context.img, signal, maximumBytes: LIMITS.retainedThumbnailBytes,
  });
  if (context.img === "txt") for (const item of response.items || []) item.thumbnail ||= null;
  return response;
}

// ==================================================
// データ取得ロジック
// ==================================================

// ytInitialData 抽出（RD用） - 改良版
async function extractInitialData(url, raw, signal) {
    const html = await fetchBody(url, { headers }, "text", LIMITS.htmlBytes, LIMITS.upstreamMs, signal);

    if (raw) return html;

    // 1. 変数定義を探す
    const marker = "var ytInitialData =";
    const idx = html.indexOf(marker);
    if (idx === -1) throw new Error("ytInitialData not found");

    // 2. JSONの開始位置 ({) を特定
    const start = html.indexOf("{", idx);
    if (start === -1) throw new Error("JSON start not found");

    // 3. JSONの終了位置を探す
    // 単純な `indexOf("};")` だとJSON内部の文字列にマッチしてしまう可能性があるため、
    // 次の `<script` タグの手前までを取得し、末尾の `;` を取り除くアプローチをとる
    // もしくは、バランスをとるライブラリを使うのが正解だが、ここでは簡易的に
    // "}; var" や "}; <" など、文の区切りになりそうな場所を探す

    // ひとまず、scriptタグの終わりを探すのが最も安全
    let endScript = html.indexOf("</script>", start);
    if (endScript === -1) endScript = html.length;

    // 変数定義の行末（セミコロン）を探す。後ろから探索する
    const scriptContent = html.slice(start, endScript);
    // 末尾の空白とセミコロンを除去してパースを試みる
    let jsonStr = scriptContent.trim();
    if (jsonStr.endsWith(";")) {
        jsonStr = jsonStr.slice(0, -1);
    }

    // パース
    try {
      return JSON.parse(jsonStr);
    } catch (e) {
      // 失敗した場合、従来の "};" 探索で再トライ
      const fallbackEnd = html.indexOf("};", start);
      if (fallbackEnd !== -1) {
          const fallbackJson = html.slice(start, fallbackEnd + 1);
          return JSON.parse(fallbackJson);
      }
      throw e;
    }

}

// ==================================================
// プレイリスト処理
// ==================================================

// RD (ミックス) プレイリスト
async function handleRDPlaylist(listId, videoId, raw, context, signal) {
  const url = `https://www.youtube.com/watch?v=${videoId}&list=${listId}`;
  const data = await extractInitialData(url, raw, signal);

  if (raw) return data;

  // RDリストは twoColumnWatchNextResults -> playlist -> playlist にある
  const playlistObj = data.contents?.twoColumnWatchNextResults?.playlist?.playlist;
  if (!playlistObj) throw new Error("RD playlist object not found in response");

  const rawItems = playlistObj.contents || [];
  if (rawItems.length > LIMITS.videosPerPage) {
    throw Object.assign(new Error("Upstream playlist page is too large"), { statusCode: 502 });
  }

  const items = rawItems.map(entry => {
        // 現在再生中の動画などは playlistPanelVideoRenderer
        const v = entry.playlistPanelVideoRenderer;
        if (!v) return null;

        const vid = v.videoId;
        const thumbnail = thumbnailUrl(vid);

        return {
          videoId: vid,
          title: extractTitle(v.title),
          // RDリストでは lengthText がある場合が多い
          duration: extractTitle(v.lengthText),
          author: extractTitle(v.longBylineText) || "YouTube",
          channelId: null, // RDリスト画面からは取得しにくい場合がある
          views: null, // RDリスト画面には表示されないことが多い
          published: null,
          thumbnail,
        };
      }).filter(Boolean);

  const title = extractTitle(playlistObj.title) || "ミックスリスト";

  // 概要文
  let descRaw = null;
  if (playlistObj.description) {
      descRaw = extractTitle(playlistObj.description);
  }

  return {
    img: context.img,
    playlistId: listId,
    title,
    author: "YouTube",
    description: descRaw || "Mixes are playlists automatically created by YouTube",
    totalItems: `${items.length} 本`,
    views: null,
    url,
    thumbnail: null,
    lastUpdated: null,
    items,
    nextToken: null, // RDリストは基本的にHTML一発で取得（無限スクロールの場合は別途対応必要だが通常は固定長）
  };
}

// 通常プレイリスト
async function handleNormalPlaylist(listId, token, raw, context, signal) {
  const body = {
    context: {
      client: {
        hl: "ja",
        gl: "JP",
        clientName: "WEB",
        clientVersion: REQUEST_CLIENTS.playlist.clientVersion,
        originalUrl: `https://www.youtube.com/playlist?list=${listId}`,
      },
    },
  };

  if (token) body.continuation = token;
  else body.browseId = "VL" + listId;

  const json = await fetchBody(YT_API, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, "json", LIMITS.jsonBytes, LIMITS.upstreamMs, signal, context);

  if (raw) return json;

  const playlistMetadata = parsePlaylistMetadata(json);
  const firstPageItems = getInitialPlaylistEntries(json);
  const continuationItems = getContinuationPlaylistEntries(json);
  if (firstPageItems.length + continuationItems.length > LIMITS.videosPerPage) {
    throw Object.assign(new Error("Upstream playlist page is too large"), { statusCode: 502 });
  }

  // Uploads arrive newest first. Limit each channel before merging or fetching images.
  const items = [];
  for (const entry of [...firstPageItems, ...continuationItems]) {
    const video = parsePlaylistVideoEntry(entry);
    if (!video) continue;
    items.push({ ...video, thumbnail: thumbnailUrl(video.videoId) });
    if (items.length === context.perChannel) break;
  }

  // 次ページのトークン
  const nextToken =
    getTokenFromPlaylistEntries(continuationItems) ||
    getTokenFromPlaylistEntries(firstPageItems) ||
    "";

  return {
    img: context.img,
    playlistId: listId,
    title: playlistMetadata.title,
    author: playlistMetadata.author,
    description: playlistMetadata.description,
    responseItems: `${items.length}`,
    totalItems: context.perChannel ? String(items.length) : playlistMetadata.totalItems,
    url: `https://www.youtube.com/playlist?list=${listId}`,
    lastUpdated: playlistMetadata.lastUpdated,
    views: playlistMetadata.views,
    items,
    nextToken: context.perChannel ? null : nextToken,
  };
}

// ==================================================
// ルート設定
// ==================================================

app.get(["/api/playlist/:id"], imageModeMiddleware, withRequestLimits(async (req, res) => {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, res.locals.requestSignal]);
  const context = { img: res.locals.img, jsonBytes: 0 };
  let rawParams = req.params.id;

  let token = req.query.token || null;
  let videoId = req.query.v || null;
  const raw = isRawResponseRequested(req.query.raw);

  try {
    // パラメータ解析 (既存ロジック維持)
    let decodedString = rawParams;
    try {
        const decoded = decodeURIComponent(rawParams);
        if (decoded !== rawParams) decodedString = decoded;
    } catch (e) {
        decodedString = rawParams;
    }

    let idString = decodedString;
    let paramStrings = [];

    if (decodedString.includes("==p==")) {
        const parts = decodedString.split("==p==");
        idString = parts[0];
        paramStrings = parts.slice(1);
    } else if (decodedString.includes("&")) {
        const parts = decodedString.split("&");
        idString = parts[0];
        paramStrings = parts.slice(1);
    }

    paramStrings.forEach(str => {
        let key, val;
        if (str.includes("==i==")) {
            [key, val] = str.split("==i==");
        } else if (str.includes("=")) {
            [key, val] = str.split("=");
        }

        if (key && val) {
            if (key === 'token') token = val;
            if (key === 'v') videoId = val;
        }
    });

    const targetIds = normalizePlaylistIds(idString, LIMITS.playlistIds);
    const multipleIdsRequested = idString.includes("====");

    const limit = req.query.perChannel;
    if (limit !== undefined) {
      if (typeof limit !== "string" || !/^(?:[1-9]|[12]\d|30)$/.test(limit) ||
          token || raw || !targetIds.every(id => id.startsWith("UU"))) {
        return res.status(400).json({ error: "perChannel requires 1-30 and initial upload playlists" });
      }
      context.perChannel = Number(limit);
    }

    // RD (ミックス) リストの場合
    if (targetIds[0].startsWith("RD")) {
      if (!videoId)
        throw new Error("RD プレイリストには v パラメータが必要です");
      const result = await handleRDPlaylist(targetIds[0], videoId, raw, context, signal);
      return raw ? res.type("html").send(result) : res.json(await hydratePlaylistImages(result, context, signal));
    }

    // 通常プレイリストの場合 (並列取得)
    const results = await mapWithConcurrency(
      targetIds, LIMITS.playlistsPerRequest,
      (listId, _index, signal) => handleNormalPlaylist(listId, token, raw, context, signal),
      signal
    );

    if (raw) {
      return res.json(multipleIdsRequested ? results : results[0]);
    }

    if (!multipleIdsRequested) {
      return res.json(await hydratePlaylistImages(results[0], context, signal));
    }

    // 複数ID指定時のマージ処理
    let allItems = results.flatMap((res) => res.items);

    const itemsWithSortKey = allItems.map((item) => {
      const secondsAgo = parsePublishedToSeconds(item.published, item.duration);
      return {
        ...item,
        _sortSeconds: secondsAgo,
      };
    });

    itemsWithSortKey.sort((a, b) => a._sortSeconds - b._sortSeconds);

    const finalItems = itemsWithSortKey.map((item) => {
      const { _sortSeconds, ...originalItem } = item;
      return originalItem;
    });

    const mergedResponse = {
      img: context.img,
      playlistId: targetIds.join(","),
      title: "",
      author: "Multiple Channels",
      description: "Merged Playlist",
      responseItems: `${finalItems.length}`,
      totalItems: `${finalItems.length} 本`,
      url: "",
      lastUpdated: new Date().toISOString(),
      views: null,
      items: finalItems,
      nextToken: null,
    };

    return res.json(await hydratePlaylistImages(mergedResponse, context, signal));
  } catch (err) {
    const error = signal.aborted ? signal.reason : err;
    controller.abort(error);
    if (res.destroyed || res.writableEnded) return;
    const statusCode = error.statusCode || 500;
    if (statusCode >= 500) console.error("[/playlist] Error:", error.message);
    res.status(statusCode).json({ error: statusCode >= 500 ? "Playlist unavailable" : error.message });
  }
}, { maximumActive: LIMITS.activeRequests, timeoutMs: LIMITS.requestMs }));
export default app;
