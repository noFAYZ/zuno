/**
 * Pure recovery predicates for `TrackArtwork` when an owned `blob:` URL is revoked
 * during minimize trim or LRU budget eviction.
 */

export function shouldRebuildCandidatesOnRevokedBlob(
  artworkCandidates: readonly string[],
  artworkIndex: number,
): boolean {
  return Boolean(artworkCandidates[artworkIndex]?.startsWith("blob:"));
}

export interface DisplayedBlobCheckInput {
  currentArtworkUrl?: string;
  isArtworkLoaded: boolean;
  blobAlive: boolean;
  imgComplete: boolean;
  imgNaturalWidth: number;
}

/**
 * Detects a mounted `<img>` pointing at a revoked `blob:` URL whose decoded bitmap
 * backing was dropped (for example by WebView2 low-memory mode while hidden) without
 * firing a fresh `error` event upon restore.
 */
export function isDisplayedBlobBitmapLost(input: DisplayedBlobCheckInput): boolean {
  if (!input.currentArtworkUrl?.startsWith("blob:")) return false;
  if (input.blobAlive) return false;
  if (!input.imgComplete) return input.isArtworkLoaded;
  return input.imgNaturalWidth === 0;
}
