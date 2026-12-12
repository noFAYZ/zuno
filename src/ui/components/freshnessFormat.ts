import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import {
  type CacheCategory,
  type CacheSyncProfile,
  getCachePolicy,
  RateLimitCooldownError,
} from "../../internal/cache";
import { loadFailedMessage } from "../../internal/connectivity";

const MINUTE_SEC = 60;
const HOUR_SEC = 60 * MINUTE_SEC;
const DAY_SEC = 24 * HOUR_SEC;
export const DEFAULT_FOCUS_REVALIDATE_MIN_INTERVAL_MS = 10_000;

export function formatSyncedAge(
  updatedAtMs: number | null,
  nowMs = Date.now(),
): string | null {
  if (updatedAtMs === null || !Number.isFinite(updatedAtMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 45) return "just now";
  if (diffSec < HOUR_SEC) {
    const minutes = Math.max(1, Math.floor(diffSec / MINUTE_SEC));
    return `${minutes}m ago`;
  }
  if (diffSec < DAY_SEC) {
    const hours = Math.floor(diffSec / HOUR_SEC);
    return `${hours}h ago`;
  }
  const days = Math.floor(diffSec / DAY_SEC);
  return `${days}d ago`;
}

export function formatCooldownRemaining(remainingMs: number): string {
  const totalSec = Math.max(1, Math.ceil(remainingMs / 1000));
  if (totalSec < MINUTE_SEC) return `${totalSec}s`;
  if (totalSec < HOUR_SEC) return `${Math.ceil(totalSec / MINUTE_SEC)}m`;
  return `${Math.ceil(totalSec / HOUR_SEC)}h`;
}

export function formatRefreshErrorMessage(error: unknown, fallbackMessage: string): string {
  if (error instanceof RateLimitCooldownError) {
    return `YouTube Music is rate-limited — try again in ${formatCooldownRemaining(error.remainingMs)}.`;
  }
  return loadFailedMessage(fallbackMessage);
}

export function buildRefreshTooltip(options: {
  label?: string;
  isRefreshing?: boolean;
  freshness?: DataSourceFreshnessInfo | null;
  rateLimitRemainingMs?: number;
  nowMs?: number;
}): string {
  const base = options.label ?? "Refresh";
  if ((options.rateLimitRemainingMs ?? 0) > 0) {
    return `Rate-limited — try again in ${formatCooldownRemaining(options.rateLimitRemainingMs ?? 0)}`;
  }
  if (options.isRefreshing) {
    return "Refreshing...";
  }
  const age = formatSyncedAge(options.freshness?.updatedAtMs ?? null, options.nowMs);
  switch (options.freshness?.state) {
    case "refreshing":
      return age ? `Updating in background · synced ${age}` : "Updating in background";
    case "offline-fallback":
      return age ? `Offline · cached ${age}` : "Offline · showing cached copy";
    case "expired-fallback":
      return age ? `${base} · older copy (${age})` : `${base} · older cached copy`;
    case "stale":
      return age ? `${base} · cached ${age}` : `${base} · cached copy`;
    case "fresh":
      return age ? `${base} · synced ${age}` : base;
    default:
      return base;
  }
}

export interface FreshnessBadgeDescriptor {
  label: string;
  tone: "neutral" | "updating" | "warning";
}

export function describeFreshnessBadge(
  freshness: DataSourceFreshnessInfo | null | undefined,
  nowMs = Date.now(),
): FreshnessBadgeDescriptor | null {
  if (!freshness) return null;
  const age = formatSyncedAge(freshness.updatedAtMs, nowMs);
  switch (freshness.state) {
    case "refreshing":
      return {
        label: age ? `Updating · ${age}` : "Updating...",
        tone: "updating",
      };
    case "offline-fallback":
      return {
        label: age ? `Offline · cached ${age}` : "Offline · cached",
        tone: "warning",
      };
    case "expired-fallback":
      return {
        label: age ? `Older copy · ${age}` : "Older cached copy",
        tone: "warning",
      };
    case "stale":
      return {
        label: age ? `Cached · ${age}` : "Cached",
        tone: "neutral",
      };
    case "fresh":
      return age ? { label: `Synced ${age}`, tone: "neutral" } : null;
  }
}

export function shouldRevalidateOnWindowFocus(options: {
  category: CacheCategory;
  profile: CacheSyncProfile;
  online: boolean;
  rateLimited: boolean;
  visible: boolean;
  isBusy: boolean;
  lastCheckAtMs?: number;
  nowMs?: number;
  minIntervalMs?: number;
}): boolean {
  if (!options.visible || !options.online || options.rateLimited || options.isBusy) {
    return false;
  }
  const policy = getCachePolicy(options.category, options.profile);
  if (!policy.backgroundRevalidate) {
    return false;
  }
  const nowMs = options.nowMs ?? Date.now();
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_FOCUS_REVALIDATE_MIN_INTERVAL_MS;
  if (options.lastCheckAtMs !== undefined && nowMs - options.lastCheckAtMs < minIntervalMs) {
    return false;
  }
  return true;
}
