// YouTube のプレイリストレスポンスは、旧 playlistVideoRenderer 形式と
// 新 lockupViewModel 形式の両方が返り得るため、ここで API 用の形に正規化する。

export function extractText(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value.simpleText === "string") return value.simpleText;
  if (typeof value.content === "string") return value.content;
  if (Array.isArray(value.runs)) {
    return value.runs.map((run) => run?.text || "").join("");
  }
  if (typeof value.text === "string") return value.text;
  return "";
}

function collectPlaylistEntries(contents, result) {
  if (!Array.isArray(contents)) return;

  for (const entry of contents) {
    if (!entry || typeof entry !== "object") continue;

    if (
      entry.playlistVideoRenderer ||
      entry.lockupViewModel ||
      entry.continuationItemRenderer ||
      entry.continuationItemViewModel
    ) {
      result.push(entry);
      continue;
    }

    collectPlaylistEntries(entry.itemSectionRenderer?.contents, result);
    collectPlaylistEntries(entry.playlistVideoListRenderer?.contents, result);
  }
}

export function getInitialPlaylistEntries(json) {
  const result = [];
  const tabs = [
    ...(json?.contents?.twoColumnBrowseResultsRenderer?.tabs || []),
    ...(json?.contents?.singleColumnBrowseResultsRenderer?.tabs || []),
  ];

  for (const tab of tabs) {
    const content = tab?.tabRenderer?.content;
    collectPlaylistEntries(content?.sectionListRenderer?.contents, result);
  }

  return result;
}

export function getContinuationPlaylistEntries(json) {
  const result = [];
  const actions = [
    ...(json?.onResponseReceivedActions || []),
    ...(json?.onResponseReceivedEndpoints || []),
  ];

  for (const action of actions) {
    collectPlaylistEntries(
      action?.appendContinuationItemsAction?.continuationItems,
      result
    );
    collectPlaylistEntries(
      action?.reloadContinuationItemsCommand?.continuationItems,
      result
    );
  }

  return result;
}

export function getTokenFromPlaylistEntries(entries) {
  if (!Array.isArray(entries)) return "";

  for (const entry of entries) {
    const endpoint = entry?.continuationItemRenderer?.continuationEndpoint ??
      entry?.continuationItemViewModel?.continuationCommand?.innertubeCommand;
    const token = endpoint?.continuationCommand?.token;
    if (token) return token;

    const commands = endpoint?.commandExecutorCommand?.commands;
    if (!Array.isArray(commands)) continue;

    for (const command of commands) {
      const commandToken = command?.continuationCommand?.token;
      if (commandToken) return commandToken;
    }
  }

  return "";
}

function getLegacyDuration(video) {
  const lengthText = extractText(video?.lengthText);
  if (lengthText) return lengthText;

  for (const overlay of video?.thumbnailOverlays || []) {
    const duration = extractText(
      overlay?.thumbnailOverlayTimeStatusRenderer?.text
    );
    if (duration) return duration;
  }

  return "";
}

function parseLegacyVideo(video) {
  const videoInfoRuns = video?.videoInfo?.runs || [];

  return {
    videoId: video?.videoId || "",
    title: extractText(video?.title),
    duration: getLegacyDuration(video),
    channelId:
      video?.shortBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint
        ?.browseId || "",
    author: extractText(video?.shortBylineText),
    views: videoInfoRuns[0]?.text || "",
    published: videoInfoRuns[2]?.text || "",
  };
}

function getLockupDuration(lockup) {
  const badgeTexts = [];
  const overlays = lockup?.contentImage?.thumbnailViewModel?.overlays || [];

  for (const overlay of overlays) {
    const badges =
      overlay?.thumbnailBottomOverlayViewModel?.badges || [];
    for (const badge of badges) {
      const text = badge?.thumbnailBadgeViewModel?.text;
      if (typeof text === "string" && text) badgeTexts.push(text);
    }
  }

  return (
    badgeTexts.find((text) => /^\d+(?::\d{2})+$/.test(text)) ||
    badgeTexts.find((text) => /ライブ|配信予定|live|premiere/i.test(text)) ||
    badgeTexts[0] ||
    ""
  );
}

function getChannelId(metadataRows, metadata) {
  for (const row of metadataRows) {
    for (const part of row?.metadataParts || []) {
      for (const commandRun of part?.text?.commandRuns || []) {
        const browseId =
          commandRun?.onTap?.innertubeCommand?.browseEndpoint?.browseId;
        if (browseId) return browseId;
      }
    }
  }

  return (
    metadata?.image?.decoratedAvatarViewModel?.rendererContext?.commandContext
      ?.onTap?.innertubeCommand?.browseEndpoint?.browseId || ""
  );
}

function parseLockupVideo(lockup) {
  if (
    lockup?.contentType &&
    lockup.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO"
  ) {
    return null;
  }

  const metadata = lockup?.metadata?.lockupMetadataViewModel || {};
  const metadataRows =
    metadata?.metadata?.contentMetadataViewModel?.metadataRows || [];
  const authorParts = metadataRows[0]?.metadataParts || [];
  const detailParts = metadataRows
    .slice(1)
    .flatMap((row) => row?.metadataParts || []);
  const detailTexts = detailParts
    .map((part) => part?.text?.content || "")
    .filter(Boolean);
  const videoId =
    lockup?.contentId ||
    lockup?.rendererContext?.commandContext?.onTap?.innertubeCommand
      ?.watchEndpoint?.videoId ||
    "";

  if (!videoId) return null;

  return {
    videoId,
    title: extractText(metadata?.title),
    duration: getLockupDuration(lockup),
    channelId: getChannelId(metadataRows, metadata),
    author: authorParts
      .map((part) => part?.text?.content || "")
      .filter(Boolean)
      .join(" • "),
    views:
      detailTexts.find((text) => /視聴|views?/i.test(text)) ||
      detailTexts[0] ||
      "",
    published:
      detailTexts.find((text) => /前|配信|公開|ago|streamed|premiere/i.test(text)) ||
      detailTexts[1] ||
      "",
  };
}

export function parsePlaylistVideoEntry(entry) {
  if (entry?.playlistVideoRenderer) {
    const video = parseLegacyVideo(entry.playlistVideoRenderer);
    return video.videoId ? video : null;
  }

  if (entry?.lockupViewModel) {
    return parseLockupVideo(entry.lockupViewModel);
  }

  return null;
}

function normalizeVideoCount(value) {
  if (!value) return "";
  const count = String(value).trim();
  if (/本/.test(count)) return count;
  return `${count}本`;
}

export function parsePlaylistMetadata(json) {
  const legacyMetadata = json?.metadata?.playlistMetadataRenderer || {};
  const sidebarItems = json?.sidebar?.playlistSidebarRenderer?.items || [];
  const primary = sidebarItems.find(
    (item) => item?.playlistSidebarPrimaryInfoRenderer
  )?.playlistSidebarPrimaryInfoRenderer;
  const secondary = sidebarItems.find(
    (item) => item?.playlistSidebarSecondaryInfoRenderer
  )?.playlistSidebarSecondaryInfoRenderer;
  const header = json?.header?.playlistHeaderRenderer || {};
  const headerBylines = (header?.byline || []).map((item) =>
    extractText(item?.playlistBylineRenderer?.text)
  );
  const legacyCount = primary?.stats?.[0]?.runs?.[0]?.text || "";
  const modernCount = header?.numVideosText?.runs?.[0]?.text || "";

  return {
    title: legacyMetadata.title || extractText(header?.title),
    author:
      extractText(
        secondary?.videoOwner?.videoOwnerRenderer?.title
      ) || extractText(header?.ownerText),
    description:
      legacyMetadata.description || extractText(header?.descriptionText),
    totalItems: normalizeVideoCount(legacyCount || modernCount),
    lastUpdated:
      primary?.stats?.[2]?.runs?.[1]?.text ||
      headerBylines.find((text) => /更新|updated/i.test(text)) ||
      "",
    views:
      extractText(primary?.stats?.[1]) || extractText(header?.viewCountText),
  };
}
