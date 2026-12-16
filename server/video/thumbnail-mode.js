import { isRawResponseRequested } from "../shared/raw-response.js";

export function getThumbnailMode(req) {
  let id = req.params.id;
  try {
    id = decodeURIComponent(id);
  } catch {
    // 既存のルートと同様、デコードできないIDはそのまま扱う。
  }
  const params = { img: req.query.img };
  const [videoId, ...pairs] = id.split(/====|==p==|&/);
  for (const pair of pairs) {
    const [key, value] = pair.split(/==i==|=/);
    if (key === "img") params[key] = value;
  }
  const parameter = ["url", "txt", "youtube"].includes(params.img)
    ? `img=${params.img}`
    : null;
  return {
    videoId,
    parameter,
    mode: params.img === "youtube"
      ? "youtube"
      : params.img === "url" ? "url" : "txt",
  };
}

// キャッシュより先に適用し、キャッシュヒットもリクエストごとに記録する。
export function thumbnailModeMiddleware(req, res, next) {
  const { videoId, parameter, mode } = getThumbnailMode(req);
  res.locals.thumbnailMode = mode;
  let logged = false;
  const log = () => {
    if (logged) return;
    logged = true;
    if (videoId) console.log(`${videoId}${parameter ? ` ${parameter}` : ""}`);
  };
  res.once("finish", log);
  res.once("close", log);

  if (!isRawResponseRequested(req.query.raw)) {
    const originalJson = res.json.bind(res);
    res.json = (body) => originalJson({ ...body, img: mode });
  }
  next();
}

export function setRelatedThumbnailIds(relatedVideos) {
  for (const video of relatedVideos) {
    const id = video.videoId || null;
    video.thumbnail = id;
    video.thumbnails = video.thumbnails?.length
      ? video.thumbnails.map((thumbnail) => ({ ...thumbnail, url: id }))
      : [{ url: id }];
  }
}
