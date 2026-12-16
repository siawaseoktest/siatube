import assert from "node:assert/strict";
import test from "node:test";
import { parseRawItems } from "./youtube-response-parser.js";

test("parses compact videos and continuation items", () => {
  const items = parseRawItems([
    {
      compactVideoRenderer: {
        videoId: "abcdefghijk",
        title: { runs: [{ text: "動画タイトル" }] },
        thumbnail: { thumbnails: [{ url: "https://example.test/thumbnail" }] },
        lengthText: { simpleText: "1:23" },
        shortBylineText: { runs: [{ text: "チャンネル" }] },
        viewCountText: { runs: [{ text: "123" }] },
      },
    },
    {
      continuationItemRenderer: {
        continuationEndpoint: {
          continuationCommand: { token: "next-token" },
        },
      },
    },
  ]);

  assert.equal(items[0].videoId, "abcdefghijk");
  assert.equal(items[0].badge.text, "1:23");
  assert.equal(items[0].stats.views, "123回視聴");
  assert.equal(items[1].token, "next-token");
});

test("reads related video duration from the current bottom overlay", () => {
  const items = parseRawItems([
    {
      lockupViewModel: {
        contentId: "abcdefghijk",
        contentImage: {
          thumbnailViewModel: {
            overlays: [
              {
                thumbnailOverlayBadgeViewModel: {
                  thumbnailBadges: [
                    { thumbnailBadgeViewModel: { text: "New" } },
                  ],
                },
              },
              {
                thumbnailBottomOverlayViewModel: {
                  badges: [
                    {
                      thumbnailBadgeViewModel: {
                        text: "3:24",
                        icon: {
                          sources: [
                            { clientResource: { imageName: "MUSIC" } },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  ]);

  assert.equal(items[0].badge.text, "3:24");
  assert.equal(items[0].badge.icon, "MUSIC");
});

test("does not use a New badge as the duration", () => {
  const items = parseRawItems([
    {
      lockupViewModel: {
        contentId: "abcdefghijk",
        contentImage: {
          thumbnailViewModel: {
            overlays: [
              {
                thumbnailOverlayBadgeViewModel: {
                  thumbnailBadges: [
                    { thumbnailBadgeViewModel: { text: "New" } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  ]);

  assert.equal(items[0].badge.text, null);
});

test("labels a live station without a duration", () => {
  const items = parseRawItems([
    {
      lockupViewModel: {
        contentId: "abcdefghijk",
        contentImage: {
          collectionThumbnailViewModel: {
            primaryThumbnail: {
              thumbnailViewModel: {
                overlays: [
                  {
                    thumbnailBottomOverlayViewModel: {
                      badges: [
                        {
                          thumbnailBadgeViewModel: {
                            text: "STATION",
                            badgeStyle: "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE",
                            icon: {
                              sources: [
                                { clientResource: { imageName: "LIVE" } },
                              ],
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
  ]);

  assert.equal(items[0].badge.text, "ライブ");
  assert.equal(items[0].badge.icon, "LIVE");
});

test("labels a compact live video without a duration", () => {
  const items = parseRawItems([
    {
      compactVideoRenderer: {
        videoId: "abcdefghijk",
        thumbnailOverlays: [
          { thumbnailOverlayTimeStatusRenderer: { style: "LIVE" } },
        ],
      },
    },
  ]);

  assert.equal(items[0].badge.text, "ライブ");
});
