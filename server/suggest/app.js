import express from "express";
import https from "node:https";
import { createGoogleSuggestHeaders } from "../shared/youtube-request-config.js";

export function createSuggestApp({
  request = https.request,
  timeoutMs = 10000,
  forbiddenCooldownMs = 5 * 60 * 1000,
  now = Date.now,
} = {}) {
  let upstreamBlockedUntil = 0;
  const app = express.Router();

  app.get(["/api/suggest", "/api/suggest/:keyword"], (req, res) => {
    const keyword = req.query.keyword ?? req.params.keyword;
    if (typeof keyword !== "string" || !keyword.trim()) {
      return res.status(400).json({ error: "keywordクエリが必要です" });
    }

    // The block applies to the upstream host, across keywords and route forms.
    if (now() < upstreamBlockedUntil) {
      return res.set("Cache-Control", "no-store").status(200).json([]);
    }

    const options = {
      hostname: "suggestqueries.google.com",
      path: `/complete/search?${new URLSearchParams({
        client: "firefox", hl: "ja", ds: "yt", q: keyword, oe: "utf-8",
      })}`,
      method: "GET",
      headers: createGoogleSuggestHeaders(),
    };

    let settled = false;
    let upstream;
    const finish = (status, body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!res.destroyed) res.status(status).json(body);
    };
    const timer = setTimeout(() => {
      finish(504, { error: "候補の取得がタイムアウトしました" });
      upstream?.destroy();
    }, timeoutMs);

    try {
      upstream = request(options, (response) => {
        if (settled) {
          response.resume();
          return;
        }
        if (response.statusCode === 403) {
          upstreamBlockedUntil = Math.max(upstreamBlockedUntil, now() + forbiddenCooldownMs);
          console.warn(`Suggest upstream HTTP 403; pausing requests for ${forbiddenCooldownMs}ms`);
          res.set("Cache-Control", "no-store");
          finish(200, []);
          response.resume();
          return;
        }
        if (response.statusCode !== 200) {
          console.error(`Suggest upstream HTTP ${response.statusCode}`);
          finish(502, { error: "候補の取得先でエラーが発生しました" });
          response.resume();
          return;
        }
        response.setEncoding("utf8");
        let data = "";
        response.on("data", (chunk) => {
          data += chunk;
          if (data.length > 1024 * 1024) {
            finish(502, { error: "候補の応答が大きすぎます" });
            upstream.destroy();
          }
        });
        response.on("error", () => finish(502, { error: "候補の受信に失敗しました" }));
        response.on("aborted", () => finish(502, { error: "候補の受信が中断されました" }));
        response.on("end", () => {
          if (settled) return;
          try {
            const payload = JSON.parse(data);
            if (!Array.isArray(payload) || !Array.isArray(payload[1]) ||
                !payload[1].every((item) => typeof item === "string")) {
              throw new Error("Invalid suggestion format");
            }
            finish(200, payload[1]);
          } catch {
            console.error("Suggest upstream returned an invalid response");
            finish(502, { error: "候補の応答を解析できませんでした" });
          }
        });
      });
      upstream.on("error", (error) => {
        if (!settled) console.error("Suggest request error:", error.code || error.message);
        finish(502, { error: "外部リクエストでエラーが発生しました" });
      });
      res.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          upstream.destroy();
        }
      });
      upstream.end();
    } catch {
      finish(502, { error: "外部リクエストでエラーが発生しました" });
      upstream?.destroy();
    }
  });
  return app;
}
