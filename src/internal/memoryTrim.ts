export const HIDDEN_MEMORY_TRIM_DELAY_MS = 15_000;

export type MemoryTrimReason =
  | "minimized"
  | "hidden"
  | "backgrounded"
  | "visibility-hidden";

export interface MemoryTrimSchedulerOptions {
  isEnabled: () => boolean;
  onTrim: (reason: MemoryTrimReason) => void;
  delayMs?: number;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface MemoryTrimScheduler {
  onMinimized: () => void;
  onHiddenToTray: () => void;
  onBackgrounded: () => void;
  onVisibilityHidden: () => void;
  onFocused: () => void;
  onVisibilityVisible: () => void;
  dispose: () => void;
}

/**
 * Coordinates cross-platform renderer memory trimming across minimize, tray-hide,
 * background blur, and document visibility transitions without double-trimming
 * within a single away cycle or thrashing on brief focus changes.
 */
export function createMemoryTrimScheduler(
  options: MemoryTrimSchedulerOptions,
): MemoryTrimScheduler {
  const delayMs = options.delayMs ?? HIDDEN_MEMORY_TRIM_DELAY_MS;
  const setTimer = options.setTimer ?? ((cb, ms) => globalThis.setTimeout(cb, ms) as unknown as number);
  const clearTimer = options.clearTimer ?? ((id) => globalThis.clearTimeout(id));

  let pendingTimer: number | null = null;
  let trimmedWhileAway = false;

  const cancelPending = () => {
    if (pendingTimer !== null) {
      clearTimer(pendingTimer);
      pendingTimer = null;
    }
  };

  const runTrim = (reason: MemoryTrimReason) => {
    cancelPending();
    if (trimmedWhileAway || !options.isEnabled()) return;
    trimmedWhileAway = true;
    options.onTrim(reason);
  };

  const scheduleTrim = (reason: MemoryTrimReason) => {
    if (trimmedWhileAway || pendingTimer !== null || !options.isEnabled()) return;
    pendingTimer = setTimer(() => {
      pendingTimer = null;
      runTrim(reason);
    }, delayMs);
  };

  const handleReturned = () => {
    cancelPending();
    trimmedWhileAway = false;
  };

  return {
    onMinimized: () => runTrim("minimized"),
    onHiddenToTray: () => runTrim("hidden"),
    onBackgrounded: () => scheduleTrim("backgrounded"),
    onVisibilityHidden: () => scheduleTrim("visibility-hidden"),
    onFocused: handleReturned,
    onVisibilityVisible: handleReturned,
    dispose: cancelPending,
  };
}
