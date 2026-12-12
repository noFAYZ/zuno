import type { Playlist, Track } from "../datasource/types";
import { getLocalTracksForPlaylist, isLocalPlaylist } from "./localPlaylists";

const LEGACY_STORAGE_KEY = "ytc-playlist-membership-v1";
const SCOPED_STORAGE_PREFIX = "ytc-playlist-membership-v2:";

/**
 * Bound on remembered tracks. Entries are tiny (an id and a handful of playlist ids), and
 * the list is pruned oldest-first, so this is only here to stop the key growing without end.
 */
const MAX_REMEMBERED_TRACKS = 1000;

/** trackId -> playlist ids we have seen the track in. Insertion-ordered, oldest first. */
type MembershipRecord = Record<string, string[]>;

let activeScope: string | null = null;
let cachedStorageKey: string | null = null;
let cachedRaw: string | null = null;
let cached: MembershipRecord = {};

function barePlaylistId(playlistId: string): string {
  return playlistId.startsWith("VL") ? playlistId.slice(2) : playlistId;
}

function getStorageKey(): string {
  return activeScope ? `${SCOPED_STORAGE_PREFIX}${activeScope}` : LEGACY_STORAGE_KEY;
}

function resetInMemoryCache(): void {
  cachedStorageKey = null;
  cachedRaw = null;
  cached = {};
}

function safeGetItem(key: string): { ok: true; value: string | null } | { ok: false } {
  if (typeof window === "undefined") return { ok: true, value: null };
  try {
    return { ok: true, value: localStorage.getItem(key) };
  } catch {
    return { ok: false };
  }
}

function safeSetItem(key: string, value: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function getMembershipAccountScope(): string | null {
  return activeScope;
}

export function setMembershipAccountScope(scope: string | null): void {
  const normalized = scope?.trim() || null;
  if (normalized === activeScope) return;
  activeScope = normalized;
  resetInMemoryCache();
}

export function clearLegacyPlaylistMembership(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
  if (!activeScope) {
    resetInMemoryCache();
  }
}

export interface LegacyPlaylistMembershipSummary {
  count: number;
  hasRawKey: boolean;
  corrupt: boolean;
  storageError: boolean;
}

export function getLegacyPlaylistMembershipSummary(): LegacyPlaylistMembershipSummary {
  const readResult = safeGetItem(LEGACY_STORAGE_KEY);
  if (!readResult.ok) {
    return { count: 0, hasRawKey: false, corrupt: false, storageError: true };
  }
  const raw = readResult.value;
  if (!raw) {
    return { count: 0, hasRawKey: false, corrupt: false, storageError: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { count: 0, hasRawKey: true, corrupt: true, storageError: false };
    }
    return {
      count: Object.keys(parsed).length,
      hasRawKey: true,
      corrupt: false,
      storageError: false,
    };
  } catch {
    return { count: 0, hasRawKey: true, corrupt: true, storageError: false };
  }
}

export function getLegacyPlaylistMembershipCount(): number {
  return getLegacyPlaylistMembershipSummary().count;
}

export type LegacyMembershipMigrationStatus =
  | "migrated"
  | "up-to-date"
  | "nothing-to-migrate"
  | "signed-out"
  | "corrupt"
  | "storage-failed";

export interface LegacyMembershipMigrationResult {
  importedCount: number;
  status: LegacyMembershipMigrationStatus;
}

/**
 * Non-destructively copies `ytc-playlist-membership-v1` entries into the active signed-in account's
 * scoped `ytc-playlist-membership-v2:` record without deleting the legacy v1 key.
 * Refuses to write into guest (`"guest"`) or unscoped (`null`) storage.
 */
export function migrateLegacyPlaylistMembershipDetailed(): LegacyMembershipMigrationResult {
  if (typeof window === "undefined" || !activeScope || activeScope === "guest") {
    return { importedCount: 0, status: "signed-out" };
  }
  const readResult = safeGetItem(LEGACY_STORAGE_KEY);
  if (!readResult.ok) {
    return { importedCount: 0, status: "storage-failed" };
  }
  const legacyRaw = readResult.value;
  if (!legacyRaw) {
    return { importedCount: 0, status: "nothing-to-migrate" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(legacyRaw);
  } catch {
    return { importedCount: 0, status: "corrupt" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { importedCount: 0, status: "corrupt" };
  }

  const current = read();
  const next: MembershipRecord = { ...current };
  let importedTracks = 0;
  let validEntriesSeen = 0;

  for (const [trackId, playlistIds] of Object.entries(parsed)) {
    if (!trackId || !Array.isArray(playlistIds)) continue;
    const cleanIds = playlistIds
      .filter((id): id is string => typeof id === "string")
      .map(barePlaylistId)
      .filter(Boolean);
    if (cleanIds.length === 0) continue;
    validEntriesSeen += 1;

    const existing = next[trackId] ?? [];
    const merged = [...new Set([...existing, ...cleanIds])];
    if (merged.length > existing.length || !(trackId in next)) {
      next[trackId] = merged;
      importedTracks += 1;
    }
  }

  if (importedTracks > 0) {
    const persisted = write(next);
    if (!persisted) {
      // Do not claim migration succeeded or mask future retries when storage write failed.
      resetInMemoryCache();
      return { importedCount: 0, status: "storage-failed" };
    }
    return { importedCount: importedTracks, status: "migrated" };
  }
  return {
    importedCount: 0,
    status: validEntriesSeen > 0 ? "up-to-date" : "nothing-to-migrate",
  };
}

export function migrateLegacyPlaylistMembership(): number {
  return migrateLegacyPlaylistMembershipDetailed().importedCount;
}

export function clearMembershipForAccountPrefix(scopePrefix: string): void {
  if (typeof window === "undefined" || !scopePrefix) return;
  const fullPrefix = `${SCOPED_STORAGE_PREFIX}${scopePrefix}`;
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(fullPrefix)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Fallback if mock/restricted localStorage omits `key()`/`length`.
    if (activeScope?.startsWith(scopePrefix)) {
      try {
        localStorage.removeItem(getStorageKey());
      } catch {
        // Ignore.
      }
    }
  }
  if (activeScope?.startsWith(scopePrefix)) {
    resetInMemoryCache();
  }
}

function read(): MembershipRecord {
  if (typeof window === "undefined") return {};
  const storageKey = getStorageKey();
  const readResult = safeGetItem(storageKey);
  if (!readResult.ok) {
    // Storage APIs can throw in strict privacy mode; keep session in-memory fallback when available.
    if (storageKey === cachedStorageKey) return cached;
    return {};
  }
  const raw = readResult.value;
  if (storageKey === cachedStorageKey && raw === cachedRaw) return cached;

  cachedStorageKey = storageKey;
  cachedRaw = raw;
  cached = {};
  if (!raw) return cached;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [trackId, playlistIds] of Object.entries(parsed)) {
        if (!Array.isArray(playlistIds)) continue;
        cached[trackId] = playlistIds
          .filter((id): id is string => typeof id === "string")
          .map(barePlaylistId);
      }
    }
  } catch {
    // A corrupt key is not worth failing over — treat it as empty and let the next write fix it.
  }
  return cached;
}

function write(next: MembershipRecord): boolean {
  if (typeof window === "undefined") return false;
  const storageKey = getStorageKey();
  const trackIds = Object.keys(next);
  const pruned = trackIds.length > MAX_REMEMBERED_TRACKS
    ? Object.fromEntries(
        trackIds.slice(trackIds.length - MAX_REMEMBERED_TRACKS).map((id) => [id, next[id]]),
      )
    : next;

  const serialized = JSON.stringify(pruned);
  cachedStorageKey = storageKey;
  cachedRaw = serialized;
  cached = pruned;
  return safeSetItem(storageKey, serialized);
}

/**
 * True when this song is known to already be in this playlist.
 *
 * "Known" is doing real work here. Local playlists and local songs are stored on this machine,
 * so their membership is exact. For YouTube playlists, this serves as an optimistic fallback
 * until authoritative remote membership is fetched or reconciled.
 */
export function isTrackKnownInPlaylist(track: Track, playlist: Playlist): boolean {
  if (isLocalPlaylist(playlist)) {
    if (!track.localPath) return false;
    return (playlist.localPaths ?? []).includes(track.localPath);
  }
  if (track.source === "local") {
    return getLocalTracksForPlaylist(playlist).some((item) => item.localPath === track.localPath);
  }
  const targetId = barePlaylistId(playlist.id);
  return read()[track.id]?.includes(targetId) ?? false;
}

/** Records a confirmed add. Local membership is derived from storage, so it is skipped. */
export function rememberTrackInPlaylist(track: Track, playlist: Playlist): void {
  if (track.source === "local" || isLocalPlaylist(playlist)) return;

  const targetId = barePlaylistId(playlist.id);
  const current = read();
  const existing = current[track.id] ?? [];
  if (existing.includes(targetId)) return;

  // Re-inserting the key moves it to the end, which is what keeps pruning oldest-first.
  const { [track.id]: _dropped, ...rest } = current;
  write({ ...rest, [track.id]: [...existing, targetId] });
}

/** Forgets a membership so removing a song from a playlist clears its tick. */
export function forgetTrackInPlaylist(track: Track, playlist: Playlist): void {
  const targetId = barePlaylistId(playlist.id);
  const current = read();
  const existing = current[track.id];
  if (!existing?.includes(targetId)) return;

  const filtered = existing.filter((id) => id !== targetId);
  if (filtered.length === 0) {
    const { [track.id]: _removed, ...rest } = current;
    write(rest);
    return;
  }
  write({ ...current, [track.id]: filtered });
}

/**
 * Replaces remembered YouTube playlist IDs for `track` with YouTube's authoritative list,
 * pruning any playlists the track was removed from on another device.
 */
export function reconcileTrackPlaylists(
  track: Track,
  authoritativePlaylistIds: readonly string[],
): void {
  if (track.source === "local") return;
  const normalized = [...new Set(authoritativePlaylistIds.map(barePlaylistId).filter(Boolean))];
  const current = read();

  if (normalized.length === 0) {
    if (!(track.id in current)) return;
    const { [track.id]: _removed, ...rest } = current;
    write(rest);
    return;
  }

  const existing = current[track.id] ?? [];
  if (
    existing.length === normalized.length
    && existing.every((id, index) => id === normalized[index])
  ) {
    return;
  }

  const { [track.id]: _dropped, ...rest } = current;
  write({ ...rest, [track.id]: normalized });
}

/**
 * Reconciles remembered membership across an entire authoritative playlist snapshot so tracks
 * removed on another device lose their tick and tracks added elsewhere gain one.
 */
export function reconcilePlaylistTrackMembership(
  playlist: Playlist,
  tracks: readonly Track[],
): void {
  if (isLocalPlaylist(playlist)) return;
  const targetId = barePlaylistId(playlist.id);
  if (!targetId) return;

  const presentIds = new Set(
    tracks.filter((track) => track.source !== "local").map((track) => track.id),
  );
  const current = read();
  let changed = false;
  const next: MembershipRecord = {};

  for (const [trackId, playlistIds] of Object.entries(current)) {
    const hasTarget = playlistIds.includes(targetId);
    const shouldHaveTarget = presentIds.has(trackId);
    if (hasTarget && !shouldHaveTarget) {
      changed = true;
      const filtered = playlistIds.filter((id) => id !== targetId);
      if (filtered.length > 0) {
        next[trackId] = filtered;
      }
      continue;
    }
    next[trackId] = playlistIds;
  }

  for (const trackId of presentIds) {
    const existing = next[trackId] ?? [];
    if (!existing.includes(targetId)) {
      changed = true;
      next[trackId] = [...existing, targetId];
    }
  }

  if (changed) {
    write(next);
  }
}
