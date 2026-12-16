import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { SpinnerSteps } from "@/components/motion/loader";
import { Tooltip } from "@/components/motion/tooltip";
import { RefreshIcon } from "@/ui/icons";
import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import { type CacheCategory, youtubeRequestGuard } from "../../internal/cache";
import { isOnline } from "../../internal/connectivity";
import { useCacheSettings } from "../settings/cacheSettings";
import {
  buildRefreshTooltip,
  describeFreshnessBadge,
  shouldRevalidateOnWindowFocus,
} from "./freshnessFormat";

const subscribeRateLimit = (listener: () => void) =>
  youtubeRequestGuard.subscribeRateLimit(listener);
const getRateLimitRemaining = () => youtubeRequestGuard.getRateLimitRemainingMs();

/**
 * Tracks the active `429` / `503` cooldown in milliseconds and ticks once per second only while
 * a cooldown is active so refresh tooltips count down cleanly with zero idle timers.
 */
export function useRateLimitRemainingMs(): number {
  const snapshotRemainingMs = useSyncExternalStore(
    subscribeRateLimit,
    getRateLimitRemaining,
    () => 0,
  );
  const [tick, setTick] = useState(0);
  const currentRemainingMs = youtubeRequestGuard.getRateLimitRemainingMs();
  const isCoolingDown = snapshotRemainingMs > 0 && currentRemainingMs > 0;

  useEffect(() => {
    if (!isCoolingDown) return;
    const interval = window.setInterval(() => {
      setTick((value) => value + 1);
      if (youtubeRequestGuard.getRateLimitRemainingMs() <= 0) {
        window.clearInterval(interval);
      }
    }, 1_000);
    return () => window.clearInterval(interval);
  }, [isCoolingDown]);

  void tick;
  return currentRemainingMs;
}

export function useSyncedClock(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [active]);

  return nowMs;
}

export function FreshnessBadge({
  freshness,
  className,
}: {
  freshness: DataSourceFreshnessInfo | null | undefined;
  className?: string;
}) {
  const nowMs = useSyncedClock(Boolean(freshness?.updatedAtMs));
  const badge = describeFreshnessBadge(freshness, nowMs);
  if (!badge) return null;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
        badge.tone === "updating"
          ? "bg-card text-muted-foreground"
          : badge.tone === "warning"
            ? "bg-primary/15 text-primary"
            : "bg-white/[0.04] text-muted-foreground",
        className,
      )}
      role="status"
    >
      {badge.tone === "updating" && <SpinnerSteps size={11} color="currentColor" />}
      {badge.tone === "warning" && (
        <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
      )}
      <span>{badge.label}</span>
    </span>
  );
}

export function RefreshButton({
  onRefresh,
  isRefreshing = false,
  freshness,
  disabled = false,
  label = "Refresh",
  showLabel = false,
  variant = "circle",
  tooltipSide = "top",
  className,
}: {
  onRefresh: () => void;
  isRefreshing?: boolean;
  freshness?: DataSourceFreshnessInfo | null;
  disabled?: boolean;
  label?: string;
  showLabel?: boolean;
  variant?: "circle" | "compact-circle" | "pill";
  tooltipSide?: "top" | "bottom" | "left" | "right";
  className?: string;
}) {
  const rateLimitRemainingMs = useRateLimitRemainingMs();
  const nowMs = useSyncedClock(Boolean(freshness?.updatedAtMs));
  const tooltip = buildRefreshTooltip({
    label,
    isRefreshing,
    freshness,
    rateLimitRemainingMs,
    nowMs,
  });

  const variantClasses = variant === "pill"
    ? "flex items-center gap-1.5 rounded-full bg-card px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
    : variant === "compact-circle"
      ? "flex size-9 items-center justify-center rounded-full bg-card/60 text-muted-foreground backdrop-blur transition-colors hover:bg-card hover:text-foreground"
      : "flex size-11 items-center justify-center rounded-full bg-card text-foreground transition-colors hover:bg-muted";

  const iconSize = variant === "circle" ? 18 : 16;

  return (
    <Tooltip side={tooltipSide} content={tooltip}>
      <button
        type="button"
        disabled={disabled || isRefreshing}
        onClick={onRefresh}
        aria-label={label}
        aria-busy={isRefreshing}
        className={cn(
          variantClasses,
          "disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          rateLimitRemainingMs > 0 && !isRefreshing && "text-muted-foreground",
          className,
        )}
      >
        {isRefreshing ? (
          <SpinnerSteps size={iconSize} color="currentColor" />
        ) : (
          <RefreshIcon size={iconSize} aria-hidden="true" />
        )}
        {showLabel && <span>{isRefreshing ? "Refreshing..." : label}</span>}
      </button>
    </Tooltip>
  );
}

/**
 * Revalidates only the currently mounted active view when the window regains focus in `Balanced`
 * or `Fresh` mode while online and outside rate-limit cooldowns.
 */
export function useWindowFocusRevalidate(options: {
  category: CacheCategory;
  enabled: boolean;
  isBusy: boolean;
  onRevalidate: () => void;
}): void {
  const { syncProfile } = useCacheSettings();
  const lastCheckAtRef = useRef<number | undefined>(undefined);
  const runCheck = useEffectEvent(() => {
    if (!options.enabled) return;
    const nowMs = Date.now();
    if (
      !shouldRevalidateOnWindowFocus({
        category: options.category,
        profile: syncProfile,
        online: isOnline(),
        rateLimited: youtubeRequestGuard.isRateLimited(),
        visible: typeof document === "undefined" || document.visibilityState === "visible",
        isBusy: options.isBusy,
        lastCheckAtMs: lastCheckAtRef.current,
        nowMs,
      })
    ) {
      return;
    }
    lastCheckAtRef.current = nowMs;
    options.onRevalidate();
  });

  useEffect(() => {
    if (!options.enabled) return;
    const handleFocus = () => runCheck();
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [options.enabled]);
}
