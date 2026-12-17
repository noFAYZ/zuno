/**
 * Self-check for seek clamping. The EOF margin must not affect ordinary seeks or playback.
 */
export {};

import { clampSeekTarget } from "./PlayerController";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

check(clampSeekTarget(45, 180) === 45, "a seek in the middle of a track is unchanged");
check(clampSeekTarget(180, 180) === 179, "seeking to EOF stops one second short");
check(clampSeekTarget(179.5, 180) === 179, "a seek within the final second stops short");
check(clampSeekTarget(0, 0) === 0, "an unknown duration does not invent an EOF margin");
check(clampSeekTarget(-5, 180) === 0, "negative seek targets clamp to zero");
check(clampSeekTarget(Number.NaN, 180) === 0, "non-finite seek targets are rejected");

console.log("seekTarget: ok");