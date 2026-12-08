import { dataUrlToBlob } from "./mediaBlob.ts";

const MAX_DECODED_MEDIA_ENTRIES = 8;

type CachedBroadcastBlob = {
  dataUrl: string;
  mimeType: string;
  blob: Blob;
};

const decodedBroadcastMediaCache = new Map<string, CachedBroadcastBlob>();

/** Decodes a broadcast media data URL once and reuses its Blob across recipients. */
export function decodeBroadcastMediaBlob(
  mediaId: string,
  dataUrl: string,
  mimeType = "application/octet-stream",
  maxBytes = 14 * 1024 * 1024
): Blob {
  const existing = decodedBroadcastMediaCache.get(mediaId);
  if (
    existing &&
    existing.dataUrl === dataUrl &&
    existing.mimeType === mimeType
  ) {
    return existing.blob;
  }

  const decodedBlob = dataUrlToBlob(dataUrl, mimeType, maxBytes);
  if (decodedBroadcastMediaCache.has(mediaId)) {
    decodedBroadcastMediaCache.delete(mediaId);
  } else if (decodedBroadcastMediaCache.size >= MAX_DECODED_MEDIA_ENTRIES) {
    const oldestKey = decodedBroadcastMediaCache.keys().next().value;
    if (oldestKey !== undefined) {
      decodedBroadcastMediaCache.delete(oldestKey);
    }
  }

  decodedBroadcastMediaCache.set(mediaId, {
    dataUrl,
    mimeType,
    blob: decodedBlob,
  });
  return decodedBlob;
}

/** Clears the decoded broadcast media Blob cache (intended for test isolation). */
export function clearBroadcastMediaBlobCache(): void {
  decodedBroadcastMediaCache.clear();
}
