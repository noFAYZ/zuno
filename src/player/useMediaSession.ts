import { useCallback, useEffect, useMemo, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PlayerState } from "./PlayerController";
import type { PlayerControllerActions } from "./playerStore";
import { logInternalWarn } from "../internal/logging";
import { useLinuxMediaSession } from "../ui/settings/mediaSession";
import { useOfflineArtworkUrl } from "./offlineStore";
import { onPosition } from "./rustAudio";

type NativeMediaAction =
  | "play"
  | "pause"
  | "playPause"
  | "next"
  | "previous"
  | { action: "seekTo"; positionSec: number }
  | { action: "seekBy"; offsetSec: number }
  | { action: "setVolume"; volume: number };

/** Settle delay before publishing new-track metadata/timeline so rapid skips don't spam OS overlays. */
const TRACK_CHANGE_SETTLE_MS = 1200;
const POSITION_SYNC_MIN_INTERVAL_MS = 900;
const METADATA_RETRY_DELAYS_MS = [250, 1000, 2500] as const;

interface NativeMediaPayload {
  title: string | null;
  artist: string | null;
  artworkUrl: string | null;
  status: PlayerState["status"];
  durationSec: number | null;
  positionSec: number;
  forceMetadata: boolean;
}

const usesNativeWindowsMediaSession =
  isTauri() && /Windows/i.test(navigator.userAgent);
/*
 * macOS goes through MPNowPlayingInfoCenter rather than the WebView's media session, because
 * only the native centre reaches Control Center, the lock screen and the F7-F9 keys. The Rust
 * side (`macos_media.rs`) has always been built and registered — it simply had no caller, so
 * the app was invisible to macOS media controls.
 *
 * Linux registers its own MPRIS2 D-Bus interface (`linux_media.rs`, via souvlaki) rather than
 * relying on WebKitGTK's own bridge, because the bridge doesn't surface next/previous through
 * the desktop widget or media keys. Unlike Windows/macOS this one has an on/off switch — the
 * existing "Show in system media controls" setting — since it's the only platform that ever had
 * one to turn off.
 */
const usesNativeMacosMediaSession =
  isTauri() && /Macintosh|Mac OS X/i.test(navigator.userAgent);
const usesNativeLinuxMediaSession =
  isTauri() && /Linux/i.test(navigator.userAgent);
const usesNativeMediaSession =
  usesNativeWindowsMediaSession ||
  usesNativeMacosMediaSession ||
  usesNativeLinuxMediaSession;

function getNativeMediaCommand(linuxEnabled: boolean): string | null {
  if (usesNativeWindowsMediaSession) return "update_windows_media_session";
  if (usesNativeMacosMediaSession) return "update_macos_media_session";
  if (usesNativeLinuxMediaSession && linuxEnabled) return "update_linux_media_session";
  return null;
}

function getNativeMediaControlEvent(linuxEnabled: boolean): string | null {
  if (usesNativeWindowsMediaSession) return "windows-media-control";
  if (usesNativeMacosMediaSession) return "macos-media-control";
  if (usesNativeLinuxMediaSession && linuxEnabled) return "linux-media-control";
  return null;
}

function getBrowserPlaybackState(status: PlayerState["status"]): MediaSessionPlaybackState {
  if (status === "playing" || status === "loading") return "playing";
  if (status === "paused") return "paused";
  return "none";
}

function getClampedPosition(duration: number, position: number): number {
  const safePosition = Number.isFinite(position) ? Math.max(0, position) : 0;
  if (!Number.isFinite(duration) || duration <= 0) return safePosition;
  return Math.min(duration, safePosition);
}

/**
 * Only the two fields this actually reads.
 *
 * Taking the whole `PlayerState` made every caller a subscriber to all of it — including
 * volume, which commits on every pointer move — to satisfy a signature that never looked at
 * more than the track and the status.
 */
type MediaSessionState = Pick<PlayerState, "currentTrack" | "status">;

export function useMediaSession(
  state: MediaSessionState,
  controller: PlayerControllerActions,
): void {
  const linuxMediaSession = useLinuxMediaSession();
  // The browser `mediaSession` bridge must stay off everywhere a native session exists:
  // WebView2, WKWebView and WebKitGTK all bridge it to SMTC / MPNowPlayingInfoCenter / MPRIS on
  // their own, so enabling it too produces a second now-playing entry and double-fired media
  // keys. On Linux this also means turning the setting off hides Zuno from system media
  // controls entirely, rather than falling back to the browser bridge.
  const mediaSessionEnabled = !usesNativeMediaSession && linuxMediaSession;
  // ponytail: turning the toggle off just stops sending updates — the MPRIS entry freezes at
  // its last state instead of disappearing, since souvlaki has no unregister call. Add a
  // drop_controls command in linux_media.rs if a live "off" needs to clear it.
  const nativeMediaCommand = useMemo(
    () => getNativeMediaCommand(linuxMediaSession),
    [linuxMediaSession],
  );
  const nativeMediaControlEvent = useMemo(
    () => getNativeMediaControlEvent(linuxMediaSession),
    [linuxMediaSession],
  );
  // A downloaded song's saved cover, so the OS media controls keep their artwork offline.
  const offlineArtworkUrl = useOfflineArtworkUrl(state.currentTrack?.artworkUrl);
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const latestOfflineArtworkRef = useRef(offlineArtworkUrl);
  latestOfflineArtworkRef.current = offlineArtworkUrl;

  const mountedRef = useRef(true);
  const pendingNativeRef = useRef<{
    command: string;
    context: string;
    update: NativeMediaPayload;
  } | null>(null);
  const nativeInFlightRef = useRef(false);
  const lastPublishedTrackIdRef = useRef<string | null>(null);
  const lastPositionSentAtRef = useRef(0);
  const nativeSettleTimerRef = useRef<number | null>(null);
  const nativeRetryTimersRef = useRef<number[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingNativeRef.current = null;
    };
  }, []);

  const clearNativeTimers = useCallback(() => {
    if (nativeSettleTimerRef.current !== null) {
      window.clearTimeout(nativeSettleTimerRef.current);
      nativeSettleTimerRef.current = null;
    }
    for (const timerId of nativeRetryTimersRef.current) {
      window.clearTimeout(timerId);
    }
    nativeRetryTimersRef.current = [];
  }, []);

  const drainNativeQueue = useCallback(async () => {
    if (nativeInFlightRef.current) return;
    nativeInFlightRef.current = true;
    try {
      while (mountedRef.current && pendingNativeRef.current) {
        const next = pendingNativeRef.current;
        pendingNativeRef.current = null;
        try {
          await invoke(next.command, { update: next.update });
        } catch (error) {
          logInternalWarn(`useMediaSession native ${next.context} update failed`, {
            error: String(error),
          });
        }
      }
    } finally {
      nativeInFlightRef.current = false;
    }
  }, []);

  const sendNativeMediaUpdate = useCallback((
    context: string,
    forceMetadata = false,
    positionOverride?: number,
  ) => {
    if (!nativeMediaCommand) return;

    const { currentTrack: track, status } = latestStateRef.current;
    const artwork = latestOfflineArtworkRef.current;
    const duration = controller.getDuration() || track?.durationSec || 0;
    const nextUpdate: NativeMediaPayload = {
      title: track?.title ?? null,
      artist: track?.artist ?? null,
      artworkUrl: artwork ?? track?.artworkUrl ?? null,
      status,
      durationSec: duration || null,
      positionSec: getClampedPosition(
        duration,
        positionOverride ?? controller.getCurrentTime(),
      ),
      forceMetadata,
    };

    const previousPending = pendingNativeRef.current;
    pendingNativeRef.current = {
      command: nativeMediaCommand,
      context,
      update: previousPending
        ? { ...nextUpdate, forceMetadata: previousPending.update.forceMetadata || forceMetadata }
        : nextUpdate,
    };
    void drainNativeQueue();
  }, [controller, drainNativeQueue, nativeMediaCommand]);

  const publishNativeNow = useCallback((
    context: string,
    forceMetadata = false,
    positionOverride?: number,
  ) => {
    if (!nativeMediaCommand) return;
    clearNativeTimers();

    const trackId = latestStateRef.current.currentTrack?.id ?? null;
    const trackNotPublishedYet = trackId !== null && lastPublishedTrackIdRef.current !== trackId;
    const shouldForceMetadata = forceMetadata || trackNotPublishedYet;

    lastPublishedTrackIdRef.current = trackId;
    lastPositionSentAtRef.current = performance.now();
    sendNativeMediaUpdate(context, shouldForceMetadata, positionOverride);

    if (shouldForceMetadata && trackId !== null) {
      nativeRetryTimersRef.current = METADATA_RETRY_DELAYS_MS.map((delayMs) =>
        window.setTimeout(() => {
          if (latestStateRef.current.currentTrack?.id !== trackId) return;
          sendNativeMediaUpdate("state retry", true);
        }, delayMs),
      );
    }
  }, [clearNativeTimers, nativeMediaCommand, sendNativeMediaUpdate]);

  useEffect(() => {
    if (!nativeMediaCommand) {
      clearNativeTimers();
      pendingNativeRef.current = null;
      lastPublishedTrackIdRef.current = null;
      return;
    }

    return controller.onSeek(({ trackId, targetSec }) => {
      if (!latestStateRef.current.currentTrack || trackId !== latestStateRef.current.currentTrack.id) {
        return;
      }
      // Explicit seeks bypass the skip-settle delay and 900 ms position throttle, even when paused.
      publishNativeNow("seek", false, targetSec);
    });
  }, [clearNativeTimers, controller, nativeMediaCommand, publishNativeNow]);

  useEffect(() => {
    if (!nativeMediaControlEvent) return;

    const unlistenPromise = listen<NativeMediaAction>(
      nativeMediaControlEvent,
      ({ payload }) => {
        if (typeof payload === "object" && payload !== null) {
          if (payload.action === "seekTo") void controller.seekTo(payload.positionSec);
          if (payload.action === "seekBy" && Number.isFinite(payload.offsetSec)) {
            void controller.seekTo(controller.getCurrentTime() + payload.offsetSec);
          }
          if (payload.action === "setVolume") void controller.setVolume(payload.volume);
          return;
        }

        if (payload === "play") void controller.play();
        if (payload === "pause") void controller.pause();
        if (payload === "playPause") void controller.togglePlayPause();
        if (payload === "next") void controller.skipToNext();
        if (payload === "previous") void controller.skipToPrevious();
      },
    );

    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, [controller, nativeMediaControlEvent]);

  useEffect(() => {
    if (!nativeMediaCommand) return;

    const track = state.currentTrack;
    if (!track) {
      publishNativeNow("clear", true);
      return;
    }

    if (track.id !== lastPublishedTrackIdRef.current) {
      // Explicit pause during the settle window should publish immediately instead of staying stale.
      if (state.status === "paused") {
        publishNativeNow("paused", true);
        return;
      }
      clearNativeTimers();
      nativeSettleTimerRef.current = window.setTimeout(() => {
        nativeSettleTimerRef.current = null;
        publishNativeNow("track settle", true);
      }, TRACK_CHANGE_SETTLE_MS);
      return;
    }

    publishNativeNow("state", true);
  }, [clearNativeTimers, nativeMediaCommand, offlineArtworkUrl, publishNativeNow, state.currentTrack, state.status]);

  useEffect(() => () => clearNativeTimers(), [clearNativeTimers]);

  /*
   * Position goes out once per second while playing, once the current track has settled.
   *
   * Paused/seeked positions are already pushed immediately by `publishNativeNow` and `onSeek`,
   * avoiding 1 Hz idle IPC churn.
   */
  useEffect(() => {
    if (!nativeMediaCommand || !state.currentTrack || state.status !== "playing") return;

    /*
     * Rust's position events too: a hidden, silent page's timers drop to about one a minute, and
     * the OS reads back whatever position was sent last, so tray playback drifted (#79).
     */
    const trackId = state.currentTrack.id;
    const tick = () => {
      if (lastPublishedTrackIdRef.current !== trackId) return;
      if (performance.now() - lastPositionSentAtRef.current < POSITION_SYNC_MIN_INTERVAL_MS) return;
      lastPositionSentAtRef.current = performance.now();
      sendNativeMediaUpdate("position");
    };
    const intervalId = window.setInterval(tick, 1000);
    const stopListening = onPosition(tick);
    return () => {
      window.clearInterval(intervalId);
      stopListening();
    };
  }, [nativeMediaCommand, sendNativeMediaUpdate, state.currentTrack, state.status]);

  useEffect(() => {
    if (mediaSessionEnabled || !("mediaSession" in navigator)) return;

    // Toggle turned off, or the platform uses its native session: clear whatever the
    // browser bridge was showing so no duplicate now-playing entry survives.
    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = "none";
      for (const action of [
        "play", "pause", "stop", "nexttrack", "previoustrack",
        "seekto", "seekbackward", "seekforward",
      ] as MediaSessionAction[]) {
        navigator.mediaSession.setActionHandler(action, null);
      }
    } catch {
      // WebView media-session support varies by installed runtime version.
    }
  }, [mediaSessionEnabled]);

  useEffect(() => {
    if (!mediaSessionEnabled || !("mediaSession" in navigator)) return;

    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
      play: () => void controller.play(),
      pause: () => void controller.pause(),
      stop: () => void controller.pause(),
      nexttrack: () => void controller.skipToNext(),
      previoustrack: () => void controller.skipToPrevious(),
      seekto: (details) => {
        if (details.seekTime !== undefined) void controller.seekTo(details.seekTime);
      },
      seekbackward: (details) => {
        const offset = details.seekOffset ?? 10;
        void controller.seekTo(Math.max(0, controller.getCurrentTime() - offset));
      },
      seekforward: (details) => {
        const offset = details.seekOffset ?? 10;
        void controller.seekTo(controller.getCurrentTime() + offset);
      },
    };

    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(
          action as MediaSessionAction,
          handler as MediaSessionActionHandler,
        );
      } catch {
        // WebView media-session support varies by installed runtime version.
      }
    }

    return () => {
      for (const action of Object.keys(handlers) as MediaSessionAction[]) {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch {
          // Ignore actions unsupported by the current WebView runtime.
        }
      }
    };
  }, [controller, mediaSessionEnabled]);

  const browserPublishedTrackIdRef = useRef<string | null>(null);
  const browserSettleTimerRef = useRef<number | null>(null);

  const clearBrowserSettleTimer = useCallback(() => {
    if (browserSettleTimerRef.current !== null) {
      window.clearTimeout(browserSettleTimerRef.current);
      browserSettleTimerRef.current = null;
    }
  }, []);

  const publishBrowserMedia = useCallback((positionOverride?: number) => {
    if (!mediaSessionEnabled || !("mediaSession" in navigator)) return;
    clearBrowserSettleTimer();

    const { currentTrack: track, status } = latestStateRef.current;
    browserPublishedTrackIdRef.current = track?.id ?? null;
    try {
      navigator.mediaSession.metadata = track
        ? new MediaMetadata({
            title: track.title,
            artist: track.artist,
            artwork: track.artworkUrl ? [{ src: track.artworkUrl }] : [],
          })
        : null;
      navigator.mediaSession.playbackState = getBrowserPlaybackState(status);
      if (track) {
        const duration = controller.getDuration() || track.durationSec || 0;
        if (duration > 0) {
          navigator.mediaSession.setPositionState({
            duration,
            playbackRate: 1,
            position: getClampedPosition(
              duration,
              positionOverride ?? controller.getCurrentTime(),
            ),
          });
        }
      }
    } catch {
      // WebView media-session support varies by installed runtime version.
    }
  }, [clearBrowserSettleTimer, controller, mediaSessionEnabled]);

  useEffect(() => {
    if (!mediaSessionEnabled || !("mediaSession" in navigator)) {
      clearBrowserSettleTimer();
      browserPublishedTrackIdRef.current = null;
      return;
    }

    return controller.onSeek(({ trackId, targetSec }) => {
      if (!latestStateRef.current.currentTrack || trackId !== latestStateRef.current.currentTrack.id) {
        return;
      }
      publishBrowserMedia(targetSec);
    });
  }, [clearBrowserSettleTimer, controller, mediaSessionEnabled, publishBrowserMedia]);

  useEffect(() => {
    if (!mediaSessionEnabled || !("mediaSession" in navigator)) return;

    const track = state.currentTrack;
    if (!track) {
      publishBrowserMedia();
      return;
    }

    if (track.id !== browserPublishedTrackIdRef.current) {
      if (state.status === "paused") {
        publishBrowserMedia();
        return;
      }
      clearBrowserSettleTimer();
      browserSettleTimerRef.current = window.setTimeout(() => {
        browserSettleTimerRef.current = null;
        publishBrowserMedia();
      }, TRACK_CHANGE_SETTLE_MS);
      return;
    }

    publishBrowserMedia();
  }, [clearBrowserSettleTimer, mediaSessionEnabled, publishBrowserMedia, state.currentTrack, state.status]);

  useEffect(() => () => clearBrowserSettleTimer(), [clearBrowserSettleTimer]);

  useEffect(() => {
    if (
      !mediaSessionEnabled
      || !("mediaSession" in navigator)
      || !state.currentTrack
      || state.status !== "playing"
    ) return;

    const trackId = state.currentTrack.id;
    const updatePosition = () => {
      if (browserPublishedTrackIdRef.current !== trackId) return;
      const duration = controller.getDuration() || state.currentTrack?.durationSec || 0;
      const position = getClampedPosition(duration, controller.getCurrentTime());
      if (duration > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration,
            playbackRate: 1,
            position,
          });
        } catch {
          // WebView media-session support varies by installed runtime version.
        }
      }
    };

    const intervalId = window.setInterval(updatePosition, 1000);
    return () => window.clearInterval(intervalId);
  }, [controller, state.currentTrack, state.status, mediaSessionEnabled]);
}
