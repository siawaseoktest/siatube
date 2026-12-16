import { Router } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { binary } from "./binary.js";

const run = promisify(execFile);
const pending = new Map();
const router = Router();

function captions(groups) {
  return Object.fromEntries(Object.entries(groups || {}).map(([language, items]) => [
    language, { captions: items.filter(item => item.ext === "vtt").map(({ name, ext, url }) => ({ name, ext, url })) },
  ]));
}

export function streamData(info) {
  const streams = { muxed: [], videoOnly: [], audioByLanguage: Object.create(null) };
  const m3u8 = { list: [] };
  for (const format of info.formats || []) {
    const { url, protocol, ext, width, height, fps, vcodec, acodec, resolution, language, tbr, filesize } = format;
    if (!url?.startsWith("https://") || format.has_drm) continue;
    const stream = { url, protocol, ext, width, height, fps, vcodec, acodec, resolution,
      language, bitrate: Math.round((tbr || 0) * 1000), filesize, formatId: format.format_id };
    const video = vcodec && vcodec !== "none";
    const audio = acodec && acodec !== "none";
    if (protocol?.startsWith("m3u8")) m3u8.list.push(stream);
    else if (video && audio) streams.muxed.push(stream);
    else if (video) streams.videoOnly.push(stream);
    else if (audio) (streams.audioByLanguage[language || "und"] ??= { streams: [] }).streams.push(stream);
  }
  return { streams, m3u8, subtitles: {
    manualByLanguage: captions(info.subtitles), automaticByLanguage: captions(info.automatic_captions),
  } };
}

async function extract(id) {
  const { stdout } = await run(binary, [
    "--ignore-config", "--no-playlist", "--no-cache-dir", "--dump-single-json",
    "--js-runtimes", "node", "https://www.youtube.com/watch?v=" + id,
  ], { timeout: 25000, maxBuffer: 16 * 1024 * 1024 });
  return streamData(JSON.parse(stdout));
}

router.get("/status", (_req, res) => {
  res.set("Cache-Control", "no-store").json({ status: "ok", processing: { count: pending.size } });
});
router.param("id", (req, res, next, id) => {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: "Invalid video ID" });
  next();
});
router.get("/youtubeeducation/:id", (req, res) => {
  const params = new URLSearchParams(process.env.YOUTUBE_EDUCATION_PARAMS || "");
  const host = params.size ? "www.youtubeeducation.com" : "www.youtube.com";
  res.json({ url: "https://" + host + "/embed/" + req.params.id + "?" + params });
});
router.get(["/:id", "/:id/type2"], async (req, res) => {
  const { id } = req.params;
  if (!pending.has(id)) {
    if (pending.size >= 3) return res.status(429).json({ error: "Stream server busy" });
    pending.set(id, extract(id).finally(() => pending.delete(id)));
  }
  try {
    res.set("Cache-Control", "no-store").json(await pending.get(id));
  } catch {
    res.status(502).json({ error: "yt-dlp could not retrieve this video" });
  }
});
export default router;
