// Bound accepted requests and work without creating an unlimited waiting queue.
export function createRequestLimit(maximum) {
  let active = 0;
  return {
    acquire() {
      if (active >= maximum) return null;
      active++;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          active--;
        }
      };
    },
  };
}

// Start only a fixed number of workers. Cancel and settle siblings on failure,
// so a rejected request cannot leave background fetches consuming its slot.
export async function mapWithConcurrency(items, maximum, mapper, parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;
  const result = new Array(items.length);
  let cursor = 0;
  let failure;
  const workers = Array.from({ length: Math.min(maximum, items.length) }, async () => {
    try {
      while (cursor < items.length) {
        signal.throwIfAborted();
        const index = cursor++;
        result[index] = await mapper(items[index], index, signal);
      }
    } catch (error) {
      if (!failure) failure = error;
      controller.abort(error);
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
  return result;
}

export function normalizePlaylistIds(idString, maximum) {
  const ids = idString.split("====");
  if (ids.length > maximum) {
    const error = new Error(`At most ${maximum} playlist IDs are allowed`);
    error.statusCode = 400;
    throw error;
  }
  const result = [...new Set(ids.map((value) => {
    const id = value.trim();
    return id.startsWith("UC") ? "UU" + id.slice(2) : id;
  }))];
  if (result.some((id) => !id || id.length > 128)) {
    const error = new Error("Invalid playlist ID");
    error.statusCode = 400;
    throw error;
  }
  return result;
}
