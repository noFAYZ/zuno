import { clampSeekTarget } from "../../../player/PlayerController";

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
  return clampSeekTarget(ratio * duration, duration);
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
