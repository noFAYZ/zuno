/**
 * Self-check for seek clamping and failed pre-load seek recovery.
 * Ordinary controller seeks preserve exact timestamps up to `duration`, while the optional UI
 * EOF margin stays opt-in for SeekBar scrubbing.
 */
export {};

import type { DataSource } from "../datasource/DataSource";
import type { Track } from "../datasource/types";
import { clampSeekTarget, PlayerController, type SeekRequestEvent } from "./PlayerController";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

check(clampSeekTarget(45, 180) === 45, "a seek in the middle of a track is unchanged");
check(clampSeekTarget(180, 180) === 180, "ordinary seekTo allows exact duration without EOF margin");
check(clampSeekTarget(179.5, 180) === 179.5, "ordinary seekTo preserves timestamps in the final second");
check(clampSeekTarget(200, 180) === 180, "ordinary seekTo clamps past duration to duration");
check(clampSeekTarget(180, 180, 1) === 179, "UI scrub with 1s EOF margin stops one second short");
check(clampSeekTarget(179.5, 180, 1) === 179, "UI scrub within the final second stops short");
check(clampSeekTarget(0, 0, 1) === 0, "an unknown duration does not invent an EOF margin");
check(clampSeekTarget(-5, 180) === 0, "negative seek targets clamp to zero");
check(clampSeekTarget(Number.NaN, 180) === 0, "non-finite seek targets are rejected");

const track: Track = {
  id: "local-test-1",
  title: "Test Track",
  artist: "Test Artist",
  source: "local",
  durationSec: 180,
};

const failingSource = {
  async getTrack() {
    return track;
  },
  async getStreamUrl() {
    throw new Error("unused");
  },
  async getStreamData() {
    throw new Error("simulated load failure");
  },
} as unknown as DataSource;

const controller = new PlayerController(failingSource);
const emittedSeeks: SeekRequestEvent[] = [];
const stopListening = controller.onSeek((event) => emittedSeeks.push(event));

controller.restoreSession({
  currentTrack: track,
  history: [],
  queue: [track],
  queueIndex: 0,
  status: "paused",
  positionSec: 0,
  volume: 1,
  muted: false,
  autoplayEnabled: false,
  playbackOrderMode: "in-order",
});

await controller.seekTo(179.5);
stopListening();

check(
  emittedSeeks.length === 1 && emittedSeeks[0]?.targetSec === 179.5,
  "controller.seekTo preserves 179.5s without applying UI EOF margin",
);
check(
  controller.getState().status === "error",
  "failed seek-triggered load transitions controller to error state",
);
check(
  controller.getCurrentTime() === 0,
  "failed seek-triggered load clears pendingSeekTime so getCurrentTime returns 0",
);
check(
  controller.exportSession().positionSec === 0,
  "failed seek-triggered load does not persist unreachable positionSec",
);

console.log("seekTarget: ok");
