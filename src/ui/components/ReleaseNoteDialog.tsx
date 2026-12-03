import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { cn } from "@/lib/utils";
import { DiscordIcon, ListIcon } from "@/ui/icons";
import garajjIcon from "../../../assets/img/garajj.png";
import { parseReleaseNote, RELEASE_NOTE_BODY } from "../../internal/releaseNote";
import { ExternalLinkButton } from "./ExternalLinkButton";
import { DISCORD_INVITE_URL, GARAJJ_URL, GITHUB_RELEASES_URL } from "../links";

/** The cards land just after the note, so the note is read first. */
const cardIn = (delay: number) => ({
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0 },
  transition: { delay, type: "spring" as const, stiffness: 380, damping: 30 },
});

interface ReleaseNoteDialogProps {
  /** The version being announced, or null when there is nothing to announce. */
  version: string | null;
  onDismiss: () => void;
}

/**
 * Shown once after an update installs.
 *
 * Portalled and centred rather than dropped into the page, because it has to survive whatever
 * view happens to be mounted at startup — including the lyrics screen, which owns its own
 * scrolling and would clip anything rendered inside it.
 */
export function ReleaseNoteDialog({ version, onDismiss }: ReleaseNoteDialogProps) {
  const dismissRef = useRef<HTMLButtonElement>(null);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    if (!version) return;
    // Focus the way out, not a link: the dialog interrupts a launch nobody asked to have
    // interrupted, so Enter and Escape should both simply close it.
    dismissRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [version, onDismiss]);

  return createPortal(
    <AnimatePresence>
      {version ? (
        <motion.div
          /* Rounded to the window: a square scrim over a rounded window paints past the
             corner cutout. The variable is 0 when maximized, so it follows the window. */
          className="fixed inset-0 z-[200] flex items-center justify-center overflow-hidden rounded-[var(--window-radius)] bg-background/70 p-6 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          /* The scrim dismisses too — this is an announcement, not a decision. */
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) onDismiss();
          }}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="release-note-title"
            className="max-h-full w-full max-w-lg overflow-y-auto rounded-2xl bg-popover p-6 text-popover-foreground shadow-2xl ring-1 ring-border"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4, transition: { duration: 0.12 } }}
            transition={{ type: "spring", stiffness: 420, damping: 32, mass: 0.7 }}
          >
            <span className="text-[11px] font-medium uppercase tracking-[0.16em] text-primary">
              Updated
            </span>
            <h2 id="release-note-title" className="mt-1 text-xl font-bold tracking-tight">
              Zuno {version}
            </h2>

            {/* `whitespace-pre-line` so the note stays plain text: it is edited per release,
                and making it markdown would mean a renderer and an escaping question. The
                subreddit is linked where it is mentioned rather than as a button, so the
                sentence reads as a sentence. */}
            <p className="mt-3 whitespace-pre-line text-[13px] leading-relaxed text-muted-foreground">
              {parseReleaseNote(RELEASE_NOTE_BODY).map((segment, index) =>
                segment.kind === "text" ? (
                  segment.value
                ) : segment.kind === "strong" ? (
                  <strong
                    key={`${index}:${segment.value}`}
                    className="font-medium text-foreground/90"
                  >
                    {segment.value}
                  </strong>
                ) : (
                  <button
                    key={`${index}:${segment.value}`}
                    type="button"
                    className="font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => void openUrl(segment.url)}
                  >
                    {segment.value}
                  </button>
                ),
              )}
            </p>

            <motion.div
              {...cardIn(0.15)}
              className="relative mt-5 overflow-hidden rounded-2xl bg-[#0c0c0e] p-5 text-white ring-1 ring-white/10"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-16 -top-20 size-60 rounded-full bg-[#e3141b]/35 blur-3xl"
              />
              {/* Speed streaks from the Garajj logo, drifting like the wheel is moving. */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-8 right-0 flex w-1/2 flex-col items-end justify-between"
              >
                {[90, 65, 100, 50, 80, 40, 70].map((width, i) => (
                  <motion.span
                    key={i}
                    className="h-0.5 rounded-l-full bg-gradient-to-l from-[#e3141b] to-transparent"
                    style={{ width: `${width}%` }}
                    animate={reduceMotion ? undefined : { x: [0, -14, 0], opacity: [0.35, 0.8, 0.35] }}
                    transition={{ duration: 2.4, repeat: Infinity, delay: i * 0.18, ease: "easeInOut" }}
                  />
                ))}
              </span>

              <span className="absolute right-3 top-3 rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-white/70 ring-1 ring-white/15">
                Ad
              </span>

              <div className="relative flex items-center gap-3">
                <img
                  src={garajjIcon}
                  alt=""
                  className="size-12 rounded-xl bg-white p-1 shadow-lg shadow-[#e3141b]/30"
                />
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-white/55">
                    Also from BenzApps
                  </span>
                  <p className="text-lg font-bold leading-tight">
                    Garajj
                    <span className="text-sm font-medium text-white/60">
                      {" "}
                      · Vehicle Maintenance & Log
                    </span>
                  </p>
                </div>
              </div>

              <h3 className="relative mt-4 text-2xl font-extrabold leading-tight tracking-tight">
                Know every mile
                <br />
                of your car.
              </h3>
              <p className="relative mt-1.5 max-w-[85%] text-sm text-white/70">
                Fuel, services, parts and costs for everything you drive, and a nudge before the
                next service is due.
              </p>

              <div className="relative mt-4 flex items-center gap-3 rounded-xl bg-white/5 p-3 ring-1 ring-white/10">
                <span className="text-3xl font-black tabular-nums text-[#ff3b41]">15</span>
                <span className="text-xs leading-snug text-white/70">
                  <span className="font-semibold text-white">free Premium spots</span>
                  <br />
                  Android beta on Google Play
                </span>
                <ExternalLinkButton
                  label="Claim yours"
                  url={GARAJJ_URL}
                  className="ml-auto bg-[#e3141b] font-semibold text-white shadow-lg shadow-[#e3141b]/40 hover:bg-[#ff2a31]"
                />
              </div>
            </motion.div>

            <motion.div
              {...cardIn(0.25)}
              className="relative mt-3 overflow-hidden rounded-xl bg-[#5865F2] p-4 text-white"
            >
              <DiscordIcon
                size={120}
                aria-hidden="true"
                className="pointer-events-none absolute -bottom-8 -right-6 -rotate-12 opacity-15"
              />
              <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-white/70">
                New home for Zuno
              </span>
              <h3 className="mt-0.5 text-base font-bold">Hang out with us on Discord</h3>
              <p className="mt-1 max-w-[80%] text-sm text-white/80">
                Help, ideas and first looks at what's next. Quicker than a GitHub issue.
              </p>
              <ExternalLinkButton
                icon={<DiscordIcon size={15} aria-hidden="true" />}
                label="Join BenzApps"
                url={DISCORD_INVITE_URL}
                className="mt-3 bg-white font-semibold text-[#5865F2] hover:bg-white/90"
              />
            </motion.div>

            <div className="mt-5 flex flex-wrap items-center gap-2">
              <ExternalLinkButton
                icon={<ListIcon size={15} aria-hidden="true" />}
                label="Release notes"
                url={GITHUB_RELEASES_URL}
              />

              <button
                ref={dismissRef}
                type="button"
                className={cn(
                  "ml-auto rounded-full bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground",
                  "transition-opacity hover:opacity-90",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                )}
                onClick={onDismiss}
              >
                Got it
              </button>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}

