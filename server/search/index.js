import { createApiResponseCache } from "../shared/api-response-cache.js";
import express from "express";
import { extractYouTubeData } from "./youtube-response-parser.js";
import { imageModeMiddleware } from "../shared/image-mode.js";
import { createImageEncoder, hydrateImageFields } from "../shared/image-base64.js";
import {
  REQUEST_CLIENTS,
  createSearchHeaders,
} from "../shared/youtube-request-config.js";
import { isRawResponseRequested } from "../shared/raw-response.js";
import { withRequestLimits } from "../shared/request-limits.js";

const app = express.Router();
const encodeImage = createImageEncoder();


const apiResponseCache = createApiResponseCache();
app.use("/api/search", apiResponseCache);


// ==========================================
// API エンドポイント
// ==========================================
app.get(["/api/search", "/api/search/:q"], imageModeMiddleware, withRequestLimits(async (req, res) => {
  const signal = res.locals.requestSignal;
  try {
    const q = req.query.q || req.params.q;
    const token = req.query.token;

    if (!q && !token) {
      return res.status(400).json({
        error: "Bad Request",
        message: "query parameter 'q' or 'token' is required",
      });
    }

    // 1. YouTube API Fetch
    const url = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
    const body = {
      context: {
        client: {
          hl: "ja",
          gl: "JP",
          clientName: "WEB",
          clientVersion: REQUEST_CLIENTS.search.clientVersion,
          platform: "DESKTOP",
          utcOffsetMinutes: 540,
        },
        user: { lockedSafetyMode: false },
        request: { useSsl: true },
      },
    };

    if (token) {
      body.continuation = token; // 2ページ目以降は単にトークンを渡すだけでOK
    } else {
      body.query = q;
    }

    const refererQuery = q ? encodeURIComponent(String(q)) : "";
    const referer = `https://www.youtube.com/results?search_query=${refererQuery}`;

    const raw = isRawResponseRequested(req.query.raw);
    const requestOptions = {
      method: "POST",
      headers: createSearchHeaders(referer),
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      transform: raw ? "json" : "search",
      service: "search",
    };
    const local = await fetch(url, requestOptions);
    const data = local.ok ? await local.json() : null;
    const response = { status: local.status, data: raw || !data ? data : extractYouTubeData(data) };

    if (response.status < 200 || response.status >= 300) {
      console.error(`YouTube API responded with status: ${response.status}`);
      return res.status(502).json({
        error: "Bad Gateway",
        message: "Failed to fetch data from upstream service.",
      });
    }

    const json = response.data;

    if (raw) {
      return res.status(200).json(json);
    }

    // 2. JSON Parse + Extract (1ページ目も2ページ目以降も共通でパースする)
    const parsedData = json;

    // Select one thumbnail before converting all thumbnails and icons to Base64.
    if (parsedData.items && parsedData.items.length > 0) {
      for (const item of parsedData.items) {
        if (Array.isArray(item.thumbnails) && item.thumbnails.length > 0) {
          const lastThumbnail = item.thumbnails[item.thumbnails.length - 1];

          if (lastThumbnail && lastThumbnail.url) {
            let imgUrl = lastThumbnail.url;
            if (imgUrl.startsWith("//")) {
              imgUrl = "https:" + imgUrl;
            }
            item.thumbnails = [{ ...lastThumbnail, url: imgUrl }];
          }
        }
      }
    }

    parsedData.img = res.locals.img;
    await hydrateImageFields(parsedData, encodeImage, { img: res.locals.img, signal });
    return res.status(200).json(parsedData);
  } catch (error) {
    if (res.destroyed || signal.aborted) return;
    if (error.name === "TimeoutError") {
      return res.status(504).json({ error: "Upstream request timed out" });
    }
    console.error("Internal Server Error:", error);

    const errorResponse = { error: "Internal Server Error" };
    if (process.env.NODE_ENV === "development") {
      errorResponse.message = error.message;
    }

    return res.status(500).json(errorResponse);
  }
}, { maximumActive: 48, timeoutMs: 30000 }));
export default app;
