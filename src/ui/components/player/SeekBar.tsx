import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useHoverCapable } from "@/lib/hooks/use-hover-capable";
import { cn, formatMinutesSeconds } from "@/lib/utils";
import {
  clampSeekTarget,
  playerController,
  shallowEqual,
  usePlayerSelector,
} from "../../../player/playerStore";
import { useReduceMotion } from "../../settings/renderEffects";
import {
  computeSeekTooltipPlacement,
  pointerXToSeekTime,
  SEEKBAR_EOF_MARGIN_SEC,
  shouldHoldPendingSeek,
  timeToProgressPercent,
  type PendingSeek,
} from "./seekBarMath";

/**
 * Smallest time delta worth a re-render. The readout is whole seconds and the bar advances
 * about one pixel per quarter-second at typical widths, so anything finer is invisible.
 * 0.2s caps the player bar at ~5 renders/second instead of 60.
 */
const TIME_COMMIT_THRESHOLD_S = 0.2;
const PLAYING_POLL_MS = (TIME_COMMIT_THRESHOLD_S * 1000) / 2;
/** Poll period when playback is not advancing. */
const IDLE_POLL_MS = 250;

const KEYBOARD_STEP_SEC = 5;
const KEYBOARD_PAGE_STEP_SEC = 15;
const TOOLTIP_GAP_PX = 8;
const TOOLTIP_VIEWPORT_MARGIN_PX = 8;
const KEYBOARD_SEEK_KEYS = new Set([
  "ArrowLeft",
  "ArrowDown",
  "ArrowRight",
  "ArrowUp",
  "PageDown",
  "PageUp",
  "Home",
  "End",
]);

interface DragSession {
  pointerId: number;
  trackId: string;
  target: number;
}

function trySetPointerCapture(element: HTMLElement, pointerId: number): void {
  try {
    element.setPointerCapture(pointerId);
  } catch {
    // Synthetic pointer events or detached elements can throw NotFoundError/InvalidStateError.
  }
}

function tryReleasePointerCapture(element: HTMLElement | null, pointerId: number): void {
  if (!element) return;
  try {
    if (element.hasPointerCapture?.(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
  } catch {
    // Capture may already have been released by the platform.
  }
}

const formatTime = formatMinutesSeconds;

export function SeekBar() {
  const state = usePlayerSelector(
    (player) => ({ currentTrack: player.currentTrack, status: player.status }),
    shallowEqual,
  );
  const trackId = state.currentTrack?.id ?? null;
  const reduceMotion = useReduceMotion();
  const hoverCapable = useHoverCapable();

  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [tooltipText, setTooltipText] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const keyboardSeekRef = useRef<{ trackId: string; target: number } | null>(null);
  const pendingSeekRef = useRef<PendingSeek | null>(null);
  const isHoveringRef = useRef(false);
  const tooltipRatioRef = useRef(0);
  const displayedTimeRef = useRef(0);
  const durationRef = useRef(0);
  const trackIdRef = useRef<string | null>(trackId);
  trackIdRef.current = trackId;

  const placeTooltip = useCallback(() => {
    const inputEl = inputRef.current;
    const tipEl = tooltipRef.current;
    if (!inputEl || !tipEl) return;

    const placed = computeSeekTooltipPlacement(
      tooltipRatioRef.current,
      inputEl.getBoundingClientRect(),
      { width: tipEl.offsetWidth, height: tipEl.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      TOOLTIP_GAP_PX,
      TOOLTIP_VIEWPORT_MARGIN_PX,
    );
    tipEl.style.left = `${placed.left}px`;
    tipEl.style.top = `${placed.top}px`;
    tipEl.style.transform = placed.placement === "above"
      ? "translate(-50%, -100%)"
      : "translate(-50%, 0)";
  }, []);

  const showTooltipAtTime = useCallback((time: number) => {
    const nextDuration = durationRef.current;
    tooltipRatioRef.current = timeToProgressPercent(time, nextDuration) / 100;
    const nextLabel = formatTime(time);
    setTooltipText((prev) => (prev === nextLabel ? prev : nextLabel));
    placeTooltip();
  }, [placeTooltip]);

  const hideTooltip = useCallback(() => {
    setTooltipText((prev) => (prev === null ? prev : null));
  }, []);

  const setDisplayedTime = useCallback((time: number) => {
    const safeTime = Number.isFinite(time) ? Math.max(0, time) : 0;
    displayedTimeRef.current = safeTime;
    setCurrentTime(safeTime);
  }, []);

  const setMeasuredDuration = useCallback((nextDuration: number) => {
    const safeDuration = Number.isFinite(nextDuration) && nextDuration > 0 ? nextDuration : 0;
    if (safeDuration === durationRef.current) return;
    durationRef.current = safeDuration;
    setDuration(safeDuration);
  }, []);

  const commitSeek = useCallback((targetTrackId: string, target: number) => {
    const clamped = clampSeekTarget(target, durationRef.current, SEEKBAR_EOF_MARGIN_SEC);
    pendingSeekRef.current = {
      trackId: targetTrackId,
      target: clamped,
      startedAt: performance.now(),
      inFlight: true,
    };
    setDisplayedTime(clamped);
    void playerController.seekTo(clamped).finally(() => {
      const pending = pendingSeekRef.current;
      if (pending && pending.trackId === targetTrackId && pending.target === clamped) {
        pending.inFlight = false;
        pending.startedAt = performance.now();
      }
    });
  }, [setDisplayedTime]);

  const finishDrag = useCallback((
    element: HTMLElement | null,
    pointerId: number,
    commit: boolean,
  ) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== pointerId) return;

    // Clear session first so a follow-up `lostpointercapture` after `pointerup` is a no-op.
    dragSessionRef.current = null;
    setIsDragging(false);
    tryReleasePointerCapture(element, pointerId);

    if (!commit || session.trackId !== trackIdRef.current) {
      setDisplayedTime(playerController.getCurrentTime());
      if (!isHoveringRef.current || !hoverCapable) hideTooltip();
      return;
    }

    commitSeek(session.trackId, session.target);
    if (!isHoveringRef.current || !hoverCapable) hideTooltip();
  }, [commitSeek, hideTooltip, hoverCapable, setDisplayedTime]);

  const abortActiveDrag = useCallback(() => {
    const session = dragSessionRef.current;
    if (!session) return;
    finishDrag(inputRef.current, session.pointerId, false);
  }, [finishDrag]);

  const flushKeyboardSeek = useCallback((commit: boolean) => {
    const active = keyboardSeekRef.current;
    if (!active) return;
    keyboardSeekRef.current = null;
    if (!isHoveringRef.current || !hoverCapable) hideTooltip();
    if (commit && active.trackId === trackIdRef.current) {
      commitSeek(active.trackId, active.target);
      return;
    }
    setDisplayedTime(playerController.getCurrentTime());
  }, [commitSeek, hideTooltip, hoverCapable, setDisplayedTime]);

  const hasFiniteDuration = Number.isFinite(duration) && duration > 0;
  const isDisabled = !state.currentTrack || state.status === "loading" || !hasFiniteDuration;

  // Reset displayed time, duration, and any in-flight drag before paint on track changes.
  useLayoutEffect(() => {
    const activeDrag = dragSessionRef.current;
    if (activeDrag) {
      dragSessionRef.current = null;
      setIsDragging(false);
      tryReleasePointerCapture(inputRef.current, activeDrag.pointerId);
    }
    keyboardSeekRef.current = null;
    pendingSeekRef.current = null;
    isHoveringRef.current = false;
    hideTooltip();
    setMeasuredDuration(playerController.getDuration());
    setDisplayedTime(playerController.getCurrentTime());
  }, [hideTooltip, setDisplayedTime, setMeasuredDuration, trackId]);

  useEffect(() => {
    if (state.status === "error") {
      pendingSeekRef.current = null;
      setDisplayedTime(playerController.getCurrentTime());
    }
  }, [setDisplayedTime, state.status]);

  useEffect(() => {
    if (isDisabled) {
      abortActiveDrag();
      keyboardSeekRef.current = null;
      isHoveringRef.current = false;
      hideTooltip();
    }
  }, [abortActiveDrag, hideTooltip, isDisabled]);

  // Cancel any stuck gesture if the window blurs or hides mid-scrub, and on unmount.
  useEffect(() => {
    const abortAll = () => {
      isHoveringRef.current = false;
      abortActiveDrag();
      flushKeyboardSeek(false);
      hideTooltip();
    };
    const handleVisibilityChange = () => {
      if (document.hidden) abortAll();
    };
    window.addEventListener("blur", abortAll);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", abortAll);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      abortAll();
    };
  }, [abortActiveDrag, flushKeyboardSeek, hideTooltip]);

  // Keep the portalled tooltip anchored when the window/bar moves or resizes, and re-measure
  // once its text mounts or changes width (e.g., 59:59 -> 1:00:00).
  useLayoutEffect(() => {
    if (tooltipText === null || isDisabled) return;
    placeTooltip();
  }, [isDisabled, placeTooltip, tooltipText]);

  useEffect(() => {
    if (tooltipText === null || isDisabled) return;

    const inputEl = inputRef.current;
    const tipEl = tooltipRef.current;
    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(placeTooltip)
      : null;
    if (inputEl && observer) observer.observe(inputEl);
    if (tipEl && observer) observer.observe(tipEl);

    window.addEventListener("resize", placeTooltip);
    window.addEventListener("scroll", placeTooltip, true);
    window.addEventListener("transitionend", placeTooltip, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", placeTooltip);
      window.removeEventListener("scroll", placeTooltip, true);
      window.removeEventListener("transitionend", placeTooltip, true);
    };
  }, [isDisabled, placeTooltip, tooltipText]);

  // Sync immediately when an external source (OS media controls, MiniPlayer, Lyrics) seeks.
  useEffect(() => {
    return playerController.onSeek(({ trackId: soughtTrackId, targetSec }) => {
      if (soughtTrackId !== trackIdRef.current) return;
      if (dragSessionRef.current || keyboardSeekRef.current) return;
      pendingSeekRef.current = {
        trackId: soughtTrackId,
        target: targetSec,
        startedAt: performance.now(),
        inFlight: false,
      };
      setDisplayedTime(targetSec);
    });
  }, [setDisplayedTime]);

  // Poll the engine during playback/idle, committing only when the value moved enough to matter.
  useEffect(() => {
    const tick = () => {
      if (dragSessionRef.current || keyboardSeekRef.current) return;

      const engineTime = playerController.getCurrentTime();
      const pending = pendingSeekRef.current;
      if (shouldHoldPendingSeek(pending, trackIdRef.current, engineTime, performance.now())) {
        if (pending && displayedTimeRef.current !== pending.target) {
          setDisplayedTime(pending.target);
        }
      } else {
        pendingSeekRef.current = null;
        if (Math.abs(engineTime - displayedTimeRef.current) >= TIME_COMMIT_THRESHOLD_S) {
          setDisplayedTime(engineTime);
        }
      }

      setMeasuredDuration(playerController.getDuration());
    };

    tick();
    const intervalId = window.setInterval(
      tick,
      state.status === "playing" ? PLAYING_POLL_MS : IDLE_POLL_MS,
    );
    return () => window.clearInterval(intervalId);
  }, [setDisplayedTime, setMeasuredDuration, state.status, trackId]);

  const handleSeekStart = (event: React.PointerEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (isDisabled || !trackId) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    // Prevent the browser's built-in range drag from racing pointer capture and `onChange`.
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    keyboardSeekRef.current = null;

    const rect = event.currentTarget.getBoundingClientRect();
    const target = pointerXToSeekTime(event.clientX, rect.left, rect.width, durationRef.current);

    dragSessionRef.current = {
      pointerId: event.pointerId,
      trackId,
      target,
    };
    setIsDragging(true);
    trySetPointerCapture(event.currentTarget, event.pointerId);
    setDisplayedTime(target);
    showTooltipAtTime(target);
  };

  const handleSeekMove = (event: React.PointerEvent<HTMLInputElement>) => {
    const session = dragSessionRef.current;
    if (session) {
      if (session.pointerId !== event.pointerId) return;
      if (session.trackId !== trackIdRef.current) {
        finishDrag(event.currentTarget, event.pointerId, false);
        return;
      }

      const rect = event.currentTarget.getBoundingClientRect();
      const target = pointerXToSeekTime(event.clientX, rect.left, rect.width, durationRef.current);
      session.target = target;
      setDisplayedTime(target);
      showTooltipAtTime(target);
      return;
    }

    if (isDisabled || !hoverCapable || event.pointerType !== "mouse") return;
    isHoveringRef.current = true;
    const rect = event.currentTarget.getBoundingClientRect();
    const hoverTime = pointerXToSeekTime(event.clientX, rect.left, rect.width, durationRef.current);
    showTooltipAtTime(hoverTime);
  };

  const handlePointerLeave = () => {
    isHoveringRef.current = false;
    if (!dragSessionRef.current && !keyboardSeekRef.current) {
      hideTooltip();
    }
  };

  const handleInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    // Pointer gestures compute targets directly from `clientX`; `onChange` stays for assistive
    // technology / keyboard fallback.
    const activeTrackId = trackIdRef.current;
    if (dragSessionRef.current || isDisabled || !activeTrackId) return;
    commitSeek(activeTrackId, Number(event.target.value));
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const activeTrackId = trackIdRef.current;
    if (isDisabled || !activeTrackId || !KEYBOARD_SEEK_KEYS.has(event.key)) return;

    const current = keyboardSeekRef.current?.trackId === activeTrackId
      ? keyboardSeekRef.current.target
      : displayedTimeRef.current;
    const max = durationRef.current;
    let next: number;

    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = current - KEYBOARD_STEP_SEC;
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = current + KEYBOARD_STEP_SEC;
        break;
      case "PageDown":
        next = current - KEYBOARD_PAGE_STEP_SEC;
        break;
      case "PageUp":
        next = current + KEYBOARD_PAGE_STEP_SEC;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = max;
        break;
      default:
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    const clamped = clampSeekTarget(next, max, SEEKBAR_EOF_MARGIN_SEC);
    keyboardSeekRef.current = { trackId: activeTrackId, target: clamped };
    setDisplayedTime(clamped);
    showTooltipAtTime(clamped);
  };

  const handleKeyUp = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!KEYBOARD_SEEK_KEYS.has(event.key)) return;
    flushKeyboardSeek(true);
  };

  const shownTime = hasFiniteDuration ? currentTime : 0;
  const progressPercent = timeToProgressPercent(shownTime, duration);

  return (
    <div
      className="group/seek flex w-full items-center gap-2.5"
      onClick={(event) => event.stopPropagation()}
    >
      <span className="min-w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {formatTime(shownTime)}
      </span>

      <div className="relative flex h-5 w-full items-center">
        <input
          ref={inputRef}
          type="range"
          min={0}
          max={hasFiniteDuration ? duration : 0}
          step="any"
          value={shownTime}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={() => flushKeyboardSeek(true)}
          onPointerDown={handleSeekStart}
          onPointerMove={handleSeekMove}
          onPointerLeave={handlePointerLeave}
          onPointerUp={(event) => finishDrag(event.currentTarget, event.pointerId, true)}
          onPointerCancel={(event) => finishDrag(event.currentTarget, event.pointerId, false)}
          onLostPointerCapture={(event) => finishDrag(event.currentTarget, event.pointerId, false)}
          disabled={isDisabled}
          aria-label="Seek"
          aria-valuetext={`${formatTime(shownTime)} of ${formatTime(duration)}`}
          className="peer absolute inset-0 z-10 h-full w-full cursor-pointer touch-none select-none opacity-0 disabled:cursor-default"
        />

        {/* Visual rail + thumb are separated from the native input so WebView2, WKWebView,
            and WebKitGTK render identically and align 1:1 with pointer coordinates. */}
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none relative h-1 w-full overflow-hidden rounded-full bg-muted",
            isDisabled && "opacity-50",
            !reduceMotion && "transition-[height] duration-150",
            !isDisabled && hoverCapable && "peer-hover:h-1.5",
            !isDisabled && isDragging && "h-1.5",
          )}
        >
          <div
            className="h-full w-full origin-left rounded-full bg-primary"
            style={{ transform: `scaleX(${progressPercent / 100})` }}
          />
        </div>

        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-0 shadow-sm",
            !reduceMotion && "transition-opacity duration-150",
            !isDisabled && "peer-focus-visible:opacity-100",
            !isDisabled && hoverCapable && "peer-hover:opacity-100",
            !isDisabled && isDragging && "opacity-100",
            isDisabled && "hidden",
          )}
          style={{ left: `${progressPercent}%` }}
        />

        {/* Focus ring mirrored onto the rail container since the native input is transparent. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-1/2 h-3 -translate-y-1/2 rounded-full peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background"
        />
      </div>

      <span className="min-w-10 shrink-0 text-xs tabular-nums text-muted-foreground">
        {formatTime(duration)}
      </span>

      {tooltipText !== null && !isDisabled && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={tooltipRef}
              role="tooltip"
              aria-hidden="true"
              className="pointer-events-none fixed z-50 whitespace-nowrap rounded-md bg-popover px-2 py-0.5 text-[11px] font-medium tabular-nums text-popover-foreground shadow-md ring-1 ring-border"
            >
              {tooltipText}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
