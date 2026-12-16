// Keep requests small even when the API embeds thumbnails in JSON.
const batchSize = 5;
const seconds = { 秒: 1, 分: 60, 時間: 3600, 日: 86400, 週間: 604800, 月: 2592000, 年: 31536000 };
function age(item) {
  if (!item.published) return item.duration === "配信予定" ? -1 : 0;
  const match = item.published.match(/(\d+)\s*(?:か|ヶ)?(秒|分|時間|日|週間|月|年)前/);
  return match ? Number(match[1]) * seconds[match[2]] : Infinity;
}

export function perChannelLimit(count) {
  if (count <= 10) return 30;
  if (count <= 30) return 10;
  if (count <= 60) return 5;
  return 3;
}

export async function subscriptionFeed(id, fetchBatch, signal, onProgress, limit) {
  const ids = [...new Set(id.split("===="))];
  const videos = new Map();
  let failed = 0, lastError, result;
  for (let i = 0; i < ids.length; i += batchSize) {
    if (signal.aborted) throw signal.reason;
    const batch = ids.slice(i, i + batchSize);
    try {
      const data = await fetchBatch(batch.join("===="), limit);
      for (const item of data.items) {
        if (item.videoId) videos.set(item.videoId, item);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = error;
      failed += batch.length;
      continue;
    }
    const items = [...videos.values()].sort((a, b) => age(a) - age(b));
    result = { playlistId: id, items, totalItems: items.length, nextToken: null };
    if (i + batchSize < ids.length) onProgress(result);
  }
  if (!result) throw lastError;
  return { ...result, failed };
}
