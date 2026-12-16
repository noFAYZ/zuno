export {};

import { RateLimitCooldownError } from "../../internal/cache";
import { setOnline } from "../../internal/connectivity";
import {
  buildRefreshTooltip,
  describeFreshnessBadge,
  formatCooldownRemaining,
  formatRefreshErrorMessage,
  formatSyncedAge,
  shouldRevalidateOnWindowFocus,
} from "./freshnessFormat";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

const nowMs = 1_700_000_000_000;
equal(formatSyncedAge(null, nowMs), null, "null timestamp formats as null");
equal(formatSyncedAge(nowMs - 10_000, nowMs), "just now", "recent timestamp formats as just now");
equal(formatSyncedAge(nowMs - 5 * 60_000, nowMs), "5m ago", "minutes format as Nm ago");
equal(formatSyncedAge(nowMs - 3 * 3_600_000, nowMs), "3h ago", "hours format as Nh ago");
equal(formatSyncedAge(nowMs - 2 * 86_400_000, nowMs), "2d ago", "days format as Nd ago");

equal(formatCooldownRemaining(1_200), "2s", "rounds cooldown up to whole seconds");
equal(formatCooldownRemaining(90_000), "2m", "formats minute-scale cooldown");

equal(
  buildRefreshTooltip({
    label: "Refresh playlist",
    rateLimitRemainingMs: 12_400,
    nowMs,
  }),
  "Rate-limited — try again in 13s",
  "cooldown takes precedence in refresh tooltip",
);
equal(
  buildRefreshTooltip({
    label: "Refresh album",
    isRefreshing: true,
    nowMs,
  }),
  "Refreshing...",
  "refreshing state shows Refreshing...",
);
equal(
  buildRefreshTooltip({
    label: "Refresh artist",
    freshness: { state: "fresh", updatedAtMs: nowMs - 120_000, fromCache: true },
    nowMs,
  }),
  "Refresh artist · synced 2m ago",
  "fresh state shows synced age in tooltip",
);
equal(
  buildRefreshTooltip({
    label: "Refresh feed",
    freshness: { state: "offline-fallback", updatedAtMs: nowMs - 600_000, fromCache: true },
    nowMs,
  }),
  "Offline · cached 10m ago",
  "offline fallback shows cached age in tooltip",
);

equal(
  describeFreshnessBadge({ state: "refreshing", updatedAtMs: nowMs - 60_000, fromCache: true }, nowMs)?.label,
  "Updating · 1m ago",
  "refreshing badge shows Updating and age",
);
equal(
  describeFreshnessBadge({ state: "offline-fallback", updatedAtMs: null, fromCache: true }, nowMs)?.tone,
  "warning",
  "offline fallback badge uses warning tone",
);
equal(
  describeFreshnessBadge({ state: "fresh", updatedAtMs: null, fromCache: false }, nowMs),
  null,
  "fresh badge with null timestamp stays hidden",
);

setOnline(true);
equal(
  formatRefreshErrorMessage(new RateLimitCooldownError(4_200), "Unable to refresh."),
  "YouTube Music is rate-limited — try again in 5s.",
  "surfaces RateLimitCooldownError remaining time",
);
setOnline(false);
equal(
  formatRefreshErrorMessage(new Error("network"), "Unable to refresh."),
  "You're offline. Reconnect and try again.",
  "surfaces offline message when offline",
);
setOnline(true);

// Focus revalidation gating across sync profiles and states.
equal(
  shouldRevalidateOnWindowFocus({
    category: "playlist",
    profile: "eco",
    online: true,
    rateLimited: false,
    visible: true,
    isBusy: false,
    nowMs,
  }),
  false,
  "eco profile disables window-focus revalidation",
);
equal(
  shouldRevalidateOnWindowFocus({
    category: "playlist",
    profile: "balanced",
    online: true,
    rateLimited: false,
    visible: true,
    isBusy: false,
    nowMs,
  }),
  true,
  "balanced profile enables window-focus revalidation when online and visible",
);
equal(
  shouldRevalidateOnWindowFocus({
    category: "playlist",
    profile: "fresh",
    online: true,
    rateLimited: false,
    visible: true,
    isBusy: false,
    lastCheckAtMs: nowMs - 2_000,
    nowMs,
  }),
  false,
  "rapid focus bounces inside minIntervalMs are throttled",
);
equal(
  shouldRevalidateOnWindowFocus({
    category: "playlist",
    profile: "fresh",
    online: false,
    rateLimited: false,
    visible: true,
    isBusy: false,
    nowMs,
  }),
  false,
  "offline state suppresses focus revalidation",
);

console.log("freshnessFormat: ok");
