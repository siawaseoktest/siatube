import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { getThumbnailMode, setRelatedThumbnailIds, thumbnailModeMiddleware } from "./thumbnail-mode.js";
import { createResponseCacheMiddleware, ResponseCacheStore } from "./response-cache.js";

const videoId = "abcdefghijk";

test("thumbnail mode accepts query and all existing embedded parameter formats", () => {
  for (const [query, mode, parameter] of [
    [{}, "txt", null],
    [{ img: "txt" }, "txt", "img=txt"],
    [{ img: "url" }, "url", "img=url"],
    [{ img: "youtube" }, "youtube", "img=youtube"],
    [{ mig: "url" }, "txt", null],
    [{ img: "other" }, "txt", null],
    [{ img: "txt", mig: "url" }, "txt", "img=txt"],
  ]) {
    assert.deepEqual(getThumbnailMode({ params: { id: videoId }, query }), {
      videoId, mode, parameter,
    });
  }
  for (const suffix of ["&img=url", "&img==i==url", "====img==i==url", "==p==img==i==url"]) {
    assert.deepEqual(getThumbnailMode({ params: { id: videoId + suffix }, query: {} }), {
      videoId, mode: "url", parameter: "img=url",
    });
  }
  for (const suffix of ["&mig=url", "&mig==i==url", "====mig==i==url", "==p==mig==i==url"]) {
    assert.deepEqual(getThumbnailMode({ params: { id: videoId + suffix }, query: {} }), {
      videoId, mode: "txt", parameter: null,
    });
  }
  for (const suffix of ["&img=youtube", "&img==i==youtube", "====img==i==youtube", "==p==img==i==youtube"]) {
    assert.deepEqual(getThumbnailMode({ params: { id: videoId + suffix }, query: {} }), {
      videoId, mode: "youtube", parameter: "img=youtube",
    });
  }
});

test("ID mode replaces every related video thumbnail, including entries beyond the fetch limit", () => {
  const videos = Array.from({ length: 101 }, () => ({
    videoId,
    thumbnail: "https://example.test/image.jpg",
    thumbnails: [{ url: "first", width: 120 }, { url: "second" }],
    channelAvatar: "avatar",
  }));
  videos.push({ videoId: "lmnopqrstuv", thumbnails: [] });
  setRelatedThumbnailIds(videos);
  for (const video of videos) {
    assert.equal(video.thumbnail, video.videoId);
    assert.ok(video.thumbnails.every((thumbnail) => thumbnail.url === video.videoId));
  }
  assert.equal(videos[0].thumbnails[0].width, 120);
  assert.equal(videos[0].channelAvatar, "avatar");
});

test("JSON mode, cache separation, hit logging, missing parameters, and raw responses", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  const app = express();
  let handled = 0;
  app.get("/video/:id", thumbnailModeMiddleware,
    createResponseCacheMiddleware(new ResponseCacheStore(1024 * 1024, 60000)),
    (req, res) => {
      handled++;
      if (req.query.raw === "true") return res.type("text/plain").send("original raw response");
      const thumbnails = {
        url: videoId,
        txt: "data:image/jpeg;base64,aGVsbG8=",
        youtube: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
      res.json({ thumbnail: thumbnails[res.locals.thumbnailMode] });
    });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/video/${videoId}`;
  for (const query of ["", "?img=txt", "?img=url", "?mig=url", "?img=youtube"]) {
    const mode = query === "?img=url" ? "url" : query === "?img=youtube" ? "youtube" : "txt";
    for (const cache of ["MISS", "HIT"]) {
      const response = await fetch(base + query);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-cache"), cache);
      assert.deepEqual(await response.json(), {
        thumbnail: mode === "url" ? videoId
          : mode === "txt" ? "data:image/jpeg;base64,aGVsbG8="
          : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        img: mode,
      });
    }
  }
  assert.equal(handled, 5);
  assert.deepEqual(logs, [videoId, videoId,
    `${videoId} img=txt`, `${videoId} img=txt`,
    `${videoId} img=url`, `${videoId} img=url`,
    videoId, videoId,
    `${videoId} img=youtube`, `${videoId} img=youtube`]);
  const raw = await fetch(`${base}?img=url&raw=true`);
  assert.equal(await raw.text(), "original raw response");
});
