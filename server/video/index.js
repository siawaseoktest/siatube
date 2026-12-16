import express from "express";
import { withRequestLimits } from "../shared/request-limits.js";
import { createImageScope } from "../shared/image-scope.js";
import { VideoUpstreamPool } from "../image-worker/upstream-pool.js";
import { Agent as UndiciAgent, fetch as undiciFetch } from "undici";
import {
  createVideoClientContext,
  createVideoRequestHeaders,
} from "../shared/youtube-request-config.js";
import { isRawResponseRequested } from "../shared/raw-response.js";
import { createImageEncoder, imageConcurrency } from "../shared/image-base64.js";
import { thumbnailModeMiddleware, setRelatedThumbnailIds } from "./thumbnail-mode.js";
import {
  createResponseCacheMiddleware,
  ResponseCacheStore,
} from "./response-cache.js";
import {
  extractCommentToken,
  getTextFromRuns,
  parseRawItems,
  safeGet,
} from "./youtube-response-parser.js";

/**
 * Expressアプリケーションの初期化
 */
const app = express.Router();
const YOUTUBE_BASE_URL = "https://www.youtube.com/watch?v=";
const YOUTUBE_API_URL = "https://www.youtube.com/youtubei/v1/next";

/**
 * YouTube watchページから取得したInnertube APIキーです。
 * 起動時の環境変数は、最初のwatchページ取得までのフォールバックとしてのみ使用します。
 */
let innertubeApiKey = process.env.INNERTUBE_API_KEY || "";

/**
 * YouTubeへのリクエストで使用するヘッダー設定
 * ※ Node.jsのfetchでエラーになる疑似ヘッダ(:authority等)は除外しています
 */
const REQUEST_HEADERS = createVideoRequestHeaders();

// Keep-Alive 用の undici.Agent
const parsePositiveInteger = (value, fallback, maximum) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
};

const DEFAULT_UPSTREAM_CONCURRENCY = 32;
const UPSTREAM_CONCURRENCY = parsePositiveInteger(
  process.env.VIDEO_UPSTREAM_CONCURRENCY,
  DEFAULT_UPSTREAM_CONCURRENCY,
  256
);

const undiciAgent = new UndiciAgent({
  connections: UPSTREAM_CONCURRENCY,
  keepAliveTimeout: 6000,
});
// Admission is queued by withRequestLimits; local fallback must also wait.
const videoUpstream = new VideoUpstreamPool({ maximumQueued: null });

const THUMBNAIL_CONCURRENCY = parsePositiveInteger(
  process.env.VIDEO_THUMBNAIL_CONCURRENCY,
  Math.min(32, UPSTREAM_CONCURRENCY),
  128
);
const MAX_THUMBNAILS_TO_FETCH = 100;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;

const isValidYoutubeVideoId = (id) =>
  typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);

// ==========================================
// レスポンスキャッシュ
// ==========================================

const responseCacheStore = new ResponseCacheStore(
  Math.max(
    16 * 1024 * 1024,
    Number(process.env.VIDEO_CACHE_MAX_BYTES) || 64 * 1024 * 1024
  ),
  Math.max(
    60 * 1000,
    Number(process.env.VIDEO_CACHE_TTL_MS) || 2 * 60 * 60 * 1000
  )
);
const videoResponseCacheMiddleware = createResponseCacheMiddleware(
  responseCacheStore
);


/**
 * watchページに埋め込まれた最新のInnertube APIキーを、
 * 現在のプロセス内で更新します。
 */
const updateInnertubeApiKeyFromHtml = (html) => {
  const match = html.match(
    /"INNERTUBE_API_KEY"\s*:\s*"([A-Za-z0-9_-]+)"/
  );

  const apiKey = match?.[1];

  if (!apiKey) {
    return false;
  }

  innertubeApiKey = apiKey;

  return true;
};

/**
 * YouTube watchページを取得
 */
const fetchWatchPage = async (videoId, requestHeaders, signal, raw = false) => {
  const targetUrl =
    `${YOUTUBE_BASE_URL}${encodeURIComponent(videoId)}&hl=ja&vl=ja`;

  const options = { headers: requestHeaders, signal, timeoutMs: REQUEST_TIMEOUT_MS, transform: raw ? "raw" : "watch", service: "video" };
  const result = await videoUpstream.request(targetUrl, options);
  const response = { status: result.status, ok: result.status >= 200 && result.status < 300,
    headers: new Headers(result.contentType ? { "content-type": result.contentType } : {}) };
  if (response.ok && result.apiKey) { innertubeApiKey = result.apiKey }
  else if (response.ok && raw) updateInnertubeApiKeyFromHtml(result.body);
  return { response, html: result.body, initialData: result.data };
};


const encodeVideoImage = createImageEncoder({
  concurrency: Math.min(12, THUMBNAIL_CONCURRENCY),
  timeoutMs: REQUEST_TIMEOUT_MS,
  maximumBytes: MAX_THUMBNAIL_BYTES,
  fetchImage: (url, options) => undiciFetch(url, {
    ...options,
    dispatcher: undiciAgent,
    headers: {
      ...options.headers,
      Referer: "https://www.youtube.com/",
      "User-Agent": REQUEST_HEADERS["user-agent"] || "Mozilla/5.0",
    },
  }),
});
const fetchImageAsBase64 = async (url, scope) => (await scope.encode(url, { copies: 2 })) || null;

/**
 * 関連動画サムネイルを処理
 */
const processRelatedVideoThumbnails = async (relatedVideos, mode, cacheState) => {
  if (mode === "youtube") return;
  if (mode === "url") {
    setRelatedThumbnailIds(relatedVideos);
    return;
  }
  const thumbnailsToProcess = relatedVideos.slice(
    0,
    MAX_THUMBNAILS_TO_FETCH
  );

  cacheState.imageScope.setImageCount(new Set(thumbnailsToProcess.map(v => v.videoId || v.thumbnail)).size);

  // 固定数のワーカーが次の画像を逐次取得する。バッチ方式と違い、
  // 遅い1件が残っていても空いた接続ですぐ次の画像を処理できる。
  let nextIndex = 0;
  const workerCount = Math.min(
    imageConcurrency(encodeVideoImage),
    thumbnailsToProcess.length
  );

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < thumbnailsToProcess.length) {
        if (cacheState.imageScope.exhausted) { cacheState.skipResponseCache = true; return; }
        const rv = thumbnailsToProcess[nextIndex++];
        const source = isValidYoutubeVideoId(rv.videoId)
          ? `https://img.youtube.com/vi_webp/${rv.videoId}/mqdefault.webp` : rv.thumbnail;
        const b64 = await fetchImageAsBase64(source, cacheState.imageScope);

        if (!b64) cacheState.skipResponseCache = true;
        if (b64) {
          if (
            Array.isArray(rv.thumbnails) &&
            rv.thumbnails.length > 0
          ) {
            rv.thumbnails[0].url = b64;
          } else {
            rv.thumbnails = [{ url: b64 }];
          }

          rv.thumbnail = b64;
        }
      }
    })
  );
};

/**
 * APIリクエスト時に送信するクライアントコンテキスト
 */
const CLIENT_CONTEXT = createVideoClientContext();

// ==========================================
// ユーティリティ関数
// ==========================================

/**
 * continuation API取得
 */
const fetchContinuationData = async (
  token,
  raw = false,
  requestHeaders = REQUEST_HEADERS,
  signal
) => {
  if (!token) {
    return null;
  }

  if (!innertubeApiKey) {
    return null;
  }

  const targetApiUrl =
    `${YOUTUBE_API_URL}?key=${encodeURIComponent(
      innertubeApiKey
    )}&hl=ja&vl=ja`;

  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const apiOptions = {
      method: "POST", headers: { ...requestHeaders, "content-type": "application/json" },
      body: JSON.stringify({ context: CLIENT_CONTEXT, continuation: token }),
      signal: AbortSignal.any([signal, controller.signal].filter(Boolean)),
      timeoutMs: REQUEST_TIMEOUT_MS, transform: raw ? "raw" : "json-compact",
      service: "video",
    };
    const apiResponse = await videoUpstream.request(targetApiUrl, apiOptions);

    if (raw) {
      return {
        status: apiResponse.status,
        contentType:
          apiResponse.contentType,
        body: apiResponse.body,
      };
    }

    if (apiResponse.status < 200 || apiResponse.status >= 300) {
      return {
        status: apiResponse.status,
        items: [],
      };
    }

    const json = apiResponse.data;

    const endpoint =
      json.onResponseReceivedEndpoints?.[0];

    const continuationItems =
      endpoint?.appendContinuationItemsAction
        ?.continuationItems;

    if (!continuationItems) {
      return null;
    }

    return {
      status: apiResponse.status,
      targetId:
        endpoint?.appendContinuationItemsAction
          ?.targetId,
      items: parseRawItems(continuationItems),
    };
  } catch {
    if (signal?.aborted) throw signal.reason;
    return null;
  } finally {
    clearTimeout(timeout);
  }
};

// ==========================================
// API ルーティング
// ==========================================

/**
 * 動画詳細および関連動画を取得するエンドポイント
 *
 * レスポンス全キャッシュ適用
 */
app.get(
  ["/api/video/:id"],
  thumbnailModeMiddleware,
  videoResponseCacheMiddleware,
  withRequestLimits(async (req, res) => {
    const thumbnailMode = res.locals.thumbnailMode;
    let rawVideoId = req.params.id;

    try {
      rawVideoId = decodeURIComponent(rawVideoId);
    } catch {
      // デコード失敗時はそのまま
    }

    let videoId = rawVideoId;

    let continuationToken = req.query.token;
    let depth = null;

    const raw = isRawResponseRequested(
      req.query.raw
    );

    const checkParam = (key, val) => {
      if (key === "token") {
        continuationToken = val;
      }

      if (key === "depth") {
        depth = val;
      }
    };

    // ==========================================
    // ====形式パラメータ
    // ==========================================

    if (videoId.includes("====")) {
      const parts = videoId.split("====");

      videoId = parts[0];

      const paramsString = parts[1];

      if (paramsString) {
        const pairs =
          paramsString.split("==p==");

        pairs.forEach((pair) => {
          const [key, val] =
            pair.split("==i==");

          checkParam(key, val);
        });
      }
    }

    // ==========================================
    // &形式パラメータ
    // ==========================================

    else if (videoId.includes("&")) {
      const parts = videoId.split("&");

      videoId = parts[0];

      for (
        let i = 1;
        i < parts.length;
        i++
      ) {
        const part = parts[i];

        if (part.includes("==i==")) {
          const [key, val] =
            part.split("==i==");

          checkParam(key, val);
        } else if (part.includes("=")) {
          const [key, val] =
            part.split("=");

          checkParam(key, val);
        }
      }
    }

    // ==========================================
    // ==p==形式パラメータ
    // ==========================================

    else if (videoId.includes("==p==")) {
      const parts =
        videoId.split("==p==");

      videoId = parts[0];

      for (
        let i = 1;
        i < parts.length;
        i++
      ) {
        if (
          parts[i].includes("==i==")
        ) {
          const [key, val] =
            parts[i].split("==i==");

          checkParam(key, val);
        }
      }
    }

    if (!videoId) {
      return res.status(400).json({
        error: "Missing video ID parameter",
      });
    }

    const requestSignal = res.locals.requestSignal;
    const imageScope = createImageScope(encodeVideoImage, { signal: requestSignal });
    res.locals.imageScope = imageScope;
    try {
      const requestHeaders =
        REQUEST_HEADERS;

      // ==========================================
      // continuation取得
      // ==========================================

      if (continuationToken) {
        if (
          !innertubeApiKey &&
          isValidYoutubeVideoId(videoId)
        ) {
          await fetchWatchPage(
            videoId,
            requestHeaders,
            requestSignal
          );
        }

        const result =
          await fetchContinuationData(
            continuationToken,
            raw,
            requestHeaders,
            requestSignal
          );

        // raw response
        if (raw) {
          if (!result) {
            return res.status(502).json({
              error:
                "Failed to fetch raw response",
            });
          }

          if (result.contentType) {
            res.set(
              "Content-Type",
              result.contentType
            );
          }

          return res
            .status(result.status)
            .send(result.body);
        }

        const relatedVideosCompat =
          result?.items
            ?.map((item) => {
              if (
                item.type ===
                "continuation"
              ) {
                return null;
              }

              let rvId = item.videoId;

              if (
                rvId &&
                rvId.length !== 11 &&
                rvId.startsWith("RD") &&
                isValidYoutubeVideoId(
                  videoId
                )
              ) {
                rvId = videoId;
              }

              return {
                type: item.playlistId
                  ? "playlist"
                  : "video",

                videoId: rvId,

                title: item.title,

                channelName:
                  item.channel?.name ||
                  "",

                viewCountText:
                  item.stats?.views ||
                  "",

                publishedTimeText:
                  item.stats
                    ?.publishedTime ||
                  "",

                duration:
                  item.badge?.text ||
                  null,

                badge: null,

                thumbnails:
                  item.thumbnails
                    ?.static || [],

                thumbnail:
                  item.thumbnails
                    ?.static?.[0]?.url ||
                  null,

                channelAvatar:
                  item.channel
                    ?.avatar || "",

                playlistId:
                  item.playlistId,
              };
            })
            .filter(Boolean) || [];

        const nextToken =
          result?.items?.find(
            (i) =>
              i.type ===
              "continuation"
          )?.token || null;

        try {
          await processRelatedVideoThumbnails(
            relatedVideosCompat, thumbnailMode, res.locals
          );
        } catch {
          // サムネイル失敗は本体処理を止めない
        }

        if (imageScope.temporaryQualityReduction) res.locals.skipResponseCache = true;
        return res.json({
          id: videoId,

          title: "",

          "Related-videos": {
            relatedCount:
              relatedVideosCompat.length,

            nextContinuationToken:
              nextToken,

            relatedVideos:
              relatedVideosCompat,
          },
        });
      }

      // ==========================================
      // watchページ取得
      // ==========================================

      const {
        response,
        html,
        initialData,
      } = await fetchWatchPage(
        videoId,
        requestHeaders,
        requestSignal,
        raw
      );

      // raw response
      if (raw) {
        const contentType =
          response.headers.get(
            "content-type"
          );

        if (contentType) {
          res.set(
            "Content-Type",
            contentType
          );
        }

        return res
          .status(response.status)
          .send(html);
      }

      // ==========================================
      // YouTubeエラー
      // ==========================================

      if (!response.ok) {
        return res.json({
          id: videoId,

          unavailable: true,

          reason:
            `Service unavailable (Status ${response.status})`,

          "Related-videos": {
            relatedVideos: [],
          },
        });
      }

      // ==========================================
      // ytInitialData抽出
      // ==========================================

      if (!initialData) {
        return res.json({
          id: videoId,

          unavailable: true,

          reason:
            "Failed to extract data",

          "Related-videos": {
            relatedVideos: [],
          },
        });
      }

      try {
        const rawData = initialData;

        const mainThumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

        const commentToken =
          extractCommentToken(
            rawData
          );

        const twoColumnResults =
          rawData.contents
            ?.twoColumnWatchNextResults
            ?.results
            ?.results;

        const secondarySection =
          rawData.contents
            ?.twoColumnWatchNextResults
            ?.secondaryResults
            ?.secondaryResults;

        let relatedVideos = [];
        let nextContinuationToken =
          null;
        let relatedThumbnailsPromise = Promise.resolve();

        // ==========================================
        // 関連動画
        // ==========================================

        if (secondarySection) {
          const rawResults =
            secondarySection.results;

          let parsedResults =
            parseRawItems(
              rawResults
            );

          // depth=2
          if (depth == "2") {
            const continuationItem =
              parsedResults.find(
                (item) =>
                  item.type ===
                  "continuation"
              );

            if (
              continuationItem &&
              continuationItem.token
            ) {
              const extraData =
                await fetchContinuationData(
                  continuationItem.token,
                  false,
                  requestHeaders,
                  requestSignal
                );

              if (
                extraData &&
                extraData.items.length > 0
              ) {
                const resultsWithoutContinuation =
                  parsedResults.filter(
                    (item) =>
                      item.type !==
                      "continuation"
                  );

                parsedResults = [
                  ...resultsWithoutContinuation,
                  ...extraData.items,
                ];
              }
            }
          }

          relatedVideos =
            parsedResults
              .map((item) => {
                if (
                  item.type ===
                  "continuation"
                ) {
                  nextContinuationToken =
                    item.token;

                  return null;
                }

                let rvId =
                  item.videoId;

                if (
                  rvId &&
                  rvId.length !== 11 &&
                  rvId.startsWith("RD") &&
                  isValidYoutubeVideoId(
                    videoId
                  )
                ) {
                  rvId = videoId;
                }

                return {
                  type: item.playlistId
                    ? "playlist"
                    : "video",

                  videoId: rvId,

                  title: item.title,

                  channelName:
                    item.channel
                      ?.name || "",

                  viewCountText:
                    item.stats
                      ?.views || "",

                  publishedTimeText:
                    item.stats
                      ?.publishedTime ||
                    "",

                  duration:
                    item.badge?.text ||
                    null,

                  badge: null,

                  thumbnails:
                    item.thumbnails
                      ?.static || [],

                  thumbnail:
                    item.thumbnails
                      ?.static?.[0]?.url ||
                    null,

                  channelAvatar:
                    item.channel
                      ?.avatar || "",

                  playlistId:
                    item.playlistId,

                  overlayIcon:
                    item.badge?.icon,
                };
              })
              .filter(Boolean);

        }

        // Count the full result before starting any thumbnail (including main).
        imageScope.setImageCount(new Set([videoId, ...relatedVideos.slice(0, MAX_THUMBNAILS_TO_FETCH)
          .map(v => v.videoId || v.thumbnail)].filter(Boolean)).size);
        const mainThumbnailPromise = thumbnailMode === "url"
          ? Promise.resolve(videoId)
          : thumbnailMode === "youtube"
          ? Promise.resolve(mainThumbnailUrl)
          : isValidYoutubeVideoId(videoId)
          ? fetchImageAsBase64(mainThumbnailUrl, imageScope).then(thumbnail => {
              if (!thumbnail) res.locals.skipResponseCache = true;
              return thumbnail || mainThumbnailUrl;
            })
          : Promise.resolve(mainThumbnailUrl);
        relatedThumbnailsPromise = processRelatedVideoThumbnails(relatedVideos, thumbnailMode, res.locals)
          .catch(() => { res.locals.skipResponseCache = true; });

        // ==========================================
        // メイン動画情報
        // ==========================================

        const primaryInfoRenderer =
          twoColumnResults
            ?.contents?.find(
              (c) =>
                c.videoPrimaryInfoRenderer
            )
            ?.videoPrimaryInfoRenderer;

        const secondaryInfoRenderer =
          twoColumnResults
            ?.contents?.find(
              (c) =>
                c.videoSecondaryInfoRenderer
            )
            ?.videoSecondaryInfoRenderer;

        if (
          !primaryInfoRenderer ||
          !secondaryInfoRenderer
        ) {
          return res.json({
            id: videoId,

            unavailable: true,

            reason:
              "Video details not found",

            "Related-videos": {
              relatedVideos: [],
            },
          });
        }

        // ==========================================
        // タイトル・再生数
        // ==========================================

        const title =
          getTextFromRuns(
            primaryInfoRenderer
              ?.title?.runs
          ) || "";

        const shortViews =
          primaryInfoRenderer
            ?.viewCount
            ?.videoViewCountRenderer
            ?.shortViewCount
            ?.simpleText || "";

        const originalViews =
          primaryInfoRenderer
            ?.viewCount
            ?.videoViewCountRenderer
            ?.viewCount
            ?.simpleText || "";

        const viewCountStr =
          shortViews ||
          originalViews ||
          "";

        const relativeDate =
          primaryInfoRenderer
            ?.relativeDateText
            ?.simpleText || "";

        const fullDate =
          primaryInfoRenderer
            ?.dateText
            ?.simpleText || "";

        // ==========================================
        // 高評価
        // ==========================================

        const likeButtonTitle =
          safeGet(() => {
            const topLevelButtons =
              primaryInfoRenderer
                ?.videoActions
                ?.menuRenderer
                ?.topLevelButtons;

            return topLevelButtons
              ?.find(
                (b) =>
                  b.segmentedLikeDislikeButtonViewModel
              )
              ?.segmentedLikeDislikeButtonViewModel
              ?.likeButtonViewModel
              ?.likeButtonViewModel
              ?.toggleButtonViewModel
              ?.toggleButtonViewModel
              ?.defaultButtonViewModel
              ?.buttonViewModel
              ?.title;
          }) || "";

        // ==========================================
        // チャンネル情報
        // ==========================================

        const ownerRenderer =
          secondaryInfoRenderer
            ?.owner
            ?.videoOwnerRenderer;

        const channelId =
          ownerRenderer
            ?.title
            ?.runs?.[0]
            ?.navigationEndpoint
            ?.browseEndpoint
            ?.browseId || "";

        const channelName =
          getTextFromRuns(
            ownerRenderer
              ?.title?.runs
          ) || "";

        const subCount =
          ownerRenderer
            ?.subscriberCountText
            ?.simpleText || "";

        const authorThumb =
          ownerRenderer
            ?.thumbnail
            ?.thumbnails?.[0]
            ?.url || "";

        // ==========================================
        // コラボレーター
        // ==========================================

        const collabHeadline =
          safeGet(
            () =>
              ownerRenderer
                ?.navigationEndpoint
                ?.showDialogCommand
                ?.panelLoadingStrategy
                ?.inlineContent
                ?.dialogViewModel
                ?.header
                ?.dialogHeaderViewModel
                ?.headline
                ?.content
          );

        const collaboratorsList =
          safeGet(() => {
            const rawItems =
              ownerRenderer
                ?.navigationEndpoint
                ?.showDialogCommand
                ?.panelLoadingStrategy
                ?.inlineContent
                ?.dialogViewModel
                ?.customContent
                ?.listViewModel
                ?.listItems;

            return Array.isArray(
              rawItems
            )
              ? rawItems.map(
                  (item) => ({
                    name:
                      item
                        ?.listItemViewModel
                        ?.title
                        ?.content ||
                      "",

                    subtitle:
                      item
                        ?.listItemViewModel
                        ?.subtitle
                        ?.content ||
                      "",

                    channelId:
                      item
                        ?.listItemViewModel
                        ?.leadingAccessory
                        ?.avatarViewModel
                        ?.endpoint
                        ?.innertubeCommand
                        ?.browseEndpoint
                        ?.browseId ||
                      "",

                    thumbnail:
                      item
                        ?.listItemViewModel
                        ?.leadingAccessory
                        ?.avatarViewModel
                        ?.image
                        ?.sources?.[0]
                        ?.url ||
                      "",
                  })
                )
              : [];
          }) || [];

        // ==========================================
        // 概要欄
        // ==========================================

        const descRaw =
          secondaryInfoRenderer
            ?.attributedDescription
            ?.content || "";

        const nonEmptyLines =
          descRaw
            .split(/\r?\n/)
            .filter(
              (line) =>
                line.trim() !== ""
            );

        const descriptionObj = {
          text: descRaw,

          formatted:
            descRaw.replace(
              /\n/g,
              "<br>"
            ),

          run0:
            nonEmptyLines[0] ||
            "",

          run1:
            nonEmptyLines[1] ||
            "",

          run2:
            nonEmptyLines[2] ||
            "",

          run3:
            nonEmptyLines[3] ||
            "",
        };

        // ==========================================
        // 表示用コラボ情報
        // ==========================================

        const isCollaborator =
          collaboratorsList.length >
            0 ||
          !!collabHeadline;

        let displayAuthorName =
          channelName;

        let displayAuthorThumbnail =
          authorThumb;

        let displayAuthorSubscribers =
          subCount;

        if (
          isCollaborator &&
          collaboratorsList.length > 0
        ) {
          displayAuthorName =
            collaboratorsList[0]
              .name;

          displayAuthorThumbnail =
            collaboratorsList[0]
              .thumbnail;

          displayAuthorSubscribers =
            "コラボレーター";
        }

        const [mainThumbnailB64] = await Promise.all([
          mainThumbnailPromise,
          relatedThumbnailsPromise,
        ]);
        if (imageScope.temporaryQualityReduction) res.locals.skipResponseCache = true;

        // ==========================================
        // 最終レスポンス
        // ==========================================

        res.json({
          id: videoId,

          Commenttoken:
            commentToken,

          title: title,

          views:
            viewCountStr,

          relativeDate:
            relativeDate,

          likes:
            likeButtonTitle,

          thumbnail:
            mainThumbnailB64,

          author: {
            id: channelId,

            name:
              displayAuthorName,

            subscribers:
              displayAuthorSubscribers,

            thumbnail:
              displayAuthorThumbnail,

            collaborator:
              isCollaborator,

            collaborators:
              collaboratorsList,
          },

          description:
            descriptionObj,

          "Related-videos": {
            relatedCount:
              relatedVideos.length,

            nextContinuationToken:
              nextContinuationToken,

            relatedVideos:
              relatedVideos,
          },

          extended_stats: {
            views_original:
              originalViews,

            views_short:
              shortViews,

            date_simple:
              fullDate,

            date_relative_label:
              primaryInfoRenderer
                ?.relativeDateText
                ?.accessibility
                ?.accessibilityData
                ?.label || "",
          },

          extended_badges:
            ownerRenderer
              ?.badges || [],

          extended_superTitle:
            getTextFromRuns(
              primaryInfoRenderer
                ?.superTitleLink
                ?.runs
            ) || "",

          trackingParams:
            twoColumnResults
              ?.trackingParams ||
            null,
        });
      } catch (parseError) {
        if (requestSignal.aborted || res.destroyed || res.writableEnded) return;
        res.status(500).json({
          error:
            "Failed to parse internal data",

          detail:
            parseError.message,
        });
      }
    } catch (error) {
      if (requestSignal.aborted || res.destroyed || res.writableEnded) return;
      const timedOut = ["AbortError", "TimeoutError"].includes(error?.name) ||
        /TIMEOUT/.test(error?.cause?.code || error?.code || "");
      console.error(JSON.stringify({ event: "video_upstream_error", code: error?.cause?.code || error?.name || "ERROR" }));
      res.status(error?.statusCode === 503 ? 502 : error?.statusCode || (timedOut ? 504 : 500)).json({
        error:
          timedOut ? "Upstream request timed out" : "Internal Server Error",
      });
    } finally { imageScope.close(); }
  }, { maximumActive: 32, timeoutMs: 45000 })
);


export const closeVideo = () => Promise.all([videoUpstream.close(), undiciAgent.close()]);
export default app;
