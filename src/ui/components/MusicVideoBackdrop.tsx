import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { loadYouTubeIframeApi, type YouTubePlayer } from "../../player/AudioEngine";
import { playerController } from "../../player/playerStore";
import { logInternalWarn } from "../../internal/logging";
import { getMusicVideoOffsetMs, useMusicVideoBlur } from "../settings/musicVideo";

/** Further apart than this and the video is seeked back to the audio. */
const MAX_DRIFT_SEC = 0.4;
const SYNC_INTERVAL_MS = 1000;

/**
 * The song's video, muted, following the audio (#217).
 *
 * Its own player rather than the audio engine's: the sound keeps coming from whichever engine
 * plays it, and this only ever seeks to match. Sized like a cover image, so 16:9 is cropped
 * rather than letterboxed.
 *
 * ponytail: plays `track.id`, so a song (not a video) shows YouTube's still art; resolve the
 * music-video counterpart from `/next` if that matters. Quality is YouTube's call: the IFrame
 * API no longer honours a requested quality.
 */
export function MusicVideoBackdrop({ videoId, isPlaying }: { videoId: string; isPlaying: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YouTubePlayer | null>(null);
  const blur = useMusicVideoBlur();

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let player: YouTubePlayer | null = null;
    const target = document.createElement("div");
    host.appendChild(target);

    loadYouTubeIframeApi()
      .then(() => {
        if (cancelled || !window.YT?.Player) return;
        player = new window.YT.Player(target, {
          width: 1280,
          height: 720,
          videoId,
          playerVars: {
            autoplay: 1,
            controls: 0,
            disablekb: 1,
            iv_load_policy: 3,
            mute: 1,
            origin: window.location.origin,
            playsinline: 1,
            rel: 0,
          },
          events: {
            onReady: () => {
              player?.mute();
              playerRef.current = player;
            },
            onStateChange: () => {},
            // A video that refuses to embed just leaves the backdrop empty.
            onError: () => {},
          },
        });
      })
      .catch((error: unknown) => logInternalWarn("MusicVideoBackdrop load failed", { error: String(error) }));

    return () => {
      cancelled = true;
      player?.destroy();
      playerRef.current = null;
      host.replaceChildren();
    };
  }, [videoId]);

  useEffect(() => {
    const sync = () => {
      const player = playerRef.current;
      if (!player) return;
      if (!isPlaying) {
        player.pauseVideo();
        return;
      }
      player.setPlaybackRate?.(playerController.getPlaybackRate());
      const position = playerController.getCurrentTime() - getMusicVideoOffsetMs() / 1000;
      if (position >= 0 && Math.abs(player.getCurrentTime() - position) > MAX_DRIFT_SEC) {
        player.seekTo(position, true);
      }
      if (player.getPlayerState() !== window.YT?.PlayerState.PLAYING) player.playVideo();
    };
    sync();
    const intervalId = window.setInterval(sync, SYNC_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [isPlaying]);

  return (
    <div
      ref={hostRef}
      className={cn(
        "absolute left-1/2 top-1/2 aspect-video min-h-full min-w-full -translate-x-1/2 -translate-y-1/2 [&_iframe]:size-full",
        blur && "scale-110 blur-2xl",
      )}
    />
  );
}
