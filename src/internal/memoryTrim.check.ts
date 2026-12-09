/**
 * Self-check for the cross-platform minimize/background memory trim scheduler.
 */
export {};

import {
  HIDDEN_MEMORY_TRIM_DELAY_MS,
  createMemoryTrimScheduler,
  type MemoryTrimReason,
} from "./memoryTrim";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

let nextTimerId = 1;
const timers = new Map<number, { cb: () => void; at: number }>();
let now = 0;

const fakeSetTimer = (cb: () => void, ms: number): number => {
  const id = nextTimerId++;
  timers.set(id, { cb, at: now + ms });
  return id;
};

const fakeClearTimer = (id: number): void => {
  timers.delete(id);
};

const advanceBy = (ms: number): void => {
  now += ms;
  for (const [id, entry] of [...timers.entries()]) {
    if (entry.at <= now) {
      timers.delete(id);
      entry.cb();
    }
  }
};

// 1. Immediate trim on minimize/tray-hide and deduplication until restored.
{
  const trimmed: MemoryTrimReason[] = [];
  const scheduler = createMemoryTrimScheduler({
    isEnabled: () => true,
    onTrim: (reason) => trimmed.push(reason),
    setTimer: fakeSetTimer,
    clearTimer: fakeClearTimer,
  });

  scheduler.onMinimized();
  scheduler.onHiddenToTray();
  scheduler.onVisibilityHidden();
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS + 1000);
  equal(trimmed.join(","), "minimized", "deduplicates repeated trim signals while away");

  scheduler.onFocused();
  scheduler.onHiddenToTray();
  equal(trimmed.join(","), "minimized,hidden", "allows trimming again after focus returns");
  scheduler.dispose();
}

// 2. Backgrounded / visibilitychange(hidden) debounces 15s and cancels on focus/visible.
{
  const trimmed: MemoryTrimReason[] = [];
  const scheduler = createMemoryTrimScheduler({
    isEnabled: () => true,
    onTrim: (reason) => trimmed.push(reason),
    setTimer: fakeSetTimer,
    clearTimer: fakeClearTimer,
  });

  scheduler.onBackgrounded();
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS - 1000);
  equal(trimmed.length, 0, "does not trim before 15s background threshold");

  scheduler.onFocused();
  advanceBy(5000);
  equal(trimmed.length, 0, "focus before 15s cancels pending background trim");

  scheduler.onVisibilityHidden();
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS);
  equal(trimmed.join(","), "visibility-hidden", "hidden > 15s triggers trim once");

  scheduler.onVisibilityVisible();
  scheduler.onBackgrounded();
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS);
  equal(trimmed.join(","), "visibility-hidden,backgrounded", "backgrounded > 15s triggers trim");
  scheduler.dispose();
}

// 3. Respects trimMemoryOnMinimize toggle (including mid-timer disable).
{
  let enabled = false;
  const trimmed: MemoryTrimReason[] = [];
  const scheduler = createMemoryTrimScheduler({
    isEnabled: () => enabled,
    onTrim: (reason) => trimmed.push(reason),
    setTimer: fakeSetTimer,
    clearTimer: fakeClearTimer,
  });

  scheduler.onMinimized();
  scheduler.onBackgrounded();
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS);
  equal(trimmed.length, 0, "skips all trims when disabled");

  enabled = true;
  scheduler.onBackgrounded();
  enabled = false;
  advanceBy(HIDDEN_MEMORY_TRIM_DELAY_MS);
  equal(trimmed.length, 0, "re-checks setting before executing delayed trim");
  scheduler.dispose();
}

console.log("memoryTrim: ok");
