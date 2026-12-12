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
  getLegacyPlaylistMembershipCount,
  getLegacyPlaylistMembershipSummary,
  getMembershipAccountScope,
  isTrackKnownInPlaylist,
  migrateLegacyPlaylistMembership,
  migrateLegacyPlaylistMembershipDetailed,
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

// Non-destructive legacy playlist membership migration copies v1 into active v2 scope.
store.set("ytc-playlist-membership-v1", JSON.stringify({ leg1: ["PL_OLD_1"], leg2: ["PL_OLD_2"] }));
equal(getLegacyPlaylistMembershipCount(), 2, "counts legacy v1 membership tracks");
const copiedCount = migrateLegacyPlaylistMembership();
equal(copiedCount, 2, "copies legacy v1 membership tracks into active v2 scope");
equal(isTrackKnownInPlaylist(track("leg1"), playlist("PL_OLD_1")), true, "migrated track is known in active scope");
equal(store.has("ytc-playlist-membership-v1"), true, "migration keeps v1 key intact");

clearLegacyPlaylistMembership();
equal(getLegacyPlaylistMembershipCount(), 0, "independent clear removes v1 membership");

// Signed-out ("guest") or null scope must never ingest private v1 playlist membership.
store.set("ytc-playlist-membership-v1", JSON.stringify({ legPriv: ["PL_PRIV"] }));
setMembershipAccountScope("guest");
equal(getMembershipAccountScope(), "guest", "tracks active scope");
const guestResult = migrateLegacyPlaylistMembershipDetailed();
equal(guestResult.status, "signed-out", "blocks v1 membership migration in guest scope");
equal(guestResult.importedCount, 0);
equal(store.has("ytc-playlist-membership-v2:guest"), false, "never writes v1 membership to guest key");

setMembershipAccountScope(null);
const nullScopeResult = migrateLegacyPlaylistMembershipDetailed();
equal(nullScopeResult.status, "signed-out", "blocks v1 membership migration without signed-in scope");

// Corrupt v1 JSON reports corrupt without throwing and reports summary accurately.
setMembershipAccountScope("slotB--chan1");
store.set("ytc-playlist-membership-v1", "{corrupt-json");
const corruptSummary = getLegacyPlaylistMembershipSummary();
equal(corruptSummary.hasRawKey, true);
equal(corruptSummary.corrupt, true);
equal(migrateLegacyPlaylistMembershipDetailed().status, "corrupt", "reports corrupt v1 membership safely");

// Storage APIs failing in privacy mode must not throw on reads/writes or misreport migration.
store.set("ytc-playlist-membership-v1", JSON.stringify({ legPriv: ["PL_PRIV2"] }));
const originalStorage = (globalThis as Record<string, unknown>).localStorage;
(globalThis as Record<string, unknown>).localStorage = {
  get length() {
    throw new Error("SecurityError: storage disabled");
  },
  key: () => {
    throw new Error("SecurityError: storage disabled");
  },
  getItem: () => {
    throw new Error("SecurityError: storage disabled");
  },
  setItem: () => {
    throw new Error("QuotaExceededError: storage disabled");
  },
  removeItem: () => {
    throw new Error("SecurityError: storage disabled");
  },
};

equal(getLegacyPlaylistMembershipSummary().storageError, true, "reports storage failure safely");
equal(
  migrateLegacyPlaylistMembershipDetailed().status,
  "storage-failed",
  "reports storage failure when privacy mode blocks reading v1",
);
// Normal playback membership calls keep working in memory even if storage throws.
rememberTrackInPlaylist(track("privacy-t1"), playlist("PL_PRIV_MEM"));
equal(isTrackKnownInPlaylist(track("privacy-t1"), playlist("PL_PRIV_MEM")), true, "keeps session memory fallback when storage throws");

// Read succeeds on v1 but setItem fails on scoped v2 write.
let privSetFail = true;
(globalThis as Record<string, unknown>).localStorage = {
  get length() {
    return store.size;
  },
  key: (index: number) => [...store.keys()][index] ?? null,
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (privSetFail) throw new Error("SecurityError: read-only storage");
    store.set(key, value);
  },
  removeItem: (key: string) => void store.delete(key),
};
setMembershipAccountScope("slotC--chan1");
const failedPersistResult = migrateLegacyPlaylistMembershipDetailed();
equal(failedPersistResult.status, "storage-failed", "does not report success when setItem fails");
equal(failedPersistResult.importedCount, 0);
privSetFail = false;
equal(migrateLegacyPlaylistMembershipDetailed().status, "migrated", "retries cleanly once storage is writable");

(globalThis as Record<string, unknown>).localStorage = originalStorage;

console.log("playlistMembership: ok");
