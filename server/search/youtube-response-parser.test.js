import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { extractYouTubeData } from "./youtube-response-parser.js";

// Reduced from the live Japanese search response for ミセスグリーンアップル.
const fixture = JSON.parse(await readFile(
  new URL("./fixtures/mrs-green-apple.json", import.meta.url), "utf8"
));
const channelId = "UCpFgmZm65yOU5X-hmWkWjuw";

test("official artist card becomes a channel followed by its mixed search results", () => {
  const result = extractYouTubeData(fixture);
  assert.deepEqual(Object.keys(result).sort(), [
    "continuationToken", "estimatedResults", "items", "targetId",
  ]);
  assert.deepEqual(result.items.map((item) => item.type), [
    "channel", "playlist", "video", "video", "shorts", "video",
  ]);
  assert.deepEqual(result.items[0], {
    type: "channel",
    channelId,
    channelName: "Mrs. GREEN APPLE",
    handle: "@MrsGREENAPPLE_Official",
    channelIcons: fixture.contents[0].officialCardViewModel.header
      .pageHeaderViewModel.image.contentPreviewImageViewModel.image.sources,
    description: "Mrs. GREEN APPLE Official YouTube Channel",
    subscriberCount: "チャンネル登録者数 679万人",
    videoCount: "928 本の動画",
    badges: ["公式アーティスト チャンネル"],
  });
  assert.equal(result.continuationToken, "next-page");
  assert.equal(result.estimatedResults, "100");
  assert.equal(result.targetId, null);
});

test("modern videos and stations preserve the video response shape and channel ownership", () => {
  const { items } = extractYouTubeData(fixture);
  const video = items[2];
  const legacy = items[3];
  const station = items[5];
  assert.deepEqual(Object.keys(video).sort(), Object.keys(legacy).sort());
  assert.equal(video.videoId, "wfCcs0vLysk");
  assert.equal(video.title, "Mrs. GREEN APPLE - インフェルノ（Inferno）");
  assert.equal(video.duration, "3:42");
  assert.deepEqual(video.badges, []);
  assert.equal(video.channelId, channelId);
  assert.equal(video.channelName, "Mrs. GREEN APPLE");
  assert.equal(video.viewCounts.raw, "370000000");
  assert.equal(video.publishedTime, "7 年前");
  assert.equal(video.playlistId, "RDwfCcs0vLysk");
  assert.ok(video.thumbnails.length > 0);
  assert.deepEqual(Object.keys(station).sort(), Object.keys(legacy).sort());
  assert.equal(station.type, "video");
  assert.equal(station.videoId, "ovhB2g13uPk");
  assert.equal(station.channelId, channelId);
  assert.equal(station.channelName, "Mrs. GREEN APPLE");
  assert.deepEqual(station.channelBadges, ["公式アーティスト チャンネル"]);
  assert.ok(station.channelIcons.length > 0);
  assert.ok(station.thumbnails.length > 0);
  assert.equal(station.duration, "");
  assert.deepEqual(station.badges, ["ステーション"]);
});

test("modern mixes and Shorts keep separate types and playable IDs", () => {
  const { items } = extractYouTubeData(fixture);
  assert.equal(items[1].type, "playlist");
  assert.equal(items[1].playlistId, "RDEMX34fctbVSPWQp64-WXPGCQ");
  assert.equal(items[1].videoId, "QjrkrVmC-8M");
  assert.equal(items[1].title, "ミックスリスト - Mrs. GREEN APPLE");
  assert.ok(items[1].thumbnails.length > 0);
  assert.equal(items[4].type, "shorts");
  assert.equal(items[4].videoId, "xFCfn-fXm7o");
  assert.equal(items[4].viewCounts.raw, "220000");
  assert.ok(items[4].thumbnails.length > 0);
});

test("official channel IDs can come from header links without a card-level link", () => {
  for (const source of ["title", "image", "metadata"]) {
    const input = structuredClone(fixture);
    const card = input.contents[0].officialCardViewModel;
    const header = card.header.pageHeaderViewModel;
    delete card.rendererContext;
    if (source !== "title") delete header.title.dynamicTextViewModel.rendererContext;
    if (source !== "image") delete header.image.contentPreviewImageViewModel.rendererContext;
    if (source !== "metadata") delete header.metadata.contentMetadataViewModel.rendererContext;
    assert.equal(extractYouTubeData(input).items[0].channelId, channelId, source);
  }
});

test("an incomplete official header does not misidentify the embedded video's owner", () => {
  const input = structuredClone(fixture);
  const card = input.contents[0].officialCardViewModel;
  delete card.header;
  delete card.rendererContext;
  const result = extractYouTubeData(input);
  assert.ok(result.items.every((item) => item.type !== "channel"));
  assert.equal(result.items[0].type, "playlist");
  assert.equal(result.items[1].videoId, "wfCcs0vLysk");
});

test("legacy channels, playlists and Shorts retain their fields", () => {
  const thumbnail = { url: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg" };
  const { items } = extractYouTubeData({ contents: [
    { channelRenderer: {
      channelId,
      title: { simpleText: "Mrs. GREEN APPLE" },
      subscriberCountText: { simpleText: "@MrsGREENAPPLE_Official" },
      videoCountText: { runs: [{ text: "チャンネル登録者数 " }, { text: "679万人" }] },
      thumbnail: { thumbnails: [thumbnail] },
      descriptionSnippet: { simpleText: "公式チャンネル" },
      ownerBadges: [{ metadataBadgeRenderer: { tooltip: "公式アーティスト チャンネル" } }],
    } },
    { playlistRenderer: {
      playlistId: "PLtest",
      title: { runs: [{ text: "公式" }, { text: "プレイリスト" }] },
      thumbnails: [{ thumbnails: [thumbnail] }],
      videoCount: "12",
      navigationEndpoint: { watchEndpoint: { videoId: "abcdefghijk" } },
      shortBylineText: { runs: [{ text: "Mrs. GREEN APPLE",
        navigationEndpoint: { browseEndpoint: { browseId: channelId } },
      }] },
    } },
    { reelItemRenderer: {
      videoId: "short-video",
      headline: { simpleText: "ショート" },
      thumbnail: { thumbnails: [thumbnail] },
      viewCountText: { simpleText: "1,234 回視聴" },
    } },
  ] });
  assert.equal(items[0].handle, "@MrsGREENAPPLE_Official");
  assert.equal(items[0].subscriberCount, "チャンネル登録者数 679万人");
  assert.equal(items[0].description, "公式チャンネル");
  assert.deepEqual(items[0].badges, ["公式アーティスト チャンネル"]);
  assert.equal(items[1].type, "playlist");
  assert.equal(items[1].playlistId, "PLtest");
  assert.equal(items[1].title, "公式プレイリスト");
  assert.equal(items[1].videoId, "abcdefghijk");
  assert.deepEqual(items[1].thumbnails, [thumbnail]);
  assert.equal(items[1].viewCounts.raw, "12");
  assert.equal(items[1].channelId, channelId);
  assert.equal(items[2].type, "shorts");
  assert.equal(items[2].viewCounts.raw, "1234");
});

test("modern playlists read owner commands and the count part rather than its row's first part", () => {
  const input = structuredClone(fixture);
  const playlist = input.contents[0].officialCardViewModel.contents[0]
    .horizontalShelfViewModel.items[0].lockupViewModel;
  playlist.metadata.lockupMetadataViewModel.metadata.contentMetadataViewModel.metadataRows = [
    { metadataParts: [
      { text: { content: "Mrs. GREEN APPLE", commandRuns: [{ onTap: {
        innertubeCommand: { browseEndpoint: { browseId: channelId } },
      } }] } },
      { text: { content: "12 本の動画" } },
    ] },
  ];
  const item = extractYouTubeData(input).items[1];
  assert.equal(item.channelId, channelId);
  assert.equal(item.channelName, "Mrs. GREEN APPLE");
  assert.deepEqual(item.viewCounts, {
    full: "12 本の動画", short: "12 本の動画", raw: "12",
  });
});

test("continuation pages use the same parser and retain their next token and target", () => {
  const result = extractYouTubeData({
    estimatedResults: { simpleText: "100" },
    onResponseReceivedCommands: [{ appendContinuationItemsAction: {
      targetId: "search-feed",
      continuationItems: fixture.contents,
    } }],
  });
  assert.equal(result.items[0].type, "channel");
  assert.equal(result.items[0].channelId, channelId);
  assert.equal(result.continuationToken, "next-page");
  assert.equal(result.targetId, "search-feed");
  assert.equal(result.estimatedResults, "100");
});
