/**
 * Self-check for seek clamping and failed pre-load seek recovery.
 * Ordinary controller seeks preserve exact timestamps up to `duration`, while the optional UI
 * EOF margin stays opt-in for SeekBar scrubbing.
 */
export {};

import type { DataSource } from "../datasource/DataSource";
import type { Track } from "../datasource/types";
import { clampSeekTarget, PlayerController, type SeekRequestEvent } from "./PlayerController";
import * as rustAudio from "./rustAudio";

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

await rustAudio.seek(42, async () => undefined);
check(rustAudio.getCurrentTime() === 42, "successful seek updates rustAudio positionSec");

let rejectedSeekFailed = false;
try {
  await rustAudio.seek(180, async () => {
    throw new Error("simulated seek failure");
  });
} catch {
  rejectedSeekFailed = true;
}
check(rejectedSeekFailed, "failed rustAudio seek propagates error");
check(
  rustAudio.getCurrentTime() === 42,
  "failed rustAudio seek rolls back positionSec to last confirmed value",
);

// Concurrent Rust seeks must serialize in order and coalesce intermediate targets.
const dispatchedOrder: number[] = [];
let resolveFirst!: () => void;
const s1 = rustAudio.seek(
  10,
  (pos) =>
    new Promise<void>((resolve) => {
      dispatchedOrder.push(pos);
      resolveFirst = resolve;
    }),
);
const s2 = rustAudio.seek(50, async (pos) => {
  dispatchedOrder.push(pos);
});
const s3 = rustAudio.seek(120, async (pos) => {
  dispatchedOrder.push(pos);
});
check(
  dispatchedOrder.length === 1 && dispatchedOrder[0] === 10,
  "second/third seeks wait until in-flight Rust seek finishes",
);
resolveFirst();
await Promise.all([s1, s2, s3]);
check(
  dispatchedOrder.length === 2 && dispatchedOrder[0] === 10 && dispatchedOrder[1] === 120,
  "queued intermediate seek is coalesced so Rust receives only 10 then 120",
);
check(rustAudio.getCurrentTime() === 120, "coalesced seek lands on latest target 120");

// Stale failure does not roll back a newer seek, and a subsequent failure rolls back to confirmed 120.
let staleRollbackBlocked = false;
let rejectStaleSeek!: (err: Error) => void;
const staleFirst = rustAudio.seek(
  175,
  () =>
    new Promise<void>((_resolve, reject) => {
      rejectStaleSeek = reject;
    }),
);
const newerFailing = rustAudio.seek(179, async () => {
  throw new Error("newer failure");
});
rejectStaleSeek(new Error("stale failure"));
try {
  await staleFirst;
} catch {
  staleRollbackBlocked = true;
}
let newerRejected = false;
try {
  await newerFailing;
} catch {
  newerRejected = true;
}
check(staleRollbackBlocked && newerRejected, "both failing serialized seeks reject");
check(
  rustAudio.getCurrentTime() === 120,
  "failing newer seek rolls back to last confirmed 120, not unconfirmed 175",
);

// Loaded-track seek failure emits the rolled-back engine position instead of the failed target.
const loadedController = new PlayerController(failingSource);
loadedController.restoreSession({
  currentTrack: track,
  history: [],
  queue: [track],
  queueIndex: 0,
  status: "paused",
  positionSec: 42,
  volume: 1,
  muted: false,
  autoplayEnabled: false,
  playbackOrderMode: "in-order",
});
const internals = loadedController as unknown as {
  loadedTrackId: string | null;
  audioEngine: { seekTo: (s: number) => Promise<void>; getCurrentTime: () => number; getDuration: () => number };
};
internals.loadedTrackId = track.id;
internals.audioEngine = {
  getDuration: () => 180,
  getCurrentTime: () => 42,
  seekTo: async () => {
    throw new Error("simulated loaded seek failure");
  },
};
const loadedSeeks: SeekRequestEvent[] = [];
const stopLoaded = loadedController.onSeek((event) => loadedSeeks.push(event));
await loadedController.seekTo(180);
stopLoaded();
check(
  loadedSeeks.length === 1 && loadedSeeks[0]?.targetSec === 42,
  "failed loaded-track seek emits reverted engine position instead of failed target",
);

// Out-of-order concurrent PlayerController.seekTo resolutions only emit the latest request.
let resolveSlowSeek!: () => void;
let rejectSlowSeek!: (err: Error) => void;
let seekCall = 0;
let currentMockTime = 42;
internals.audioEngine = {
  getDuration: () => 180,
  getCurrentTime: () => currentMockTime,
  seekTo: (target: number) => {
    seekCall += 1;
    if (seekCall === 1) {
      return new Promise<void>((resolve) => {
        resolveSlowSeek = () => {
          currentMockTime = target;
          resolve();
        };
      });
    }
    if (seekCall === 2) {
      currentMockTime = target;
      return Promise.resolve();
    }
    if (seekCall === 3) {
      return new Promise<void>((_resolve, reject) => {
        rejectSlowSeek = reject;
      });
    }
    currentMockTime = target;
    return Promise.resolve();
  },
};
const raceSeeks: SeekRequestEvent[] = [];
const stopRace = loadedController.onSeek((event) => raceSeeks.push(event));
const slowPromise = loadedController.seekTo(15);
const fastPromise = loadedController.seekTo(95);
await fastPromise;
resolveSlowSeek();
await slowPromise;
check(
  raceSeeks.length === 1 && raceSeeks[0]?.targetSec === 95,
  "out-of-order slow seek resolution does not emit obsolete target 15",
);

// Older failing seek that rejects after a newer successful seek must not emit a stale rollback.
const slowFailPromise = loadedController.seekTo(30);
const newerSuccessPromise = loadedController.seekTo(110);
await newerSuccessPromise;
rejectSlowSeek(new Error("late failure"));
await slowFailPromise;
stopRace();
check(
  raceSeeks.length === 2 && raceSeeks[1]?.targetSec === 110,
  "late failing seek does not emit stale rollback over newer seek 110",
);

console.log("seekTarget: ok");
