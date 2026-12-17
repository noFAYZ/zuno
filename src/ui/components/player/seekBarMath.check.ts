/**
 * Self-checks for pure SeekBar math: pointer mapping, pending-seek guards, and dual-axis tooltip
 * viewport clamping.
 */
export {};

import {
  clamp,
  computeSeekTooltipPlacement,
  pointerXToSeekTime,
  shouldHoldPendingSeek,
  timeToProgressPercent,
  type PendingSeek,
} from "./seekBarMath";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

check(clamp(5, 0, 10) === 5, "clamp keeps in-range values");
check(clamp(-2, 0, 10) === 0, "clamp bounds values below min");
check(clamp(20, 0, 10) === 10, "clamp bounds values above max");
check(clamp(Number.NaN, 3, 10) === 3, "clamp falls back to min on non-finite input");

check(pointerXToSeekTime(150, 100, 200, 120) === 30, "pointer midpoint maps to quarter track");
check(pointerXToSeekTime(50, 100, 200, 120) === 0, "pointer left of track clamps to zero");
check(pointerXToSeekTime(350, 100, 200, 120) === 119, "pointer past right edge respects 1s EOF margin");
check(pointerXToSeekTime(150, 100, 0, 120) === 0, "zero track width returns zero");
check(pointerXToSeekTime(150, 100, 200, 0) === 0, "zero duration returns zero");
check(pointerXToSeekTime(Number.POSITIVE_INFINITY, 100, 200, 120) === 0, "non-finite pointer returns zero");

check(timeToProgressPercent(60, 120) === 50, "progress percent computes midpoint");
check(timeToProgressPercent(-10, 120) === 0, "negative progress percent clamps to 0");
check(timeToProgressPercent(200, 120) === 100, "overflow progress percent clamps to 100");
check(timeToProgressPercent(10, 0) === 0, "zero duration yields 0% progress");

const pending: PendingSeek = { trackId: "track-a", target: 90, startedAt: 1000, inFlight: false };
check(!shouldHoldPendingSeek(null, "track-a", 0, 1100), "null pending seek does not hold");
check(!shouldHoldPendingSeek(pending, null, 0, 1100), "null track id does not hold");
check(!shouldHoldPendingSeek(pending, "track-b", 0, 1100), "pending seek clears when track changes");
check(shouldHoldPendingSeek(pending, "track-a", 10, 1200), "holds while within settle window and far from target");
check(!shouldHoldPendingSeek(pending, "track-a", 89.6, 1200), "releases once engine catches up within tolerance");
check(!shouldHoldPendingSeek(pending, "track-a", 10, 1800), "releases once settle window elapses");
check(
  shouldHoldPendingSeek({ ...pending, inFlight: true }, "track-a", 10, 5000),
  "holds while async seekTo is still in flight",
);

const normalTip = computeSeekTooltipPlacement(
  0.5,
  { left: 100, top: 600, width: 400, height: 20 },
  { width: 44, height: 22 },
  { width: 1000, height: 700 },
);
check(
  normalTip.placement === "above" && normalTip.left === 300 && normalTip.top === 592,
  "tooltip sits centered 8px above track when space permits",
);

const leftClampedTip = computeSeekTooltipPlacement(
  0,
  { left: 4, top: 600, width: 400, height: 20 },
  { width: 44, height: 22 },
  { width: 1000, height: 700 },
);
check(leftClampedTip.left === 30, "tooltip clamps to left viewport margin + half width");

const rightClampedTip = computeSeekTooltipPlacement(
  1,
  { left: 590, top: 600, width: 406, height: 20 },
  { width: 44, height: 22 },
  { width: 1000, height: 700 },
);
check(rightClampedTip.left === 970, "tooltip clamps to right viewport margin - half width");

const topFlippedTip = computeSeekTooltipPlacement(
  0.5,
  { left: 100, top: 10, width: 200, height: 20 },
  { width: 44, height: 22 },
  { width: 1000, height: 700 },
);
check(
  topFlippedTip.placement === "below" && topFlippedTip.top === 38,
  "tooltip flips below track when clipped near top edge",
);

const tinyViewportTip = computeSeekTooltipPlacement(
  0.5,
  { left: 100, top: 20, width: 200, height: 20 },
  { width: 44, height: 22 },
  { width: 1000, height: 50 },
);
check(
  tinyViewportTip.placement === "below" && tinyViewportTip.top === 20,
  "flipped tooltip still clamps within bottom viewport margin",
);

console.log("seekBarMath: ok");
