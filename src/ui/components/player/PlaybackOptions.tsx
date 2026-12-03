import { useEffect, useReducer, useState } from "react";
import { cn, formatMinutesSeconds } from "@/lib/utils";
import { RangeSlider } from "@/components/motion/range-slider";
import { Switch } from "@/components/motion/switch";
import { Tooltip } from "@/components/motion/tooltip";
import { ClockIcon, SpeedIcon } from "@/ui/icons";
import { playerController, usePlayerSelector } from "../../../player/playerStore";
import { FloatingPanel } from "../FloatingPanel";
import { MiniEqualizer } from "./MiniEqualizer";
import { NewBadge } from "../NewBadge";
import { isEqualizerFlat, useEqualizer, useEqualizerEnabled } from "../../settings/equalizer";
import { useAudioEngineMode } from "../../settings/audioEngine";

/** 0.05 steps (#215). The YouTube player snaps to its own 0.25 steps. */
const formatRate = (rate: number) => `${Number(rate.toFixed(2))}×`;

/** Sleep durations, plus "end of track" which is handled separately. */
const SLEEP_MINUTES = [15, 30, 45, 60, 90] as const;

// Ceil, not floor: a countdown showing 0:00 while a second is still running reads as stuck.
const formatCountdown = (remainingMs: number) => formatMinutesSeconds(Math.ceil(remainingMs / 1000));

/**
 * Playback speed, sleep timer and a mini equaliser, behind one control.
 *
 * They share a panel because they are the "how this plays" settings that belong next to the
 * transport rather than buried in Settings — a sleep timer you cannot see counting down is a
 * sleep timer you do not trust, and an equaliser you have to leave the song for to adjust gets
 * adjusted a lot less often than one sitting where you already are.
 */
export function PlaybackOptions() {
  const [isOpen, setIsOpen] = useState(false);
  // Read live rather than held in state: a locked track brings its own speed and pitch.
  const trackId = usePlayerSelector((state) => state.currentTrack?.id ?? null);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const rate = playerController.getPlaybackRate();
  const pitch = playerController.getPitch();
  const locked = trackId !== null && playerController.isTrackSpeedLocked();
  const canShiftPitch = useAudioEngineMode() === "rust";
  const [remainingMs, setRemainingMs] = useState<number | null>(
    () => playerController.getSleepTimerRemainingMs(),
  );

  const isSleeping = remainingMs !== null;
  const equalizer = useEqualizer();
  const equalizerEnabled = useEqualizerEnabled();
  const equalizerActive = equalizerEnabled && !isEqualizerFlat(equalizer);

  /*
   * Polled once a second rather than driven by player state: the deadline is wall-clock, so
   * nothing in the store changes as it counts down and there is no event to subscribe to.
   *
   * Only while a timer is set. This component lives in the player bar, so it is mounted for
   * the entire session — the comment here used to claim the interval was conditional while the
   * effect ran on `[]`, ticking once a second, forever, for a countdown almost nobody has
   * started. `applySleep` seeds `remainingMs` itself, which is what starts this.
   */
  useEffect(() => {
    if (!isSleeping) return;
    const tick = () => setRemainingMs(playerController.getSleepTimerRemainingMs());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [isSleeping]);

  const applyRate = (next: number) => {
    playerController.setPlaybackRate(Math.round(next * 100) / 100);
    rerender();
  };

  const applyPitch = (next: number) => {
    playerController.setPitch(next);
    rerender();
  };

  const applySleep = (minutes: number | null) => {
    playerController.setSleepTimer(minutes);
    setRemainingMs(playerController.getSleepTimerRemainingMs());
  };

  return (
    <FloatingPanel
      open={isOpen}
      onOpenChange={setIsOpen}
      side="top"
      triggerClassName="shrink-0"
      className="w-64"
      trigger={
        <Tooltip content="Speed, sleep timer and equaliser">
          <button
            type="button"
            onClick={() => setIsOpen((open) => !open)}
            aria-haspopup="dialog"
            aria-expanded={isOpen}
            aria-label="Playback options"
            className={cn(
              "flex h-8 items-center justify-center gap-1 rounded-full px-2 text-muted-foreground transition-colors",
              "hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              (isSleeping || rate !== 1 || pitch !== 0 || equalizerActive) && "text-primary",
            )}
          >
            {isSleeping ? (
              <>
                <ClockIcon size={17} aria-hidden="true" />
                <span className="text-[11px] tabular-nums">{formatCountdown(remainingMs)}</span>
              </>
            ) : rate !== 1 ? (
              <span className="text-[11px] font-semibold tabular-nums">{formatRate(rate)}</span>
            ) : (
              <SpeedIcon size={17} aria-hidden="true" />
            )}
          </button>
        </Tooltip>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Playback speed</span>
            <span className="flex items-center gap-1">
              <span className="text-[11px] tabular-nums text-muted-foreground">{formatRate(rate)}</span>
              <ResetButton label="Reset speed" disabled={rate === 1} onClick={() => applyRate(1)} />
            </span>
          </div>
          <RangeSlider
            value={rate}
            min={0.5}
            max={2}
            step={0.05}
            showTicks={false}
            onValueChange={applyRate}
            aria-label="Playback speed"
          />
        </div>

        {canShiftPitch && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground" id="pitch-label">Pitch</span>
            <span className="flex items-center gap-1">
              <ResetButton label="Reset pitch" disabled={pitch === 0} onClick={() => applyPitch(0)} />
              <span className="flex items-center rounded-lg bg-card p-0.5" role="group" aria-labelledby="pitch-label">
                <StepButton label="Lower pitch a semitone" disabled={pitch <= -12} onClick={() => applyPitch(pitch - 1)}>
                  −
                </StepButton>
                <span className={cn("min-w-8 text-center text-[11px] font-medium tabular-nums", pitch !== 0 && "text-primary")}>
                  {pitch > 0 ? `+${pitch}` : pitch}
                </span>
                <StepButton label="Raise pitch a semitone" disabled={pitch >= 12} onClick={() => applyPitch(pitch + 1)}>
                  +
                </StepButton>
              </span>
            </span>
          </div>
        )}

        {trackId !== null && (
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <span className="text-xs text-foreground" id="speed-lock-label">Remember for this track</span>
              <NewBadge />
            </span>
            <Switch
              checked={locked}
              onCheckedChange={(next) => {
                playerController.setTrackSpeedLocked(next);
                rerender();
              }}
              aria-labelledby="speed-lock-label"
            />
          </div>
        )}

        <div className="flex flex-col gap-1.5 border-t border-border pt-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Sleep timer</span>
            {isSleeping && (
              <span className="text-xs tabular-nums text-primary">
                {formatCountdown(remainingMs)} left
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {SLEEP_MINUTES.map((minutes) => (
              <button
                key={minutes}
                type="button"
                onClick={() => applySleep(minutes)}
                className="rounded-full bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {minutes} min
              </button>
            ))}
            {isSleeping && (
              <button
                type="button"
                onClick={() => applySleep(null)}
                className="rounded-full px-2.5 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </button>
            )}
          </div>
          <span className="text-[11px] text-muted-foreground">
            Fades out over the last 20 seconds.
          </span>
        </div>

        <MiniEqualizer />
      </div>
    </FloatingPanel>
  );
}

function ResetButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="rounded-full px-2 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 disabled:pointer-events-none disabled:text-muted-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      Reset
    </button>
  );
}

function StepButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "min-w-7 rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
    >
      {children}
    </button>
  );
}
