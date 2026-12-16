import express from "express";
import zlib from "zlib";
import https from "https";
import {
  REQUEST_CLIENTS,
  createCommentContext,
  createCommentHeaders,
} from "../shared/youtube-request-config.js";
import { isRawResponseRequested } from "../shared/raw-response.js";

const app = express.Router();



// YouTube Constants

// --- Helpers ---

function createContext() {
  return createCommentContext();
}

function deepWalk(obj, callback) {
  if (!obj || typeof obj !== "object") return;

  callback(obj);

  for (const key of Object.keys(obj)) {
    deepWalk(obj[key], callback);
  }
}

function decodeResponseBody(buffer, encoding) {
  switch (encoding) {
    case "br": return zlib.brotliDecompressSync(buffer);
    case "gzip": return zlib.gunzipSync(buffer);
    case "deflate": return zlib.inflateSync(buffer);
    default: return buffer;
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error("Failed to parse JSON response");
  }
}

function normalizeCount(str) {
  if (!str) return 0;
  const cleaned = String(str).replace(/[^\d.万億]/g, "");

  if (cleaned.includes("万")) return Math.round(parseFloat(cleaned) * 10000);
  if (cleaned.includes("億")) return Math.round(parseFloat(cleaned) * 100000000);

  return Number(cleaned) || 0;
}

// --- Request ---

function makeRequest(videoId, body) {
  return new Promise((resolve, reject) => {
    const json = JSON.stringify(body);
    const gzippedBody = zlib.gzipSync(json);

    const req = https.request(
      {
        hostname: "www.youtube.com",
        path: "/youtubei/v1/next?prettyPrint=false",
        method: "POST",
        headers: createCommentHeaders(videoId, gzippedBody.length),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));

        res.on("end", () => {
          try {
            const compressed = Buffer.concat(chunks);
            const decoded = decodeResponseBody(compressed, res.headers["content-encoding"]);
            resolve(safeJsonParse(decoded.toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.on("error", reject);
    req.write(gzippedBody);
    req.end();
  });
}

// --- Parsers ---

function extractCommentTokens(data) {
  let items = null;
  const panels = data?.engagementPanels || [];

  for (const panel of panels) {
    const renderer = panel?.engagementPanelSectionListRenderer;
    if (renderer?.panelIdentifier !== "engagement-panel-comments-section") continue;

    items = renderer?.header?.engagementPanelTitleHeaderRenderer?.menu?.sortFilterSubMenuRenderer?.subMenuItems;
    if (items?.length) break;
  }

  // The watch-page comment token exposes its sort menu in the comments header.
  if (!items?.length) {
    deepWalk(data, (obj) => {
      const headerItems = obj?.commentsHeaderRenderer?.sortMenu?.sortFilterSubMenuRenderer?.subMenuItems;
      if (!items?.length && headerItems?.length) items = headerItems;
    });
  }

  if (!items?.length) return null;

  const tokens = { topToken: null, newToken: null, selectedSort: null };
  for (const item of items) {
    const sort = item?.title === "人気順" ? "top" : item?.title === "新しい順" ? "new" : null;
    if (!sort) continue;
    const token = item?.serviceEndpoint?.continuationCommand?.token;
    if (token) tokens[sort === "new" ? "newToken" : "topToken"] = token;
    if (item.selected) tokens.selectedSort = sort;
  }

  return tokens;
}

function extractContinuations(data) {
  const result = { nextCommentsContinuation: null, replies: {} };

  // Reply continuations
  deepWalk(data, (obj) => {
    const thread = obj?.commentThreadRenderer;
    if (!thread) return;

    const commentId = thread?.commentViewModel?.commentViewModel?.commentId || thread?.comment?.commentRenderer?.commentId;
    if (!commentId) return;

    const contents = thread?.replies?.commentRepliesRenderer?.contents || [];
    for (const item of contents) {
      const token = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (token) result.replies[commentId] = token;
    }
  });

  // Next page continuations
  deepWalk(data, (obj) => {
    const renderer = obj?.continuationItemRenderer;
    if (!renderer) return;

    const endpoint = renderer?.continuationEndpoint;
    const token = endpoint?.continuationCommand?.token;
    if (!token) return;

    const requestType = endpoint?.continuationCommand?.request || endpoint?.continuationCommand?.requestType;
    const trigger = renderer?.trigger;
    const targetId = renderer?.targetId || "";

    if (targetId.startsWith("comment-replies-item-")) return;

    if (requestType === "CONTINUATION_REQUEST_TYPE_WATCH_NEXT" || trigger === "CONTINUATION_TRIGGER_ON_ITEM_SHOWN") {
      result.nextCommentsContinuation = token;
    }
  });

  // Fallback next page continuation
  if (!result.nextCommentsContinuation) {
    deepWalk(data, (obj) => {
      const token = obj?.continuationCommand?.token;
      if (token && (token.includes("comments-section") || token.includes("engagement-panel-comments-section"))) {
        result.nextCommentsContinuation = token;
      }
    });
  }

  return result;
}

function applyEmoji(content) {
  let text = content?.content || "";
  if (!Array.isArray(content?.attachmentRuns)) return text;

  const sorted = [...content.attachmentRuns].sort((a, b) => b.startIndex - a.startIndex);

  for (const attachment of sorted) {
    const emoji = attachment?.element?.properties?.accessibilityProperties?.label;
    if (!emoji) continue;

    const { startIndex, length } = attachment;
    text = text.slice(0, startIndex) + emoji + text.slice(startIndex + length);
  }

  return text;
}

function extractCommentsFromFramework(data, replyMap = {}) {
  const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
  const comments = [];

  for (const mutation of mutations) {
    const payload = mutation?.payload?.commentEntityPayload;
    if (!payload) continue;

    const props = payload?.properties || {};
    const author = payload?.author || {};
    const toolbar = payload?.toolbar || {};
    const commentId = props?.commentId || null;
    const repliesRaw = toolbar.replyCount || "0";

    comments.push({
      entityKey: mutation.entityKey,
      commentId,
      text: applyEmoji(props?.content || {}),
      publishedTime: props.publishedTime || null,
      replyLevel: props.replyLevel || 0,
      author: {
        channelId: author.channelId || null,
        name: author.displayName || null,
        avatar: author.avatarThumbnailUrl || null,
        verified: author.isVerified || false,
        creator: author.isCreator || false,
        artist: author.isArtist || false,
      },
      likes: {
        text: toolbar.likeCountNotliked || "0",
        count: normalizeCount(toolbar.likeCountNotliked),
      },
      replies: {
        text: repliesRaw,
        count: normalizeCount(repliesRaw),
      },
      toolbar: {
        likeCountA11y: toolbar.likeCountA11y || null,
        replyCountA11y: toolbar.replyCountA11y || null,
        stateKey: props.toolbarStateKey || null,
      },
      replyContinuation: replyMap[commentId] || null,
    });
  }

  return comments;
}

function extractCommentsCount(data) {
  return data?.onResponseReceivedEndpoints?.[0]
    ?.reloadContinuationItemsCommand?.continuationItems?.[0]
    ?.commentsHeaderRenderer?.countText?.runs?.[0]?.text ?? null;
}

// --- Core API Functions ---

async function fetchInitialComments(videoId, sort = "top") {
  const initialData = await makeRequest(videoId, { context: createContext(), videoId });
  const tokens = extractCommentTokens(initialData);

  if (!tokens) throw new Error("Comment token not found");

  const continuation = sort === "new" ? tokens.newToken : tokens.topToken;
  if (!continuation) throw new Error("Sort continuation missing");

  return fetchContinuation(videoId, continuation, { mode: "initial", sort });
}

async function fetchContinuation(videoId, continuation, extra = {}) {
  let response = await makeRequest(videoId, { context: createContext(), continuation });
  const initialCommentsCount = extractCommentsCount(response);

  if (extra.sort) {
    const tokens = extractCommentTokens(response);
    if (tokens && tokens.selectedSort !== extra.sort) {
      const sortContinuation = extra.sort === "new" ? tokens.newToken : tokens.topToken;
      if (!sortContinuation) throw new Error("Sort continuation missing");
      if (sortContinuation !== continuation) {
        continuation = sortContinuation;
        response = await makeRequest(videoId, { context: createContext(), continuation });
      }
    }
  }

  const continuations = extractContinuations(response);
  const comments = extractCommentsFromFramework(response, continuations.replies);

  return {
    ...extra,
    continuation,
    nextContinuation: continuations.nextCommentsContinuation,
    commentsCount: extractCommentsCount(response) ?? initialCommentsCount,
    comments,
    raw: response,
  };
}

async function fetchReplies(videoId, continuation) {
  const response = await makeRequest(videoId, { context: createContext(), continuation });
  const continuations = extractContinuations(response);
  const comments = extractCommentsFromFramework(response, continuations.replies);

  return {
    continuation,
    nextContinuation: continuations.nextCommentsContinuation,
    comments,
    raw: response,
  };
}

// --- Endpoints ---

app.get(["/api/comment", "/api/comment/comments", "/api/comments", "/comment/comments"], async (req, res) => {
  try {
    const { videoId, sort = "top", continuation } = req.query;

    if (!videoId) {
      return res.status(400).json({ error: "videoId is required" });
    }

    if (sort !== "top" && sort !== "new") {
      return res.status(400).json({ error: "sort must be 'top' or 'new'" });
    }

    const result = continuation
      ? await fetchContinuation(videoId, continuation, { mode: "continuation", sort: req.query.sort })
      : await fetchInitialComments(videoId, sort);

    if (isRawResponseRequested(req.query.raw)) {
      return res.json(result.raw);
    }

    res.json({
      success: true,
      mode: result.mode,
      videoId,
      ...(result.sort && { sort: result.sort }),
      continuation: result.continuation,
      nextContinuation: result.nextContinuation,
      fetchedAt: new Date().toISOString(),
      CommentsCount: result.comments.length,
      ...(continuation && { totalComments: result.commentsCount }),
      comments: result.comments,
    });
  } catch (err) {
    console.error("[Comments API Error]", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});

app.get(["/api/comment/replies", "/api/replies", "/comment/replies"], async (req, res) => {
  try {
    const { videoId, continuation } = req.query;

    if (!videoId || !continuation) {
      return res.status(400).json({ error: "videoId and continuation are required" });
    }

    const result = await fetchReplies(videoId, continuation);

    if (isRawResponseRequested(req.query.raw)) {
      return res.json(result.raw);
    }

    res.json({
      success: true,
      videoId,
      continuation: result.continuation,
      nextContinuation: result.nextContinuation,
      fetchedAt: new Date().toISOString(),
      totalReplies: result.comments.length,
      replies: result.comments,
    });
  } catch (err) {
    console.error("[Replies API Error]", err.message);
    res.status(500).json({ error: "Internal server error" });
  }
});
export default app;
