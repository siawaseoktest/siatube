function toText(value) {
  if (typeof value === "string") return value;
  return value?.content || value?.simpleText ||
    value?.runs?.map((run) => run.text || "").join("") || "";
}

function metadataTexts(metadata) {
  return (metadata?.contentMetadataViewModel?.metadataRows || [])
    .flatMap((row) => row.metadataParts || [])
    .map((part) => part.text || part.avatarStack?.avatarStackViewModel?.text)
    .filter(Boolean);
}

function browseId(value) {
  return value?.rendererContext?.commandContext?.onTap?.innertubeCommand
    ?.browseEndpoint?.browseId || "";
}

function textChannelId(text) {
  return text?.commandRuns?.map((run) =>
    run.onTap?.innertubeCommand?.browseEndpoint?.browseId
  ).find((id) => id?.startsWith("UC")) || "";
}

function textBadges(text) {
  const badges = [];
  for (const run of text?.attachmentRuns || []) {
    for (const source of run.element?.type?.imageType?.image?.sources || []) {
      const name = source.clientResource?.imageName;
      if (name === "AUDIO_BADGE") badges.push("公式アーティスト チャンネル");
      if (name === "CHECK_CIRCLE" || name === "CHECK_CIRCLE_FILLED") {
        badges.push("確認済み");
      }
    }
  }
  return [...new Set(badges)];
}

const SUBSCRIBER_COUNT = /登録者数|subscribers?/i;
const VIDEO_COUNT = /\d[\d,.万億]*\s*(?:本|videos?)/i;
const VIEW_COUNT = /回視聴|回再生|人が視聴中|views?|watching/i;
const PUBLISHED_TIME = /(?:秒|分|時間|日|週間|週|か月|ヶ月|月|年)\s*前|配信済み|前に配信|ago|streamed|premiered/i;

/**
 * YouTubeの検索結果JSONから動画、ショート、再生リスト、チャンネル情報を抽出する関数
 */
export function extractYouTubeData(json) {
  const items = [];
  let continuationToken = null;

  // 1ページ目、または2ページ目の構造からヒット件数を取得（2ページ目以降は含まれないことが多い）
  const estimatedResults =
    toText(json?.estimatedResults) || null;

  // 1ページ目と2ページ目（onResponseReceivedCommands）の両方の targetId に対応
  const targetId =
    json?.targetId ||
    json?.responseContext?.serviceTrackingParams?.[0]?.params?.find(
      (p) => p.key === "targetId"
    )?.value ||
    json?.onResponseReceivedCommands?.[0]?.appendContinuationItemsAction?.targetId || // 2ページ目用パス
    null;

  const parseViewCount = (fullText, shortText) => {
    const full = fullText || shortText || "";
    const short = shortText || fullText || "";
    const match = full.replace(/,/g, "").match(/([0-9.]+)\s*(万|億|[KMB])?/i);
    const multipliers = { 万: 10000, 億: 100000000, K: 1000, M: 1000000, B: 1000000000 };
    const raw = match
      ? String(Math.floor(Number(match[1]) * (multipliers[match[2]?.toUpperCase()] || 1)))
      : "";

    return { full, short, raw };
  };

  function traverse(obj) {
    if (!obj || typeof obj !== "object") return;

    // 次のページ（3ページ目、4ページ目...）のためのトークン取得
    // 2ページ目の continuationItems の末尾にあるトークンもこれで自動キャッチします
    if (obj.continuationItemRenderer) {
      const token =
        obj.continuationItemRenderer?.continuationEndpoint?.continuationCommand
          ?.token;

      if (token) continuationToken = token;
      return;
    }

    if (obj.officialCardViewModel) {
      const card = obj.officialCardViewModel;
      const header = card.header?.pageHeaderViewModel;
      const title = header?.title?.dynamicTextViewModel;
      const image = header?.image?.contentPreviewImageViewModel;
      const metadata = header?.metadata;
      const texts = metadataTexts(metadata).map(toText);
      // Read the channel's own header, never an embedded video's owner.
      const channelId = browseId(card) || browseId(title) || browseId(image) ||
        browseId(metadata?.contentMetadataViewModel);
      if (channelId.startsWith("UC")) {
        items.push({
          type: "channel",
          channelId,
          channelName: toText(title?.text),
          handle: texts.find((text) => text.startsWith("@")) || "",
          channelIcons: image?.image?.sources || [],
          description: toText(header?.description?.descriptionPreviewViewModel?.description),
          subscriberCount: texts.find((text) => SUBSCRIBER_COUNT.test(text)) || "",
          videoCount: texts.find((text) => VIDEO_COUNT.test(text)) || "",
          badges: textBadges(title?.text),
        });
      }
      // The official card also contains videos and playlists in display order.
      traverse(card.contents);
      return;
    }

    if (obj.channelRenderer) {
      const channel = obj.channelRenderer;
      let subscriberText = "";
      let videoCountText = "";
      let handleText = "";

      const text1 = toText(channel.videoCountText);
      const text2 = toText(channel.subscriberCountText);

      [text1, text2].forEach((t) => {
        if (SUBSCRIBER_COUNT.test(t)) subscriberText = t;
        else if (VIDEO_COUNT.test(t)) videoCountText = t;
        else if (t.startsWith("@")) handleText = t;
      });

      const description =
        toText(channel.descriptionSnippet);

      items.push({
        type: "channel",
        channelId: channel.channelId || "",
        channelName:
          channel.title?.simpleText ||
          channel.title?.runs?.map((r) => r.text).join("") ||
          "",
        handle: handleText,
        channelIcons: channel.thumbnail?.thumbnails || [],
        description: description,
        subscriberCount: subscriberText,
        videoCount: videoCountText,
        badges: (channel.ownerBadges || [])
          .map((b) => b.metadataBadgeRenderer?.tooltip)
          .filter(Boolean),
      });
      return;
    }

    // 1ページ目でも、2ページ目の appendContinuationItemsAction の奥にあっても自動でここにヒットします
    if (obj.videoRenderer) {
      const v = obj.videoRenderer;
      const ownerRun =
        v.ownerText?.runs?.[0] || v.longBylineText?.runs?.[0] || {};

      let channelIcons = [];
      if (
        v.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer
          ?.thumbnail?.thumbnails
      ) {
        channelIcons =
          v.channelThumbnailSupportedRenderers.channelThumbnailWithLinkRenderer
            .thumbnail.thumbnails;
      } else if (
        v.avatar?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image
          ?.sources
      ) {
        channelIcons =
          v.avatar.decoratedAvatarViewModel.avatar.avatarViewModel.image
            .sources;
      }

      items.push({
        type: "video",
        videoId: v.videoId || "",
        title: toText(v.title),
        thumbnails: v.thumbnail?.thumbnails || [],
        duration: v.lengthText?.simpleText || "",
        badges: (v.badges || [])
          .map((b) => b.metadataBadgeRenderer?.label)
          .filter(Boolean),
        viewCounts: parseViewCount(
          v.viewCountText?.simpleText,
          v.shortViewCountText?.simpleText
        ),
        publishedTime: v.publishedTimeText?.simpleText || "",
        playlistId: v.navigationEndpoint?.watchEndpoint?.playlistId || null,
        channelId: ownerRun.navigationEndpoint?.browseEndpoint?.browseId || "",
        channelName: ownerRun.text || "",
        channelIcons: channelIcons,
        channelBadges: (v.ownerBadges || [])
          .map((b) => b.metadataBadgeRenderer?.tooltip)
          .filter(Boolean),
      });
      return;
    }

    if (obj.lockupViewModel && [
      "LOCKUP_CONTENT_TYPE_VIDEO", "LOCKUP_CONTENT_TYPE_STATION",
    ].includes(obj.lockupViewModel.contentType)) {
      const video = obj.lockupViewModel;
      const metadata = video.metadata?.lockupMetadataViewModel;
      const texts = metadataTexts(metadata?.metadata);
      const owner = texts.find((text) => textChannelId(text));
      const thumbnail = video.contentImage?.thumbnailViewModel ||
        video.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel;
      const badgeTexts = (thumbnail?.overlays || []).flatMap((overlay) =>
        overlay.thumbnailBottomOverlayViewModel?.badges ||
        overlay.thumbnailOverlayBadgeViewModel?.thumbnailBadges || []
      ).map((badge) => toText(badge.thumbnailBadgeViewModel?.text)).filter(Boolean);
      const watch = video.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint ||
        video.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand?.watchEndpoint;
      const avatar = metadata?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel;
      const duration = badgeTexts.find((text) => /^\d+(?::\d{2}){1,2}$/.test(text)) || "";
      const viewText = texts.map(toText).find((text) => VIEW_COUNT.test(text)) || "";
      items.push({
        type: "video",
        videoId: video.contentId || watch?.videoId || "",
        title: toText(metadata?.title),
        thumbnails: thumbnail?.image?.sources || [],
        duration,
        badges: badgeTexts.filter((text) => text !== duration),
        viewCounts: parseViewCount(null, viewText),
        publishedTime: texts.map(toText).find((text) => PUBLISHED_TIME.test(text)) || "",
        playlistId: watch?.playlistId || null,
        channelId: textChannelId(owner),
        channelName: toText(owner),
        channelIcons: avatar?.image?.sources || [],
        channelBadges: textBadges(owner),
      });
      return;
    }

    if (obj.shortsLockupViewModel || obj.reelItemRenderer) {
      const isNewUi = !!obj.shortsLockupViewModel;
      const shorts = obj.shortsLockupViewModel || obj.reelItemRenderer;

      const videoId = isNewUi
        ? shorts.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
        : shorts.videoId;
      const title = isNewUi
        ? shorts.overlayMetadata?.primaryText?.content
        : shorts.headline?.simpleText || shorts.headline?.runs?.[0]?.text;
      const thumbnails = isNewUi
        ? shorts.thumbnailViewModel?.thumbnailViewModel?.image?.sources ||
          shorts.onTap?.innertubeCommand?.reelWatchEndpoint?.thumbnail
            ?.thumbnails
        : shorts.thumbnail?.thumbnails;
      const viewTextShort = isNewUi
        ? shorts.overlayMetadata?.secondaryText?.content
        : shorts.viewCountText?.simpleText;

      items.push({
        type: "shorts",
        videoId: videoId || "",
        title: title || "",
        thumbnails: thumbnails || [],
        duration: "",
        badges: [],
        viewCounts: parseViewCount(null, viewTextShort),
        publishedTime: "",
        playlistId: null,
        channelId: "",
        channelName: "",
        channelIcons: [],
        channelBadges: [],
      });
      return;
    }

    if (
      (obj.lockupViewModel &&
        obj.lockupViewModel.contentType === "LOCKUP_CONTENT_TYPE_PLAYLIST") ||
      obj.playlistRenderer
    ) {
      const isNewUi = !!obj.lockupViewModel;
      const playlist = obj.lockupViewModel || obj.playlistRenderer;

      let videoId = "",
        title = "",
        thumbnails = [],
        videoCountText = "",
        playlistId = "",
        channelId = "",
        channelName = "";

      if (isNewUi) {
        const metadata = playlist.metadata?.lockupMetadataViewModel;
        const texts = metadataTexts(metadata?.metadata);
        const owner = texts.find((text) => textChannelId(text));
        videoId =
          playlist.itemPlayback?.inlinePlayerData?.onSelect?.innertubeCommand
            ?.watchEndpoint?.videoId ||
          playlist.rendererContext?.commandContext?.onTap?.innertubeCommand
            ?.watchEndpoint?.videoId || "";
        title =
          playlist.metadata?.lockupMetadataViewModel?.title?.content || "";
        thumbnails =
          playlist.contentImage?.collectionThumbnailViewModel?.primaryThumbnail
            ?.thumbnailViewModel?.image?.sources || [];
        channelName = toText(owner || texts[0]);
        channelId = textChannelId(owner);
        videoCountText = texts.map(toText).find((text) => VIDEO_COUNT.test(text)) || "";
        playlistId = playlist.contentId || "";
      } else {
        videoId = playlist.navigationEndpoint?.watchEndpoint?.videoId || "";
        title = toText(playlist.title);
        thumbnails = playlist.thumbnails?.[0]?.thumbnails ||
          playlist.thumbnail?.thumbnails || [];
        videoCountText = toText(playlist.videoCountText) || String(playlist.videoCount ?? "");
        playlistId = playlist.playlistId || "";
        channelId =
          playlist.shortBylineText?.runs?.[0]?.navigationEndpoint
            ?.browseEndpoint?.browseId || "";
        channelName = playlist.shortBylineText?.runs?.[0]?.text || "";
      }

      items.push({
        type: "playlist",
        videoId,
        title,
        thumbnails,
        duration: "",
        badges: ["再生リスト"],
        viewCounts: {
          full: videoCountText,
          short: videoCountText,
          raw: videoCountText.replace(/[^0-9]/g, ""),
        },
        publishedTime: "",
        playlistId,
        channelId,
        channelName,
        channelIcons: [],
        channelBadges: [],
      });
      return;
    }

    // 再帰的にオブジェクトの全キー、配列の全要素を掘り下げる
    if (Array.isArray(obj)) {
      for (const v of obj) traverse(v);
    } else {
      for (const k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) traverse(obj[k]);
      }
    }
  }

  try {
    traverse(json);
  } catch (e) {
    console.error("extract error:", e);
  }

  return {
    items,
    continuationToken,
    estimatedResults,
    targetId,
  };
}
