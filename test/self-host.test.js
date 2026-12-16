import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import stream, { streamData } from "../server/stream.js";
import { normalizeStreamFormats, extractSubtitleTracks } from "../client/src/services/api/siatubeAdapters.js";

test("stream responses expose only player data", () => {
  const data = streamData({ formats: [
    { url: "https://example.test/movie", acodec: "aac", vcodec: "avc1", http_headers: { Cookie: "private" } },
    { url: "https://example.test/audio", acodec: "opus", vcodec: "none", language: "ja" },
    { url: "https://example.test/video", acodec: "none", vcodec: "vp9" },
    { url: "https://example.test/blocked", has_drm: true, vcodec: "avc1" },
  ], subtitles: { ja: [{ ext: "vtt", url: "https://example.test/ja" }] } });
  assert.deepEqual(normalizeStreamFormats(data).map(f => [f.hasVideo, f.hasAudio]),
    [[true, true], [true, false], [false, true]]);
  assert.equal(extractSubtitleTracks(data)[0].src, "https://example.test/ja");
  assert.doesNotMatch(JSON.stringify(data), /private|blocked/);
});

test("stream status omits IDs and invalid input is rejected before extraction", async t => {
  const app = express();
  app.use("/api/stream", stream);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/api/stream/";
  assert.equal((await fetch(url + "invalid")).status, 400);
  assert.deepEqual(await (await fetch(url + "status")).json(), { status: "ok", processing: { count: 0 } });
});
