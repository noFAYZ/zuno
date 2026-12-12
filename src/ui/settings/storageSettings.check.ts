export {};

import {
  CACHE_CATEGORY_GROUPS,
  CACHE_SIZE_PRESETS,
  executeLegacyMigration,
  MAX_CACHE_SIZE_MB,
  MIN_CACHE_SIZE_MB,
  parseCustomCacheLimitMb,
  summarizeCategoryGroupStats,
  SYNC_PROFILE_OPTIONS,
} from "./storageSettings";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

equal(MIN_CACHE_SIZE_MB, 64, "minimum cache size is 64 MB");
equal(MAX_CACHE_SIZE_MB, 16 * 1024, "maximum cache size is 16 GB");
equal(CACHE_SIZE_PRESETS[2]?.mb, 512, "default 512 MB preset is included");
equal(SYNC_PROFILE_OPTIONS.length, 3, "exposes balanced, eco, and fresh profiles");

equal(parseCustomCacheLimitMb("512"), 512, "accepts valid MB limit");
equal(parseCustomCacheLimitMb("64"), 64, "accepts lower bound 64 MB");
equal(parseCustomCacheLimitMb("16384"), 16384, "accepts upper bound 16 GB");
equal(parseCustomCacheLimitMb("32"), null, "rejects below 64 MB");
equal(parseCustomCacheLimitMb("20000"), null, "rejects above 16 GB");
equal(parseCustomCacheLimitMb("abc"), null, "rejects non-numeric values");

const grouped = summarizeCategoryGroupStats([
  { category: "library", usedBytes: 100, entryCount: 1 },
  { category: "liked-songs", usedBytes: 250, entryCount: 2 },
  { category: "playlist", usedBytes: 650, entryCount: 4 },
  { category: "album", usedBytes: 300, entryCount: 3 },
  { category: "lyrics", usedBytes: 400, entryCount: 5 },
  { category: "translation", usedBytes: 100, entryCount: 1 },
  { category: "search", usedBytes: 50, entryCount: 2 },
  { category: "browse", usedBytes: 75, entryCount: 1 },
]);

equal(grouped.library.usedBytes, 1000, "aggregates library + liked-songs + playlist bytes");
equal(grouped.library.entryCount, 7, "aggregates library group item count");
equal(grouped.catalog.usedBytes, 300, "aggregates album + artist bytes");
equal(grouped.tracks.usedBytes, 0, "missing categories default to 0");
equal(grouped.lyrics.usedBytes, 500, "aggregates lyrics + translation bytes");
equal(grouped.discovery.usedBytes, 125, "aggregates search + browse + recommendations + other");
equal(
  CACHE_CATEGORY_GROUPS.find((g) => g.id === "discovery")?.clearsRecentSearches,
  true,
  "discovery group clears recent searches",
);

// Partial migration: disk migration succeeds, membership fails in privacy mode -> keeps disk notice AND surfaces error.
const partialPrivacy = await executeLegacyMigration({
  migrateDisk: async () => ({ importedCount: 4, skippedCount: 1 }),
  getScope: () => "slotA--chan1",
  migrateMembership: () => ({ importedCount: 0, status: "storage-failed" }),
  hadLegacyMembership: true,
});
check(
  Boolean(partialPrivacy.notice?.includes("Imported 4 public entries"))
    && Boolean(partialPrivacy.error?.includes("privacy mode")),
  "reports disk success alongside membership storage failure",
);

// Account switch mid-migration must not copy v1 membership into the newly active account.
let currentScope: string | null = "slotA--chan1";
let copiedOnSwitch = false;
const switchMidMigration = await executeLegacyMigration({
  migrateDisk: async () => {
    currentScope = "slotB--chan1";
    return { importedCount: 2, skippedCount: 0 };
  },
  getScope: () => currentScope,
  migrateMembership: () => {
    copiedOnSwitch = true;
    return { importedCount: 1, status: "migrated" };
  },
  hadLegacyMembership: true,
});
equal(copiedOnSwitch, false, "skips membership write when account switches mid-migration");
check(
  Boolean(switchMidMigration.notice?.includes("Imported 2 public entries"))
    && Boolean(switchMidMigration.error?.includes("Account changed".replace("Account", "Active account"))),
  "explains aborted membership copy when account switches during disk migration",
);

// Signed-out migration copies disk entries and reminds user to sign in for membership.
const signedOutMigration = await executeLegacyMigration({
  migrateDisk: async () => ({ importedCount: 1, skippedCount: 2 }),
  getScope: () => "guest",
  migrateMembership: () => ({ importedCount: 0, status: "signed-out" }),
  hadLegacyMembership: true,
});
check(
  Boolean(signedOutMigration.notice?.includes("Imported 1 public entry"))
    && Boolean(signedOutMigration.error?.includes("Sign in")),
  "informs signed-out user that v1 membership needs a signed-in account",
);

// Disk migration failure skips membership copy cleanly.
let membershipCalledOnDiskFailure = false;
const diskFailure = await executeLegacyMigration({
  migrateDisk: async () => {
    throw new Error("Cache was cleared while migration was in progress.");
  },
  getScope: () => "slotA--chan1",
  migrateMembership: () => {
    membershipCalledOnDiskFailure = true;
    return { importedCount: 0, status: "migrated" };
  },
  hadLegacyMembership: true,
});
equal(membershipCalledOnDiskFailure, false, "skips membership migration if disk migration aborts");
equal(diskFailure.notice, null, "clears partial notice when disk migration fails");
check(Boolean(diskFailure.error?.includes("cleared")), "surfaces disk migration error");

console.log("storageSettings: ok");
