/**
 * Self-check for `TrackArtwork` revoked-blob recovery logic after minimize trim or eviction.
 */
export {};

import {
  isDisplayedBlobBitmapLost,
  shouldRebuildCandidatesOnRevokedBlob,
} from "./trackArtworkRecovery";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

// 1. Candidate list seeded from cached `blob:` must rebuild rather than staying pinned.
equal(
  shouldRebuildCandidatesOnRevokedBlob(["blob:cached-1"], 0),
  true,
  "rebuilds candidate list when active candidate is a cached blob",
);
equal(
  shouldRebuildCandidatesOnRevokedBlob(["https://cdn/1.jpg", "https://cdn/2.jpg"], 2),
  false,
  "keeps exhausted direct ladder intact when blob came from proxiedArtworkUrl",
);

// 2. Plain CDN URLs never trigger revoked-blob recovery.
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "https://cdn/cover.jpg",
    isArtworkLoaded: true,
    blobAlive: false,
    imgComplete: true,
    imgNaturalWidth: 0,
  }),
  false,
  "ignores non-blob URLs",
);

// 3. Alive blobs never trigger recovery.
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "blob:live-1",
    isArtworkLoaded: true,
    blobAlive: true,
    imgComplete: true,
    imgNaturalWidth: 544,
  }),
  false,
  "ignores live blobs",
);

// 4. Revoked blob whose GPU bitmap survived restore stays displayed with zero refetch.
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "blob:trimmed-1",
    isArtworkLoaded: true,
    blobAlive: false,
    imgComplete: true,
    imgNaturalWidth: 544,
  }),
  false,
  "keeps intact decoded bitmap after trim without refetch",
);

// 5. Revoked blob whose bitmap was dropped while hidden (naturalWidth === 0 or unloaded) recovers.
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "blob:trimmed-2",
    isArtworkLoaded: true,
    blobAlive: false,
    imgComplete: true,
    imgNaturalWidth: 0,
  }),
  true,
  "recovers when browser marks revoked blob broken (naturalWidth === 0)",
);
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "blob:trimmed-3",
    isArtworkLoaded: true,
    blobAlive: false,
    imgComplete: false,
    imgNaturalWidth: 0,
  }),
  true,
  "recovers previously loaded blob whose decoded state was discarded while hidden",
);

// 6. Lazy offscreen image that never started decoding waits for viewport/onError.
equal(
  isDisplayedBlobBitmapLost({
    currentArtworkUrl: "blob:trimmed-lazy",
    isArtworkLoaded: false,
    blobAlive: false,
    imgComplete: false,
    imgNaturalWidth: 0,
  }),
  false,
  "defers recovery for unloaded lazy image until it enters viewport",
);

console.log("trackArtworkRecovery: ok");
