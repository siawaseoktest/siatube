import { createApiResponseCache } from "../shared/api-response-cache.js";
import express from "express";
import { imageModeMiddleware } from "../shared/image-mode.js";
import { Innertube } from "youtubei.js";
import { createImageEncoder, hydrateImageFields } from "../shared/image-base64.js";
import { withRequestLimits, fetchWithDeadline, getRequestSignal } from "../shared/request-limits.js";
import { waitForImage } from "../image-worker/encoder.js";

const app = express.Router();
const IMAGE_CONCURRENCY = Math.max(
  1,
  Number(process.env.IMAGE_CONCURRENCY || 12)
);
const IMAGE_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.IMAGE_TIMEOUT_MS || 8000)
);
const MAX_IMAGE_BYTES = Math.max(
  1024,
  Number(process.env.MAX_IMAGE_BYTES || 5 * 1024 * 1024)
);
const THUMBNAIL_TARGET_WIDTH = 300;

const apiResponseCache = createApiResponseCache();
app.use("/api/channel", apiResponseCache);

let youtube;
let youtubeInitPromise;
let youtubeInitError;

// =========================
// YouTube API initialization
// =========================
async function getYoutube() {
  if (youtube) return youtube;

  if (!youtubeInitPromise) {
    youtubeInitPromise = Innertube.create({
      lang: "ja",
      location: "JP",
      retrieve_player: false,
      fetch: fetchWithDeadline,
    })
      .then((client) => {
        youtube = client;
        youtubeInitError = undefined;
        console.log("YouTube API initialized");
        return client;
      })
      .catch((error) => {
        youtubeInitError = error;
        youtubeInitPromise = undefined;
        throw error;
      });
  }

  return youtubeInitPromise;
}

getYoutube().catch((error) => {
  console.error("YouTube API initialization failed:", error);
});

// =========================
// Small compatibility helpers
// =========================
function isObject(value) {
  return value !== null && typeof value === "object";
}

function asArray(value) {
  if (Array.isArray(value)) return value;

  if (
    value &&
    typeof value !== "string" &&
    typeof value[Symbol.iterator] === "function"
  ) {
    try {
      return Array.from(value);
    } catch {
      return [];
    }
  }

  return [];
}

function firstArray(...values) {
  for (const value of values) {
    const array = asArray(value);
    if (array.length) return array;
  }

  return [];
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return "";
}

function getPath(value, path) {
  let current = value;

  for (const key of path) {
    if (!isObject(current) && !Array.isArray(current)) return undefined;
    current = current?.[key];
  }

  return current;
}

function toText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number") {
    return String(value).trim();
  }

  if (!isObject(value)) return "";

  if (typeof value.text === "string") return value.text.trim();
  if (typeof value.content === "string") return value.content.trim();
  if (typeof value.simpleText === "string") return value.simpleText.trim();
  if (typeof value.label === "string") return value.label.trim();

  const runs = firstArray(value.runs, value.commandRuns, value.command_runs);
  if (runs.length) {
    const joined = runs.map((run) => toText(run)).filter(Boolean).join("");
    if (joined) return joined.trim();
  }

  const accessibilityLabel = firstString(
    value.accessibility?.label,
    value.accessibilityData?.label,
    value.accessibility?.accessibilityData?.label,
    value.accessibility?.accessibility_data?.label
  );
  if (accessibilityLabel) return accessibilityLabel;

  if (
    typeof value.toString === "function" &&
    value.toString !== Object.prototype.toString
  ) {
    try {
      const rendered = value.toString();
      if (rendered && rendered !== "N/A" && rendered !== "[object Object]") {
        return String(rendered).trim();
      }
    } catch {
      // Some youtubei.js helper objects can throw while being stringified.
    }
  }

  return "";
}

function normalizePlaylistId(id = "") {
  const value = String(id || "").trim();
  return value.startsWith("VL") ? value.slice(2) : value;
}

function isPlaylistId(id = "") {
  return /^(?:PL|UU|LL|FL|RD|OLAK5uy_|WL)[\w-]+$/.test(
    normalizePlaylistId(id)
  );
}

function isRawResponseRequested(value) {
  const normalized = String(value ?? "").toLowerCase();
  return ["1", "true", "yes", "on", "raw"].includes(normalized);
}

function walkObjects(root, visitor, maxDepth = 12) {
  const seen = new WeakSet();

  function visit(value, depth) {
    if (!isObject(value) || depth > maxDepth || seen.has(value)) return;
    seen.add(value);

    const shouldDescend = visitor(value, depth);
    if (shouldDescend === false) return;

    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }

    for (const child of Object.values(value)) {
      visit(child, depth + 1);
    }
  }

  visit(root, 0);
}

function findFirstStringByKey(root, keys, predicate = () => true, maxDepth = 8) {
  const keySet = new Set(keys);
  let result = "";

  walkObjects(
    root,
    (node) => {
      for (const [key, value] of Object.entries(node)) {
        if (!keySet.has(key) || typeof value !== "string") continue;
        if (!value || !predicate(value)) continue;

        result = value;
        return false;
      }

      return !result;
    },
    maxDepth
  );

  return result;
}

// =========================
// Thumbnail extraction
// =========================
function collectImageSources(root, maxDepth = 10) {
  const sources = [];

  walkObjects(
    root,
    (node) => {
      if (typeof node.url === "string" && /^https?:\/\//i.test(node.url)) {
        sources.push({
          url: node.url,
          width: Number(node.width || 0),
          height: Number(node.height || 0),
          mimeType: firstString(
            node.mimeType,
            node.mime_type,
            node.contentType,
            node.content_type,
            node.format
          ).toLowerCase(),
        });
      }

      return true;
    },
    maxDepth
  );

  const unique = new Map();
  for (const source of sources) {
    const previous = unique.get(source.url);
    const area = source.width * source.height;
    const previousArea = (previous?.width || 0) * (previous?.height || 0);
    if (!previous || area > previousArea) unique.set(source.url, source);
  }

  return Array.from(unique.values());
}

function selectBestImage(root) {
  const sources = collectImageSources(root);
  if (!sources.length) return "";

  return sources
    .sort((a, b) => b.width * b.height - a.width * a.height)[0]
    .url;
}

function getEfficientImageRank(source) {
  const format = `${source.mimeType} ${source.url}`.toLowerCase();
  if (/avif/.test(format)) return 2;
  if (/webp|\.webp(?:[?#]|$)|-rw(?:[=&#]|$)/.test(format)) return 1;
  return 0;
}

function selectThumbnailImage(root, targetWidth = THUMBNAIL_TARGET_WIDTH) {
  const sources = collectImageSources(root);
  if (!sources.length) return "";

  const sized = sources.filter((source) => source.width > 0);
  if (!sized.length) {
    return sources.sort(
      (a, b) => getEfficientImageRank(b) - getEfficientImageRank(a)
    )[0].url;
  }

  // Prefer an efficient source in the useful rendering range. This avoids
  // embedding 1200px+ release artwork when the client renders about 300px.
  const suitable = sized.filter(
    (source) =>
      source.width >= targetWidth && source.width <= targetWidth * 1.5
  );
  if (suitable.length) {
    return suitable.sort(
      (a, b) =>
        Math.abs(a.width - targetWidth) - Math.abs(b.width - targetWidth) ||
        getEfficientImageRank(b) - getEfficientImageRank(a)
    )[0].url;
  }

  const smaller = sized.filter((source) => source.width < targetWidth);
  if (smaller.length) {
    return smaller.sort(
      (a, b) =>
        b.width - a.width ||
        getEfficientImageRank(b) - getEfficientImageRank(a)
    )[0].url;
  }

  return sized.sort(
    (a, b) =>
      a.width - b.width ||
      getEfficientImageRank(b) - getEfficientImageRank(a)
  )[0].url;
}

function getLockupThumbnail(node) {
  const lockupSources = firstArray(
    node?.contentImage?.thumbnailViewModel?.image?.sources,
    node?.content_image?.thumbnail_view_model?.image?.sources
  );
  if (lockupSources.length) {
    return selectThumbnailImage(lockupSources);
  }

  const candidates = [
    node?.content_image?.primary_thumbnail,
    node?.content_image,
    node?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail,
    node?.contentImage?.thumbnailViewModel,
    node?.thumbnail,
    node?.thumbnails,
    node?.thumbnailRenderer,
    node?.thumbnailViewModel,
  ];

  return selectThumbnailImage(candidates);
}

function getAuthorIcon(node, fallbackIcon = "") {
  const candidates = [
    node?.author?.thumbnails,
    node?.authorThumbnail,
    node?.author_thumbnail,
    node?.metadata?.lockupMetadataViewModel?.image,
    node?.metadata?.image,
  ];

  for (const candidate of candidates) {
    const url = selectBestImage(candidate);
    if (url) return url;
  }

  return fallbackIcon;
}

// =========================
// Metadata rows and badges
// =========================
function getMetadataRows(node) {
  const rows = firstArray(
    getPath(node, [
      "metadata",
      "lockupMetadataViewModel",
      "metadata",
      "contentMetadataViewModel",
      "metadataRows",
    ]),
    getPath(node, ["metadata", "metadata", "metadata_rows"]),
    getPath(node, ["metadata", "metadata_rows"]),
    getPath(node, ["contentMetadataViewModel", "metadataRows"]),
    node?.metadataRows,
    node?.metadata_rows
  );

  return rows
    .map((row) => {
      const parts = firstArray(row?.metadataParts, row?.metadata_parts);
      const texts = parts
        .map((part) =>
          firstString(
            VIEW_COUNT_PATTERN.test(part?.accessibilityLabel) ? part.accessibilityLabel : "",
            toText(part?.text),
            toText(part?.avatarStack?.avatarStackViewModel?.text),
            toText(part?.avatar_stack?.text),
            toText(part)
          )
        )
        .filter(Boolean);

      const badges = firstArray(row?.badges)
        .map((badge) =>
          firstString(
            toText(badge?.text),
            toText(badge?.label),
            toText(badge?.badgeViewModel),
            toText(badge)
          )
        )
        .filter(Boolean);

      return { texts, badges };
    })
    .filter((row) => row.texts.length || row.badges.length);
}

function collectBadgeTexts(node) {
  const roots = [
    node?.badges,
    node?.thumbnail_overlays,
    node?.content_image?.overlays,
    node?.contentImage?.thumbnailViewModel?.overlays,
    node?.contentImage?.collectionThumbnailViewModel?.primaryThumbnail
      ?.thumbnailViewModel?.overlays,
  ];

  const texts = [];

  for (const root of roots) {
    walkObjects(
      root,
      (value) => {
        for (const key of ["text", "label", "content", "iconType", "icon_type"]) {
          const rendered = toText(value?.[key]);
          if (rendered) texts.push(rendered);
        }

        return true;
      },
      8
    );
  }

  for (const row of getMetadataRows(node)) texts.push(...row.badges);
  return Array.from(new Set(texts.filter(Boolean)));
}

function getAllMetadataTexts(node) {
  return getMetadataRows(node).flatMap((row) => row.texts);
}

const DURATION_PATTERN = /^\d{1,3}(?::\d{2}){1,2}$/;
const VIEW_COUNT_PATTERN =
  /(?:回視聴|回再生|人が視聴中|視聴中|views?|watching)/i;
const PUBLISHED_PATTERN =
  /(?:(?:秒|分|時間|日|週間|週|か月|ヶ月|月|年)\s*前|配信済み|前に配信|ago|streamed|premiered|^\d{4}[\/.-]\d{1,2})/i;
const VIDEO_COUNT_PATTERN = /\d[\d,.万億]*\s*(?:本の動画|videos?)/i;
const LIVE_PATTERN =
  /(?:^|\b)LIVE(?:$|\b)|^ライブ$|ライブ配信中|ライブ中|人が視聴中/i;
const UPCOMING_PATTERN = /UPCOMING|公開予定|配信予定|プレミア公開/i;

function isMetadataNoise(value) {
  return (
    !value ||
    DURATION_PATTERN.test(value) ||
    VIEW_COUNT_PATTERN.test(value) ||
    PUBLISHED_PATTERN.test(value) ||
    VIDEO_COUNT_PATTERN.test(value) ||
    LIVE_PATTERN.test(value) ||
    UPCOMING_PATTERN.test(value) ||
    /^(?:playlist|public|private|unlisted|再生リスト|公開|非公開|限定公開)$/i.test(
      value
    )
  );
}

// =========================
// Card discovery and unwrapping
// =========================
function unwrapCard(value) {
  let current = value;

  for (let index = 0; index < 8 && isObject(current); index += 1) {
    if (current.type === "BackstagePostThread" && current.post) {
      current = current.post;
      continue;
    }

    const next =
      current.lockupViewModel ??
      current.shortsLockupViewModel ??
      current.gridVideoRenderer ??
      current.videoRenderer ??
      current.compactVideoRenderer ??
      current.playlistVideoRenderer ??
      current.gridPlaylistRenderer ??
      current.playlistRenderer ??
      current.reelItemRenderer ??
      current.channelVideoPlayerRenderer ??
      current.backstagePostRenderer ??
      current.postRenderer ??
      current.sharedPostRenderer ??
      current.backstagePostThreadRenderer?.post ??
      current.richItemRenderer?.content;

    if (!next || next === current) break;
    current = next;
  }

  return current;
}

function isDirectCard(value) {
  if (!isObject(value)) return false;

  const type = String(value.type || "");
  if (
    /^(?:LockupView|ShortsLockupView|Video|GridVideo|CompactVideo|Playlist|GridPlaylist|BackstagePost|Post|SharedPost|ChannelVideoPlayer|ReelItem)$/i.test(
      type
    )
  ) {
    return true;
  }

  if ((value.contentId || value.content_id) && (value.contentType || value.content_type)) {
    return true;
  }

  if (
    (value.videoId || value.video_id) &&
    (value.title || value.headline || value.description)
  ) {
    return true;
  }

  if ((value.playlistId || value.playlist_id) && value.title) return true;

  if (
    (value.postId || value.post_id) &&
    (value.contentText || value.content || value.authorText)
  ) {
    return true;
  }

  return false;
}

function getCardIdentity(value) {
  const node = unwrapCard(value);
  return firstString(
    node?.contentId,
    node?.content_id,
    node?.videoId,
    node?.video_id,
    node?.playlistId,
    node?.playlist_id,
    node?.postId,
    node?.post_id,
    node?.id
  );
}

function findCards(root) {
  const cards = [];
  const identities = new Set();
  const seen = new WeakSet();

  function visit(value, depth) {
    if (!isObject(value) || depth > 14 || seen.has(value)) return;
    seen.add(value);

    const card = unwrapCard(value);
    if (isDirectCard(card)) {
      const identity = `${String(card.type || card.contentType || card.content_type)}:${
        getCardIdentity(card) || cards.length
      }`;

      if (!identities.has(identity)) {
        identities.add(identity);
        cards.push(card);
      }
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }

    for (const child of Object.values(value)) visit(child, depth + 1);
  }

  visit(root, 0);
  return cards;
}

function getDirectItemArrays(node) {
  const candidates = [
    node?.items,
    node?.contents,
    Array.isArray(node?.content) ? node.content : undefined,
    node?.content?.items,
    node?.content?.contents,
    node?.content?.horizontalListRenderer?.items,
    node?.content?.expandedShelfContentsRenderer?.items,
    node?.content?.verticalListRenderer?.items,
    node?.content?.gridRenderer?.items,
    node?.content?.richGridRenderer?.contents,
    node?.horizontalListRenderer?.items,
    node?.expandedShelfContentsRenderer?.items,
    node?.verticalListRenderer?.items,
    node?.gridRenderer?.items,
    node?.richGridRenderer?.contents,
    node?.richShelfRenderer?.contents,
    node?.shelfRenderer?.content?.horizontalListRenderer?.items,
  ];

  const arrays = [];
  const seen = new Set();

  for (const candidate of candidates) {
    const array = asArray(candidate);
    if (!array.length || seen.has(array)) continue;
    seen.add(array);
    arrays.push(array);
  }

  return arrays;
}

function getSectionTitle(node) {
  return firstString(
    toText(node?.title),
    toText(node?.header?.title),
    toText(node?.header?.richListHeader?.title),
    toText(node?.richShelfRenderer?.title),
    toText(node?.shelfRenderer?.title),
    toText(node?.itemSectionRenderer?.header?.title)
  );
}

function getBrowseId(node) {
  const known = firstString(
    node?.endpoint?.payload?.browseId,
    node?.endpoint?.payload?.browse_id,
    node?.endpoint?.browseEndpoint?.browseId,
    node?.title?.endpoint?.payload?.browseId,
    node?.title?.endpoint?.payload?.browse_id,
    node?.title?.navigationEndpoint?.browseEndpoint?.browseId,
    node?.title?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId,
    node?.richShelfRenderer?.endpoint?.browseEndpoint?.browseId,
    node?.shelfRenderer?.endpoint?.browseEndpoint?.browseId
  );

  if (known) return known;

  return findFirstStringByKey(
    [node?.endpoint, node?.title],
    ["browseId", "browse_id"],
    (value) => /^VL|^(?:PL|UU|UC|LL|FL|RD|OLAK5uy_)/.test(value),
    6
  );
}

// =========================
// Normalizers
// =========================
function detectCardKind(node) {
  const type = String(node?.type || "").toLowerCase();
  const contentType = String(
    node?.contentType || node?.content_type || ""
  ).toUpperCase();

  if (/post/.test(type) || node?.postId || node?.post_id) return "post";
  if (/short|reel/.test(type) || contentType.includes("SHORT")) return "short";
  if (/playlist/.test(type) || contentType.includes("PLAYLIST")) return "playlist";

  const id = firstString(
    node?.contentId,
    node?.content_id,
    node?.playlistId,
    node?.playlist_id
  );
  if (isPlaylistId(id)) return "playlist";

  return "video";
}

function normalizeVideoOrPlaylist(node, context) {
  const kind = detectCardKind(node);
  const metadataRows = getMetadataRows(node);
  const metadataTexts = metadataRows.flatMap((row) => row.texts);
  const badges = collectBadgeTexts(node);
  const allSignals = [...metadataTexts, ...badges];

  const contentId = firstString(
    node?.contentId,
    node?.content_id,
    node?.videoId,
    node?.video_id,
    node?.playlistId,
    node?.playlist_id,
    node?.id
  );

  const videoId =
    kind === "playlist"
      ? ""
      : firstString(
          node?.videoId,
          node?.video_id,
          node?.endpoint?.payload?.videoId,
          node?.endpoint?.payload?.video_id,
          contentId
        );

  const playlistId =
    kind === "playlist"
      ? normalizePlaylistId(
          firstString(node?.playlistId, node?.playlist_id, contentId)
        )
      : normalizePlaylistId(
          firstString(
            node?.playlistId,
            node?.playlist_id,
            node?.endpoint?.payload?.playlistId,
            node?.endpoint?.payload?.playlist_id
          )
        );

  const title = firstString(
    toText(node?.metadata?.lockupMetadataViewModel?.title),
    toText(node?.metadata?.title),
    toText(node?.title),
    toText(node?.headline)
  );

  const duration = firstString(
    toText(node?.duration),
    allSignals.find((value) => DURATION_PATTERN.test(value))
  );
  const published = firstString(
    toText(node?.published),
    toText(node?.published_time),
    toText(node?.publishedTimeText),
    allSignals.find((value) => PUBLISHED_PATTERN.test(value))
  );
  const viewCount = firstString(
    toText(node?.short_view_count),
    toText(node?.view_count),
    toText(node?.shortViewCountText),
    toText(node?.viewCountText),
    allSignals.find((value) => VIEW_COUNT_PATTERN.test(value))
  );
  const videoCount = firstString(
    toText(node?.video_count),
    toText(node?.videoCountText),
    allSignals.find((value) => VIDEO_COUNT_PATTERN.test(value))
  );

  const metadataAuthor = metadataTexts.find((value) => !isMetadataNoise(value));
  const author = firstString(
    toText(node?.author?.name),
    toText(node?.author),
    toText(node?.ownerText),
    metadataAuthor,
    context.channelTitle
  );

  const authorId = firstString(
    node?.author?.id,
    node?.author?.channel_id,
    findFirstStringByKey(
      [node?.author, node?.metadata],
      ["browseId", "browse_id"],
      (value) => value.startsWith("UC"),
      8
    ),
    author === context.channelTitle ? context.channelId : ""
  );

  const metadataDescription = metadataTexts
    .filter(
      (value) =>
        value !== metadataAuthor &&
        !isMetadataNoise(value) &&
        (value.length >= 40 || value.includes("\n"))
    )
    .sort((a, b) => b.length - a.length)[0];

  const signalText = allSignals.join(" | ");
  const isUpcoming =
    Boolean(node?.upcoming || node?.is_upcoming || node?.isUpcoming) ||
    UPCOMING_PATTERN.test(signalText);
  const isLive =
    !isUpcoming &&
    (Boolean(node?.is_live || node?.isLive) ||
      LIVE_PATTERN.test(signalText) ||
      /LIVE/.test(String(node?.style || "")));

  const thumbnailUrl = videoId
    ? `https://i.ytimg.com/vi_webp/${videoId}/mqdefault.webp`
    : getLockupThumbnail(node);
  const iconUrl = getAuthorIcon(node, context.channelIcon);

  return {
    type: kind,
    contentType: firstString(node?.contentType, node?.content_type),
    videoId,
    playlistId,
    title,
    duration,
    published,
    author,
    authorId,
    viewCount,
    videoCount,
    description: firstString(
      toText(node?.description),
      toText(node?.descriptionSnippet),
      metadataDescription
    ).replace(/\n/g, "<br>"),
    thumbnail: "",
    thumbnailUrl,
    icon: "",
    iconUrl,
    url:
      kind === "playlist" && playlistId
        ? `https://www.youtube.com/playlist?list=${playlistId}`
        : videoId
          ? `https://www.youtube.com/watch?v=${videoId}`
          : "",
    isLive,
    isUpcoming,
    streamStatus: isLive ? "live" : isUpcoming ? "upcoming" : "",
    badges,
    metadataRows: metadataRows.map((row) => row.texts),
  };
}

function normalizeAttachment(attachment) {
  if (!isObject(attachment)) return null;

  const rawPoll = attachment?.pollRenderer;
  const node = unwrapCard(
    rawPoll ??
      attachment?.backstageImageRenderer ??
      attachment?.postMultiImageRenderer ??
      attachment?.videoRenderer ??
      attachment
  );
  const typeName = String(node?.type || "").toLowerCase();
  const videoId = firstString(node?.videoId, node?.video_id, node?.contentId);
  const images = collectImageSources(node)
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .map((source) => source.url);

  let type = "unknown";
  if (videoId || typeName.includes("video")) type = "video";
  else if (rawPoll || typeName.includes("poll") || node?.choices) type = "poll";
  else if (images.length) type = images.length > 1 ? "images" : "image";

  const choices = firstArray(node?.choices, node?.pollChoices)
    .map((choice) => toText(choice?.text ?? choice))
    .filter(Boolean);

  return {
    type,
    videoId,
    title: firstString(toText(node?.title), toText(node?.headline)),
    images: Array.from(new Set(images)),
    choices,
    totalVotes: firstString(toText(node?.totalVotes), toText(node?.total_votes)),
  };
}

function normalizePost(node, context) {
  const post = unwrapCard(node);
  const attachment = normalizeAttachment(
    post?.attachment ?? post?.backstageAttachment ?? post?.original_post
  );
  const thumbnailUrl = firstString(
    attachment?.images?.[0],
    selectThumbnailImage(post?.thumbnail)
  );

  const author = firstString(
    toText(post?.author?.name),
    toText(post?.authorText),
    toText(post?.author),
    context.channelTitle
  );
  const authorId = firstString(
    post?.author?.id,
    post?.author?.channel_id,
    findFirstStringByKey(
      [post?.author, post?.authorEndpoint, post?.authorText],
      ["browseId", "browse_id"],
      (value) => value.startsWith("UC"),
      7
    ),
    author === context.channelTitle ? context.channelId : ""
  );
  const postId = firstString(post?.postId, post?.post_id, post?.id);

  return {
    type: "post",
    postId,
    text: firstString(
      toText(post?.content),
      toText(post?.contentText),
      toText(post?.text)
    ),
    published: firstString(
      toText(post?.published),
      toText(post?.publishedTimeText)
    ),
    author,
    authorId,
    voteCount: firstString(
      toText(post?.vote_count),
      toText(post?.voteCount)
    ),
    commentCount: firstString(
      toText(post?.comment_count),
      toText(post?.replyCount),
      toText(post?.action_buttons?.reply_button?.text),
      toText(
        post?.actionButtons?.commentActionButtonsRenderer?.replyButton
          ?.buttonRenderer?.text
      )
    ),
    thumbnail: "",
    thumbnailUrl,
    icon: "",
    iconUrl: getAuthorIcon(post, context.channelIcon),
    url: postId ? `https://www.youtube.com/post/${postId}` : "",
    attachment,
  };
}

function normalizeCard(node, context) {
  return detectCardKind(node) === "post"
    ? normalizePost(node, context)
    : normalizeVideoOrPlaylist(node, context);
}

function classifySection(title, items) {
  if (/投稿|コミュニティ|community|posts?/i.test(title)) return "posts";
  if (/ライブ|配信|live|streams?/i.test(title)) return "live";
  if (/ショート|shorts?/i.test(title)) return "shorts";
  if (/メンバー|members?/i.test(title)) return "members";

  const types = new Set(items.map((item) => item.type));
  if (types.size === 1 && types.has("post")) return "posts";
  if (types.size === 1 && types.has("short")) return "shorts";
  if (types.size === 1 && types.has("playlist")) return "playlists";
  if (items.some((item) => item.isLive || item.isUpcoming)) return "live";
  return types.size > 1 ? "mixed" : "videos";
}

function getHomeContents(channel) {
  const currentTab = channel?.current_tab ?? channel?.currentTab ?? channel;
  const rawTabs = firstArray(
    channel?.contents?.twoColumnBrowseResultsRenderer?.tabs,
    channel?.contents?.singleColumnBrowseResultsRenderer?.tabs,
    currentTab?.twoColumnBrowseResultsRenderer?.tabs,
    currentTab?.singleColumnBrowseResultsRenderer?.tabs
  );
  const rawSelectedTab =
    rawTabs.find((tab) => tab?.tabRenderer?.selected) ??
    rawTabs.find((tab) => /^(?:ホーム|home)$/i.test(toText(tab?.tabRenderer?.title))) ??
    rawTabs.find((tab) => tab?.tabRenderer?.content);

  return firstArray(
    currentTab?.content?.contents,
    currentTab?.contents,
    currentTab?.page_contents,
    currentTab?.pageContents,
    channel?.content?.contents,
    rawSelectedTab?.tabRenderer?.content?.sectionListRenderer?.contents,
    rawSelectedTab?.tabRenderer?.content?.richGridRenderer?.contents,
    channel?.contents
  );
}

function extractSections(channel, context) {
  const roots = getHomeContents(channel);
  const descriptors = [];
  const signatures = new Set();

  function addDescriptor(title, browseId, cardNodes) {
    const items = cardNodes.map((card) => normalizeCard(card, context));
    if (!items.length) return;

    const identity = items
      .map((item) => item.videoId || item.playlistId || item.postId)
      .filter(Boolean)
      .join(",");
    const signature = `${title}:${identity}`;
    if (signatures.has(signature)) return;
    signatures.add(signature);

    const normalizedBrowseId = normalizePlaylistId(browseId);
    const sectionType = classifySection(title, items);

    if (sectionType === "live") {
      for (const item of items) {
        if (item.type === "video" && !item.streamStatus) {
          item.streamStatus = "ended";
        }
      }
    }

    const inferredTitle =
      title ||
      ({
        posts: "投稿",
        live: "ライブ",
        shorts: "ショート",
        playlists: "再生リスト",
        videos: "動画",
        mixed: "コンテンツ",
      }[sectionType] ?? "コンテンツ");

    descriptors.push({
      title: inferredTitle,
      type: sectionType,
      browseId: browseId || "",
      playlistId: isPlaylistId(normalizedBrowseId) ? normalizedBrowseId : "",
      items,
    });
  }

  for (const root of roots) {
    let foundNamedSection = false;

    walkObjects(
      root,
      (node) => {
        const title = getSectionTitle(node);
        if (!title) return true;

        for (const array of getDirectItemArrays(node)) {
          const cards = findCards(array);
          if (!cards.length) continue;

          foundNamedSection = true;
          addDescriptor(title, getBrowseId(node), cards);
        }

        return true;
      },
      10
    );

    if (!foundNamedSection) {
      const cards = findCards(root);
      if (cards.length) addDescriptor(getSectionTitle(root), getBrowseId(root), cards);
    }
  }

  return descriptors;
}

function safeFeedArray(channel, property) {
  try {
    return asArray(channel?.[property]);
  } catch {
    return [];
  }
}

function dedupeItems(items) {
  const seen = new Set();
  const result = [];

  for (const item of items) {
    const identity = firstString(
      item.videoId,
      item.playlistId,
      item.postId,
      item.url,
      `${item.type}:${item.title}`
    );
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    result.push(item);
  }

  return result;
}

function supplementFeedItems(channel, sections, context) {
  const sources = [
    ...safeFeedArray(channel, "videos"),
    ...safeFeedArray(channel, "playlists"),
    ...safeFeedArray(channel, "posts"),
  ].map((item) => normalizeCard(item, context));

  const existingIds = new Set(
    sections
      .flatMap((section) => section.items)
      .map((item) => item.videoId || item.playlistId || item.postId)
      .filter(Boolean)
  );
  const missing = sources.filter((item) => {
    const id = item.videoId || item.playlistId || item.postId;
    return id && !existingIds.has(id);
  });

  const groups = new Map();
  for (const item of missing) {
    const type = item.type === "post" ? "posts" : item.type === "short" ? "shorts" : item.type === "playlist" ? "playlists" : item.isLive || item.isUpcoming ? "live" : "videos";
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(item);
  }

  const titles = {
    posts: "投稿",
    shorts: "ショート",
    playlists: "再生リスト",
    live: "ライブ",
    videos: "動画",
  };

  for (const [type, items] of groups) {
    sections.push({
      title: titles[type],
      type,
      browseId: "",
      playlistId: "",
      items: dedupeItems(items),
    });
  }
}

function getChannelAvatar(metadata) {
  return firstString(
    selectBestImage(metadata?.avatar),
    selectBestImage(metadata?.thumbnail),
    selectBestImage(metadata?.image)
  );
}

function inferChannelTitle(channel, explicitTitle = "") {
  const known = firstString(
    explicitTitle,
    toText(channel?.metadata?.channelMetadataRenderer?.title),
    toText(channel?.header?.c4TabbedHeaderRenderer?.title),
    toText(channel?.header?.pageHeaderRenderer?.pageTitle)
  );
  if (known) return known;

  const homeCards = getHomeContents(channel).flatMap((root) => findCards(root));
  for (const card of homeCards) {
    const directAuthor = firstString(
      toText(card?.authorText),
      toText(card?.author?.name)
    );
    if (directAuthor) return directAuthor;

    const metadataAuthor = getAllMetadataTexts(card).find(
      (value) => !isMetadataNoise(value) && value.length < 100
    );
    if (metadataAuthor) return metadataAuthor;
  }

  let authorText = "";
  walkObjects(
    channel,
    (node) => {
      const candidate = firstString(
        toText(node?.authorText),
        toText(node?.author?.name)
      );
      if (candidate) {
        authorText = candidate;
        return false;
      }
      return true;
    },
    24
  );
  if (authorText) return authorText;

  return "";
}

function inferChannelIcon(channel, explicitIcon = "") {
  if (explicitIcon) return explicitIcon;

  const homeCards = getHomeContents(channel).flatMap((root) => findCards(root));
  for (const card of homeCards) {
    const cardIcon = getAuthorIcon(card);
    if (cardIcon) return cardIcon;
  }

  let icon = "";
  walkObjects(
    channel,
    (node) => {
      const candidate = firstString(
        selectBestImage(node?.authorThumbnail),
        selectBestImage(node?.author_thumbnail),
        selectBestImage(node?.author?.thumbnails)
      );
      if (candidate) {
        icon = candidate;
        return false;
      }
      return true;
    },
    24
  );

  return icon;
}

function getChannelBanner(header) {
  const candidates = [
    header?.content?.banner?.image,
    header?.banner,
    header?.banner?.image,
  ];

  for (const candidate of candidates) {
    const image = selectBestImage(candidate);
    if (image) return image;
  }

  return "";
}

function getChannelVideoCount(header) {
  const known = firstString(
    toText(
      header?.content?.metadata?.metadata_rows?.[1]?.metadata_parts?.[0]?.text
    ),
    toText(
      header?.content?.metadata?.contentMetadataViewModel?.metadataRows?.[1]
        ?.metadataParts?.[0]?.text
    )
  );
  if (known) return known;

  const texts = [];
  walkObjects(
    header,
    (node) => {
      for (const key of ["text", "content", "simpleText"]) {
        const value = toText(node?.[key]);
        if (value) texts.push(value);
      }
      return true;
    },
    10
  );

  return firstString(
    texts.find((value) => /チャンネル登録者数|subscribers?/i.test(value)),
    texts.find((value) => VIDEO_COUNT_PATTERN.test(value))
  );
}

// =========================
// Base64 image conversion
// =========================
const encodeImage = createImageEncoder({
  concurrency: IMAGE_CONCURRENCY,
  timeoutMs: IMAGE_TIMEOUT_MS,
  maximumBytes: MAX_IMAGE_BYTES,
});

async function hydrateImages(response, img) {
  const items = Array.from(
    new Set(
      [
        response.topVideo,
        ...response.sections.flatMap((section) => section.items),
        ...response.posts,
        ...response.live,
        ...response.shorts,
      ].filter(Boolean)
    )
  );

  for (const item of items) {
    item.thumbnail = item.thumbnailUrl || "";
    item.icon = item.iconUrl || "";
  }
  await hydrateImageFields(response, encodeImage, { img, signal: getRequestSignal() });
}

// =========================
// Response builder
// =========================
async function buildChannelResponse(channel, channelId, img = "txt") {
  const metadata = channel?.metadata ?? {};
  const header = channel?.header ?? {};
  const channelTitle = inferChannelTitle(channel, toText(metadata?.title));
  const channelIcon = inferChannelIcon(channel, getChannelAvatar(metadata));
  const context = { channelId, channelTitle, channelIcon };

  const sections = extractSections(channel, context);
  supplementFeedItems(channel, sections, context);

  const allItems = sections.flatMap((section) => section.items);
  const posts = dedupeItems([
    ...sections
      .filter((section) => section.type === "posts")
      .flatMap((section) => section.items),
    ...allItems.filter((item) => item.type === "post"),
  ]);
  const live = dedupeItems([
    ...sections
      .filter((section) => section.type === "live")
      .flatMap((section) => section.items),
    ...allItems.filter((item) => item.isLive || item.isUpcoming),
  ]).filter((item) => item.type !== "post");
  const shorts = dedupeItems([
    ...sections
      .filter((section) => section.type === "shorts")
      .flatMap((section) => section.items),
    ...allItems.filter((item) => item.type === "short"),
  ]);

  const firstVideo = allItems.find(
    (item) => item.type === "video" && item.videoId
  );
  const topVideo = firstVideo
    ? { ...firstVideo }
    : {
        type: "video",
        videoId: "",
        title: "",
        viewCount: "",
        published: "",
        description: "",
        thumbnail: "",
        thumbnailUrl: "",
        icon: "",
        iconUrl: channelIcon,
        url: "",
        isLive: false,
        isUpcoming: false,
        streamStatus: "",
        badges: [],
        metadataRows: [],
      };

  const uploadsPlaylistId = channelId.startsWith("UC")
    ? `UU${channelId.slice(2)}`
    : "";

  // Backward compatible: "playlists" remains a list of HOME shelves.
  // New clients should prefer "sections", which includes an explicit type.
  const playlists = sections
    .filter(
      (section) =>
        !["posts", "live", "shorts", "members"].includes(section.type)
    )
    .map((section) => ({
      title: section.title,
      playlistId:
        section.playlistId ||
        (/^(?:動画|アップロード|videos?|uploads?)$/i.test(section.title)
          ? uploadsPlaylistId
          : ""),
      browseId: section.browseId,
      type: section.type,
      items: section.items,
    }));

  const response = {
    img,
    channelId,
    title: channelTitle,
    avatar: channelIcon,
    banner: getChannelBanner(header),
    videoCount: getChannelVideoCount(header),
    description: toText(metadata?.description),
    topVideo,
    playlists,
    posts,
    live,
    shorts,
    sections,
    uploadsPlaylistId,
  };

  await hydrateImages(response, img);
  return response;
}

// =========================
// API
const videoSortLabels = new Map([
  ["latest", /^(新しい順|Latest|Newest)$/i],
  ["popular", /^(人気の動画|人気順|Popular)$/i],
  ["oldest", /^(古い順|Oldest)$/i],
]);

async function getVideoPage(client, channelId, sort, token, img) {
  const browse = async (params) => (await client.actions.execute("/browse", params)).data;
  let entries;
  if (!token) {
    // YouTube Videos tab. The sort commands are channel-specific.
    const page = await browse({ browseId: channelId, params: "EgZ2aWRlb3PyBgQKAjoA" });
    const tabs = page.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    const grid = tabs.find(t => t.tabRenderer?.selected)?.tabRenderer.content?.richGridRenderer;
    if (!grid) return { items: [], nextToken: null };
    const header = grid.header;
    const chips = header?.chipBarViewModel?.chips || header?.feedFilterChipBarRenderer?.contents || [];
    const chip = chips.map(c => c.chipViewModel || c.chipCloudChipRenderer)
      .find(c => videoSortLabels.get(sort).test(toText(c?.text)));
    if ((sort === "latest" && !chip) || chip?.selected || chip?.isSelected) {
      entries = grid.contents;
    } else {
      const command = chip?.tapCommand?.innertubeCommand || chip?.navigationEndpoint;
      token = command?.continuationCommand?.token;
      if (!token) throw new Error("Sort unavailable");
    }
  }
  if (token) {
    const page = await browse({ continuation: token });
    entries = page.onResponseReceivedActions?.flatMap(action =>
      action.reloadContinuationItemsCommand?.continuationItems ||
      action.appendContinuationItemsAction?.continuationItems || []);
  }
  if (!entries) throw new Error("Missing video page");
  const items = dedupeItems(entries.filter(entry => entry.richItemRenderer)
    .map(entry => normalizeCard(unwrapCard(entry), { channelId, channelTitle: "", channelIcon: "" }))
    .filter(item => item.videoId && item.type === "video"));
  for (const item of items) item.thumbnail = item.thumbnailUrl;
  const nextToken = entries.find(entry => entry.continuationItemRenderer)
    ?.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token || null;
  const result = { items, nextToken };
  await hydrateImageFields(result, encodeImage, { img, signal: getRequestSignal() });
  return result;
}

// GET /api/channel/:id
//
// Query:
//   raw=1                 Raw /browse response
//   img=txt|url|youtube   Base64 images (default), video IDs, or thumbnail URLs
// =========================
app.get(["/api/channel/:id"], imageModeMiddleware, withRequestLimits(async (req, res) => {
  const channelId = String(req.params.id || "").trim();

  if (!channelId) {
    return res.status(400).json({ error: "channel id is required" });
  }

  try {
    const client = await waitForImage(getYoutube(), res.locals.requestSignal);

    const { sort, token } = req.query;
    if (sort !== undefined) {
      if (!videoSortLabels.has(sort) || (token !== undefined &&
          (typeof token !== "string" || token.length > 8192))) {
        return res.status(400).json({ error: "Invalid video sort or token" });
      }
      return res.json(await getVideoPage(client, channelId, sort, token, res.locals.img));
    }

    if (isRawResponseRequested(req.query.raw)) {
      const rawResponse = await client.actions.execute("/browse", {
        browseId: channelId,
      });

      return res
        .status(rawResponse.status_code || 200)
        .json(rawResponse.data ?? rawResponse);
    }

    const channel = await client.getChannel(channelId);
    const response = await buildChannelResponse(
      channel,
      channelId,
      res.locals.img
    );

    return res.json(response);
  } catch (error) {
    if (res.locals.requestSignal.aborted || res.destroyed) return;
    console.error(
      `Channel [${channelId}] fetch failed:`,
      error?.message || error
    );

    return res.status(500).json({
      error: youtubeInitError
        ? "YouTube API initialization failed"
        : "Failed to fetch channel information",
      detail:
        process.env.NODE_ENV === "development"
          ? String(error?.message || error)
          : undefined,
    });
  }
}, { maximumActive: 12, timeoutMs: 45000 }));
export default app;
