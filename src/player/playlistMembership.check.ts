/**
 * Self-check for the remembered-membership store.
 */
export {};

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message = ""): void {
  check(actual === expected, `${message} expected ${String(expected)}, got ${String(actual)}`);
}

function deepEqual(actual: unknown, expected: unknown): void {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

const store = new Map<string, string>();
Object.assign(globalThis, {
  window: {},
  localStorage: {
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
});

const {
  clearLegacyPlaylistMembership,
  clearMembershipForAccountPrefix,
  forgetTrackInPlaylist,
  isTrackKnownInPlaylist,
  reconcilePlaylistTrackMembership,
  reconcileTrackPlaylists,
  rememberTrackInPlaylist,
  setMembershipAccountScope,
} = await import("./playlistMembership.ts");

const track = (id: string) => ({ id, source: "youtube", title: id, artist: "" }) as never;
const playlist = (id: string) => ({ id, title: id }) as never;

// Unknown until something tells us otherwise.
equal(isTrackKnownInPlaylist(track("a"), playlist("p1")), false);

rememberTrackInPlaylist(track("a"), playlist("p1"));
equal(isTrackKnownInPlaylist(track("a"), playlist("p1")), true);
equal(isTrackKnownInPlaylist(track("a"), playlist("p2")), false);
equal(isTrackKnownInPlaylist(track("b"), playlist("p1")), false);

// A second playlist joins the same track rather than replacing it.
rememberTrackInPlaylist(track("a"), playlist("p2"));
equal(isTrackKnownInPlaylist(track("a"), playlist("p1")), true);
equal(isTrackKnownInPlaylist(track("a"), playlist("p2")), true);

// Recording twice is a no-op, not a duplicate.
rememberTrackInPlaylist(track("a"), playlist("p2"));
deepEqual(JSON.parse(store.get("ytc-playlist-membership-v1")!).a, ["p1", "p2"]);

forgetTrackInPlaylist(track("a"), playlist("p1"));
equal(isTrackKnownInPlaylist(track("a"), playlist("p1")), false);
equal(isTrackKnownInPlaylist(track("a"), playlist("p2")), true);

// Pruning drops the oldest tracks and keeps the newest, including the one just written.
for (let index = 0; index < 1200; index += 1) {
  rememberTrackInPlaylist(track(`t${index}`), playlist("p1"));
}
const pruned = JSON.parse(store.get("ytc-playlist-membership-v1")!);
equal(Object.keys(pruned).length, 1000);
equal(isTrackKnownInPlaylist(track("t1199"), playlist("p1")), true);
equal(isTrackKnownInPlaylist(track("t0"), playlist("p1")), false);

// Legacy cleanup removes unscoped key.
clearLegacyPlaylistMembership();
equal(store.has("ytc-playlist-membership-v1"), false);

// Scoped multi-account isolation + authoritative reconciliation.
setMembershipAccountScope("slotA--chan1");
rememberTrackInPlaylist(track("s1"), playlist("VLPL1"));
equal(isTrackKnownInPlaylist(track("s1"), playlist("PL1")), true, "VL prefix normalized");

// Reconcile drops PL1 when YouTube reports only PL2.
reconcileTrackPlaylists(track("s1"), ["PL2"]);
equal(isTrackKnownInPlaylist(track("s1"), playlist("PL1")), false);
equal(isTrackKnownInPlaylist(track("s1"), playlist("PL2")), true);

// Full playlist snapshot reconciliation adds missing tracks and drops removed ones.
reconcilePlaylistTrackMembership(playlist("PL2"), [track("s2")]);
equal(isTrackKnownInPlaylist(track("s1"), playlist("PL2")), false);
equal(isTrackKnownInPlaylist(track("s2"), playlist("PL2")), true);

// Switching accounts isolates ticks; removing account prefix cleans only that account.
setMembershipAccountScope("slotB--chan1");
equal(isTrackKnownInPlaylist(track("s2"), playlist("PL2")), false);
rememberTrackInPlaylist(track("s2"), playlist("PL9"));

clearMembershipForAccountPrefix("slotA--");
setMembershipAccountScope("slotA--chan1");
equal(isTrackKnownInPlaylist(track("s2"), playlist("PL2")), false);
setMembershipAccountScope("slotB--chan1");
equal(isTrackKnownInPlaylist(track("s2"), playlist("PL9")), true);

console.log("playlistMembership: ok");
