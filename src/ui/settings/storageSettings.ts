import type {
  CacheCategory,
  CacheSyncProfile,
  CategoryCacheStats,
  LegacyCacheMigrateResult,
} from "../../internal/cache";
import type { LegacyMembershipMigrationResult } from "../../player/playlistMembership";

export const MIN_CACHE_SIZE_MB = 64;
export const MAX_CACHE_SIZE_MB = 16 * 1024;

export const CACHE_SIZE_PRESETS: ReadonlyArray<{ mb: number; label: string }> = [
  { mb: 128, label: "128 MB" },
  { mb: 256, label: "256 MB" },
  { mb: 512, label: "512 MB" },
  { mb: 1024, label: "1 GB" },
  { mb: 2048, label: "2 GB" },
  { mb: 4096, label: "4 GB" },
];

export const SYNC_PROFILE_OPTIONS: ReadonlyArray<{
  value: CacheSyncProfile;
  label: string;
  description: string;
}> = [
  {
    value: "balanced",
    label: "Balanced",
    description: "5m library & playlist freshness with background revalidation.",
  },
  {
    value: "eco",
    label: "Eco",
    description: "Longer cache windows, no background sync, and lower concurrency.",
  },
  {
    value: "fresh",
    label: "Fresh",
    description: "Shorter freshness windows and more frequent background updates.",
  },
];

export interface CacheCategoryGroup {
  id: "library" | "catalog" | "tracks" | "lyrics" | "discovery";
  label: string;
  description: string;
  categories: readonly CacheCategory[];
  clearsRecentSearches?: boolean;
}

export const CACHE_CATEGORY_GROUPS: readonly CacheCategoryGroup[] = [
  {
    id: "library",
    label: "Library & Playlists",
    description: "Library shelves, Liked Songs, and playlist tracklists",
    categories: ["library", "liked-songs", "playlist"],
  },
  {
    id: "catalog",
    label: "Albums & Artists",
    description: "Album tracklists and artist pages",
    categories: ["album", "artist"],
  },
  {
    id: "tracks",
    label: "Tracks",
    description: "Resolved song metadata",
    categories: ["track"],
  },
  {
    id: "lyrics",
    label: "Lyrics & Translations",
    description: "Synced lyrics and translated lines",
    categories: ["lyrics", "translation"],
  },
  {
    id: "discovery",
    label: "Search & Browse",
    description: "Search results, suggestions, browse feeds, and recommendations",
    categories: ["search", "browse", "recommendations", "other"],
    clearsRecentSearches: true,
  },
];

export function parseCustomCacheLimitMb(raw: string): number | null {
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.round(parsed);
  if (rounded < MIN_CACHE_SIZE_MB || rounded > MAX_CACHE_SIZE_MB) return null;
  return rounded;
}

export function summarizeCategoryGroupStats(
  stats: readonly CategoryCacheStats[],
): Record<CacheCategoryGroup["id"], { usedBytes: number; entryCount: number }> {
  const byCategory = new Map<string, CategoryCacheStats>();
  for (const item of stats) {
    byCategory.set(item.category, item);
  }

  const summary = {} as Record<CacheCategoryGroup["id"], { usedBytes: number; entryCount: number }>;
  for (const group of CACHE_CATEGORY_GROUPS) {
    let usedBytes = 0;
    let entryCount = 0;
    for (const category of group.categories) {
      const hit = byCategory.get(category);
      if (!hit) continue;
      usedBytes += hit.usedBytes;
      entryCount += hit.entryCount;
    }
    summary[group.id] = { usedBytes, entryCount };
  }
  return summary;
}

export interface LegacyMigrationReport {
  notice: string | null;
  error: string | null;
}

export interface LegacyMigrationOutcomeInput {
  diskResult: LegacyCacheMigrateResult;
  scopeBefore: string | null;
  scopeAfter: string | null;
  membershipResult: LegacyMembershipMigrationResult | null;
  hadLegacyMembership: boolean;
}

/**
 * Formats user-facing notice + error messages for a completed disk migration combined with
 * scoped playlist membership migration, preserving clear partial-success reporting whenever
 * disk migration succeeded but membership migration failed, was skipped due to sign-out, or
 * was aborted by an account switch.
 */
export function resolveLegacyMigrationOutcome({
  diskResult,
  scopeBefore,
  scopeAfter,
  membershipResult,
  hadLegacyMembership,
}: LegacyMigrationOutcomeInput): LegacyMigrationReport {
  const parts = [
    `Imported ${diskResult.importedCount} public ${diskResult.importedCount === 1 ? "entry" : "entries"}`,
    `${diskResult.skippedCount} skipped`,
  ];

  if (scopeBefore !== scopeAfter) {
    return {
      notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
      error: hadLegacyMembership
        ? "Active account changed while migrating; legacy playlist membership was not copied."
        : null,
    };
  }

  if (!membershipResult) {
    return {
      notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
      error: null,
    };
  }

  switch (membershipResult.status) {
    case "migrated":
      parts.push(
        `${membershipResult.importedCount} playlist membership ${
          membershipResult.importedCount === 1 ? "record" : "records"
        } copied`,
      );
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: null,
      };
    case "up-to-date":
      parts.push("playlist membership already up to date");
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: null,
      };
    case "nothing-to-migrate":
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: null,
      };
    case "signed-out":
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: hadLegacyMembership
          ? "Sign in to an account to copy legacy playlist membership; old v1 data was kept intact."
          : null,
      };
    case "corrupt":
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: "Legacy playlist membership data is unreadable; disk entries were copied and old v1 data was kept intact.",
      };
    case "storage-failed":
      return {
        notice: `${parts.join(" · ")}. Old v1 cache was kept intact.`,
        error: "Browser storage is unavailable (privacy mode or full), so legacy playlist membership was not copied. Old v1 data was kept intact.",
      };
  }
}

export async function executeLegacyMigration(deps: {
  migrateDisk: () => Promise<LegacyCacheMigrateResult>;
  getScope: () => string | null;
  migrateMembership: () => LegacyMembershipMigrationResult;
  hadLegacyMembership: boolean;
}): Promise<LegacyMigrationReport> {
  const scopeBefore = deps.getScope();
  let diskResult: LegacyCacheMigrateResult;
  try {
    diskResult = await deps.migrateDisk();
  } catch (error) {
    return {
      notice: null,
      error: error instanceof Error ? error.message : "Unable to migrate old cache entries.",
    };
  }

  const scopeAfter = deps.getScope();
  if (scopeBefore !== scopeAfter) {
    return resolveLegacyMigrationOutcome({
      diskResult,
      scopeBefore,
      scopeAfter,
      membershipResult: null,
      hadLegacyMembership: deps.hadLegacyMembership,
    });
  }

  let membershipResult: LegacyMembershipMigrationResult;
  try {
    membershipResult = deps.migrateMembership();
  } catch {
    membershipResult = { importedCount: 0, status: "storage-failed" };
  }

  return resolveLegacyMigrationOutcome({
    diskResult,
    scopeBefore,
    scopeAfter,
    membershipResult,
    hadLegacyMembership: deps.hadLegacyMembership,
  });
}
