import { clampSeekTarget } from "../../../player/PlayerController";

/** Stop 1s short of EOF on UI scrubs so dragging to 100% does not immediately end playback. */
export const SEEKBAR_EOF_MARGIN_SEC = 1;

export interface PendingSeek {
  trackId: string;
  target: number;
  startedAt: number;
  inFlight: boolean;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Converts a horizontal pointer coordinate into a clamped seek time for a track rect.
 * Uses the full `[rectLeft, rectLeft + rectWidth]` range so pointer targeting matches the
 * visual fill and thumb 1:1.
 */
export function pointerXToSeekTime(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  duration: number,
): number {
  if (
    !Number.isFinite(clientX)
    || !Number.isFinite(rectLeft)
    || !Number.isFinite(rectWidth)
    || rectWidth <= 0
    || !Number.isFinite(duration)
    || duration <= 0
  ) {
    return 0;
  }

  const ratio = clamp((clientX - rectLeft) / rectWidth, 0, 1);
  return clampSeekTarget(ratio * duration, duration, SEEKBAR_EOF_MARGIN_SEC);
}

export function timeToProgressPercent(time: number, duration: number): number {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  return clamp((time / duration) * 100, 0, 100);
}

/**
 * Holds a requested seek position in the UI until either the async `seekTo` resolves and the
 * engine catches up within `toleranceSec`, or `settleWindowMs` elapses after completion.
 */
export function shouldHoldPendingSeek(
  pending: PendingSeek | null,
  trackId: string | null,
  engineTime: number,
  now: number,
  settleWindowMs = 750,
  toleranceSec = 0.75,
): boolean {
  if (!pending || !trackId || pending.trackId !== trackId) return false;
  if (pending.inFlight) return true;
  if (now - pending.startedAt >= settleWindowMs) return false;
  if (!Number.isFinite(engineTime)) return true;
  return Math.abs(engineTime - pending.target) > toleranceSec;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export interface ViewportBounds {
  width: number;
  height: number;
}

export interface TooltipPlacement {
  left: number;
  top: number;
  placement: "above" | "below";
}

/**
 * Computes fixed viewport coordinates for the seek preview pill, clamped on both axes so
 * ancestor `overflow-hidden` shells or narrow windows never clip it.
 */
export function computeSeekTooltipPlacement(
  ratio: number,
  trackRect: RectLike,
  tooltipSize: SizeLike,
  viewport: ViewportBounds,
  gap = 8,
  margin = 8,
): TooltipPlacement {
  const safeRatio = clamp(ratio, 0, 1);
  const trackWidth = Math.max(0, trackRect.width);
  const trackHeight = Math.max(0, trackRect.height);
  const tooltipWidth = Math.max(0, tooltipSize.width);
  const tooltipHeight = Math.max(0, tooltipSize.height);
  const viewportWidth = Math.max(0, viewport.width);
  const viewportHeight = Math.max(0, viewport.height);

  const halfWidth = tooltipWidth / 2;
  const rawX = trackRect.left + safeRatio * trackWidth;
  const minX = margin + halfWidth;
  const maxX = Math.max(minX, viewportWidth - margin - halfWidth);
  const left = clamp(rawX, minX, maxX);

  const neededAbove = trackRect.top - gap - tooltipHeight;
  if (neededAbove >= margin) {
    return {
      left,
      top: trackRect.top - gap,
      placement: "above",
    };
  }

  const belowTop = trackRect.top + trackHeight + gap;
  const maxBelowTop = Math.max(margin, viewportHeight - margin - tooltipHeight);
  return {
    left,
    top: Math.min(belowTop, maxBelowTop),
    placement: "below",
  };
}
