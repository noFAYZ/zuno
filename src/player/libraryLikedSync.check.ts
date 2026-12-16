/**
 * Self-check verifying that refreshing or paging Liked Songs (`LM`) in LibraryController
 * synchronizes `library.likedSongs` so songs liked or unliked on another device reflect
 * their heart/like rating immediately.
 */
export {};

const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

const { LibraryController } = await import("./LibraryController");

const makeTrack = (id: string) => ({
  id,
  source: "youtube" as const,
  title: `Track ${id}`,
  artist: "Artist",
});

const oldLiked = makeTrack("t_old");
const remoteLiked = makeTrack("t_remote");
const thirdLiked = makeTrack("t_third");
const likedPlaylist = {
  id: "LM",
  title: "Liked Songs",
  owner: "YouTube Music",
  kind: "liked-songs" as const,
};

let playlistTracksResult = [remoteLiked, oldLiked];
let page1Result = { tracks: [remoteLiked], hasMore: true, nextPageKey: "p2" };
let page2Result = { tracks: [oldLiked], hasMore: false };

const dataSource = {
  async getLibrary() {
    return {
      account: { name: "User A", artworkUrl: undefined },
      albums: [],
      artists: [],
      playlists: [],
      likedSongsPlaylist: likedPlaylist,
      likedSongs: [oldLiked],
      librarySongs: [],
      recentlyPlayed: [],
    };
  },
  async getPlaylistTracks() {
    return playlistTracksResult;
  },
  async getPlaylistTrackPage(_playlist: unknown, pageKey?: string) {
    return pageKey === "p2" ? page2Result : page1Result;
  },
  async setTrackRating() {
    // Dislike succeeds remotely.
  },
};

const controller = new LibraryController(dataSource as never);
await controller.refresh();
equal(controller.isTrackLiked("t_old"), true, "initial liked track is liked");
equal(controller.isTrackLiked("t_remote"), false, "remote liked track is initially unliked");

// Mark `t_remote` locally disliked earlier, then like it on another device and refresh LM.
await controller.setTrackRating(remoteLiked, "dislike");
equal(controller.getTrackRating("t_remote"), "dislike", "dislike recorded locally");

await controller.getPlaylistTracks(likedPlaylist, undefined, { forceRefresh: true });
equal(controller.isTrackLiked("t_remote"), true, "refreshing LM marks newly added track as liked");
equal(controller.getTrackRating("t_remote"), "like", "refreshing LM overrides prior local dislike");

// Unliking a track on another device and refreshing LM removes its liked state.
playlistTracksResult = [remoteLiked];
await controller.getPlaylistTracks(likedPlaylist, undefined, { forceRefresh: true });
equal(controller.isTrackLiked("t_old"), false, "unliked track removed after full LM refresh");

// Multi-page page 1 (`hasMore: true`) merges new likes without dropping already-known likes on later pages.
page1Result = { tracks: [thirdLiked], hasMore: true, nextPageKey: "p2" };
await controller.getPlaylistTrackPage(likedPlaylist);
equal(controller.isTrackLiked("t_third"), true, "partial page 1 adds newly liked track");
equal(controller.isTrackLiked("t_remote"), true, "partial page 1 preserves liked tracks from later pages");

// Completing all pages allows exact replacement of likedSongs.
controller.syncLikedSongsSnapshot([thirdLiked], { replace: true });
equal(controller.isTrackLiked("t_third"), true, "complete snapshot keeps remaining track");
equal(controller.isTrackLiked("t_remote"), false, "complete snapshot clears removed track");

console.log("libraryLikedSync: ok");
