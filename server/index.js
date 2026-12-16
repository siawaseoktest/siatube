import express from "express";
import { fileURLToPath } from "node:url";
import search from "./search/index.js";
import channel from "./channel/index.js";
import playlist from "./playlist/index.js";
import comments from "./comment/index.js";
import video, { closeVideo } from "./video/index.js";
import { createSuggestApp } from "./suggest/app.js";
import stream from "./stream.js";

const app = express();
app.disable("x-powered-by");
app.get("/health", (_req, res) => res.json({ status: "ok" }));
app.use("/api/stream", stream);
app.use(search, channel, playlist, comments, video, createSuggestApp());

let trend;
app.get("/api/trend", async (_req, res) => {
  if (!trend || trend.expires < Date.now()) {
    try {
      const response = await fetch("https://raw.githubusercontent.com/ajgpw/youtubedata/refs/heads/main/trend-base64.json",
        { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error();
      trend = { data: await response.json(), expires: Date.now() + 600000 };
    } catch {
      if (!trend) return res.status(502).json({ error: "Trend data unavailable" });
    }
  }
  res.json(trend.data);
});
app.get("/exec", (req, res) => {
  const q = req.query;
  for (const key of ["video", "stream", "stream2", "channel", "playlist"]) {
    if (q[key]) return res.redirect("/api/" + (key === "stream2" ? "stream" : key) + "/" + encodeURIComponent(q[key]));
  }
  if (q.q) return res.redirect("/api/search?q=" + encodeURIComponent(q.q));
  if (q.comments) return res.redirect("/api/comments?videoId=" + encodeURIComponent(q.comments));
  if ("trend" in q) return res.redirect("/api/trend");
  res.status(400).json({ error: "Invalid parameters" });
});
app.use("/api", (_req, res) => res.status(404).json({ error: "Unknown API" }));
const dist = fileURLToPath(new URL("../client/dist/", import.meta.url));
app.use(express.static(dist));
app.get("/{*path}", (_req, res) => res.sendFile("index.html", { root: dist }));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: "Request failed" });
});

const host = process.env.HOST || "127.0.0.1";
const server = app.listen(Number(process.env.PORT || 3000), host, () => {
  console.log("SiaTube listening on", host, server.address().port);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(async () => {
    await closeVideo();
    process.exit(0);
  }));
}
