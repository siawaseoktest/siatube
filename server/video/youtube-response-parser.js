/**
 * YouTubeのHTML・Innertubeレスポンスから、アプリ向けの動画データを取り出す。
 */
export const formatViewCountText = (text) => {
  if (!text || typeof text !== "string") return text || "";
  const keywords = ["視聴", "待機", "views", "watching"];
  const hasKeyword = keywords.some((kw) => text.includes(kw));
  return hasKeyword ? text : `${text}回視聴`;
};

export const getTextFromRuns = (runs) => {
  return runs?.map((run) => run.text).join("") || null;
};

export const safeGet = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

const isDurationText = (text) =>
  typeof text === "string" && /^\d+(?::[0-5]\d){1,2}$/.test(text.trim());

/**
 * コメント用continuation token抽出
 */
export const extractCommentToken = (data) => {
  const contents =
    data?.contents?.twoColumnWatchNextResults?.results?.results
      ?.contents;

  if (!Array.isArray(contents)) {
    return null;
  }

  for (const section of contents) {
    const sectionContents =
      section?.itemSectionRenderer?.contents;

    if (!Array.isArray(sectionContents)) {
      continue;
    }

    for (const item of sectionContents) {
      const token =
        item?.continuationItemRenderer?.continuationEndpoint
          ?.continuationCommand?.token;

      if (token) {
        return token;
      }
    }
  }

  return null;
};

/**
 * YouTubeのraw itemを互換形式へ変換
 */
export const parseRawItems = (rawItems) => {
  if (!Array.isArray(rawItems)) {
    return [];
  }

  const flattenedItems = rawItems.reduce((acc, item) => {
    if (item?.itemSectionRenderer?.contents) {
      return acc.concat(item.itemSectionRenderer.contents);
    }

    acc.push(item);
    return acc;
  }, []);

  return flattenedItems
    .map((item) => {
      if (item?.lockupViewModel) {
        return parseVideoLockup(item);
      }

      if (item?.compactVideoRenderer) {
        const cvr = item.compactVideoRenderer;
        const duration = [
          cvr.lengthText?.simpleText,
          getTextFromRuns(cvr.lengthText?.runs),
        ].find(isDurationText);
        const isLive = cvr.thumbnailOverlays?.some(
          (overlay) =>
            overlay.thumbnailOverlayTimeStatusRenderer?.style === "LIVE"
        );

        return {
          type: "compact_video",
          videoId: cvr.videoId,
          title: getTextFromRuns(cvr.title?.runs),
          thumbnails: {
            static: cvr.thumbnail?.thumbnails,
          },
          badge: {
            text: duration || (isLive ? "ライブ" : null),
            icon: null,
          },
          playlistId:
            cvr.navigationEndpoint?.watchEndpoint?.playlistId ||
            null,
          channel: {
            name: getTextFromRuns(
              cvr.shortBylineText?.runs
            ),
            id: cvr.shortBylineText?.runs?.[0]
              ?.navigationEndpoint?.browseEndpoint?.browseId,
          },
          stats: {
            views: formatViewCountText(
              getTextFromRuns(cvr.viewCountText?.runs)
            ),
            publishedTime: getTextFromRuns(
              cvr.publishedTimeText?.runs
            ),
          },
        };
      }

      if (item?.continuationItemRenderer) {
        const cir = item.continuationItemRenderer;
        const endpoint = cir.continuationEndpoint;
        const webCmd =
          endpoint?.commandMetadata?.webCommandMetadata;
        const contCmd = endpoint?.continuationCommand;

        return {
          type: "continuation",
          trigger: cir.trigger,
          sendPost: webCmd?.sendPost,
          apiUrl: webCmd?.apiUrl,
          token: contCmd?.token,
          request: contCmd?.request,
        };
      }

      return null;
    })
    .filter(Boolean);
};

/**
 * lockupViewModelを動画データへ変換
 */
export const parseVideoLockup = (item) => {
  const lockup = item?.lockupViewModel;

  if (!lockup) {
    return null;
  }

  const metadataVM =
    lockup.metadata?.lockupMetadataViewModel;

  const contentMetadata =
    metadataVM?.metadata?.contentMetadataViewModel;

  const title = metadataVM?.title?.content;
  const videoId = lockup.contentId;

  const thumbnailViewModel =
    lockup.contentImage?.thumbnailViewModel ||
    lockup.contentImage?.collectionThumbnailViewModel
      ?.primaryThumbnail?.thumbnailViewModel;

  const overlays =
    thumbnailViewModel?.overlays ||
    lockup.contentImage?.overlays ||
    [];

  const thumbnailData =
    thumbnailViewModel?.image?.sources ||
    lockup.contentImage?.image?.sources ||
    [];

  const animatedThumbnail = overlays.find(
    (o) => o.animatedThumbnailOverlayViewModel
  )?.animatedThumbnailOverlayViewModel?.thumbnail?.sources?.[0]
    ?.url;

  const metadataRows =
    contentMetadata?.metadataRows || [];

  const channelRow =
    metadataRows[0]?.metadataParts?.[0];

  const channelName =
    channelRow?.text?.content;

  const channelBadges =
    channelRow?.attachmentRuns?.map((run) => ({
      icon:
        run.element?.type?.imageType?.image?.sources?.[0]
          ?.clientResource?.imageName,
    })) || [];

  const avatarData =
    metadataVM?.image?.decoratedAvatarViewModel
      ?.avatar?.avatarViewModel;

  const channelAvatar =
    avatarData?.image?.sources?.[0]?.url;

  const channelUrl =
    metadataVM?.image?.decoratedAvatarViewModel
      ?.rendererContext?.commandContext
      ?.onTap?.innertubeCommand
      ?.browseEndpoint?.canonicalBaseUrl;

  const statsRow =
    metadataRows[1]?.metadataParts || [];

  const views = formatViewCountText(
    statsRow[0]?.text?.content
  );

  const publishedTime =
    statsRow[1]?.text?.content;

  const badgeViewModels = overlays
    .flatMap((overlay) => [
      ...(overlay.thumbnailOverlayBadgeViewModel?.thumbnailBadges || []),
      ...(overlay.thumbnailBottomOverlayViewModel?.badges || []),
    ])
    .map((badge) => badge.thumbnailBadgeViewModel);

  const badgeViewModel = badgeViewModels.find((badge) =>
    isDurationText(badge?.text)
  );

  const liveBadgeViewModel = badgeViewModels.find(
    (badge) =>
      badge?.badgeStyle === "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE" ||
      badge?.icon?.sources?.some(
        (source) => source.clientResource?.imageName === "LIVE"
      )
  );

  const badgeText =
    badgeViewModel?.text || (liveBadgeViewModel ? "ライブ" : null);

  const badgeIcon =
    (badgeViewModel || liveBadgeViewModel)?.icon?.sources?.[0]
      ?.clientResource?.imageName;

  const playlistId =
    lockup.rendererContext?.commandContext
      ?.onTap?.innertubeCommand
      ?.watchEndpoint?.playlistId;

  return {
    type: "video",
    videoId,
    title,
    thumbnails: {
      static: thumbnailData,
      animated: animatedThumbnail || null,
    },
    badge: {
      text: badgeText,
      icon: badgeIcon || null,
    },
    playlistId: playlistId || null,
    channel: {
      name: channelName,
      url: channelUrl,
      avatar: channelAvatar,
      badges: channelBadges,
      label:
        metadataVM?.image?.decoratedAvatarViewModel
          ?.a11yLabel,
    },
    stats: {
      views,
      publishedTime,
      fullText:
        contentMetadata?.delimiter,
    },
    trackingParams:
      lockup.rendererContext?.loggingContext
        ?.loggingDirectives?.trackingParams,
  };
};
