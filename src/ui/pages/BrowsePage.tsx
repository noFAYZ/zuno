import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { SpinnerSteps } from "@/components/motion/loader";
import { ArrowLeftIcon, DownloadIcon, PlayIcon, ShuffleIcon } from "@/ui/icons";
import { playDownloads } from "../downloadsPlayback";
import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import type {
  Album,
  Artist,
  BrowsePage as BrowsePageData,
  BrowseSurface,
  BrowseTarget,
  Playlist,
  Track,
} from "../../datasource/types";
import type { LibraryController } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import { logInternalError } from "../../internal/logging";
import { removeAllDownloads, useOfflineState } from "../../player/offlineStore";
import { BrowseShelves } from "../components/BrowseShelves";
import { TrackRow } from "../components/TrackRow";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { useNowPlaying } from "../hooks/useNowPlaying";
import { loadFailedMessage } from "../../internal/connectivity";
import { subscribeCacheInvalidation, useActiveCacheScope } from "../../internal/cache";
import {
  FreshnessBadge,
  RefreshButton,
  useWindowFocusRevalidate,
} from "../components/FreshnessControls";
import { formatRefreshErrorMessage } from "../components/freshnessFormat";
import { canCommitScopedResult } from "./viewMemoryCache";

/**
 * "downloads" is not a YouTube feed — it reads from the offline store on this machine. It
 * lives here anyway because from the user's side it is the same question ("what can I play?"),
 * and it is the one tab that still works with no connection at all.
 */
export type BrowseTab = BrowseSurface | "downloads";

const SURFACES: Array<{ value: BrowseTab; label: string }> = [
  { value: "explore", label: "Explore" },
  { value: "charts", label: "Charts" },
  { value: "moods", label: "Moods & genres" },
  { value: "podcasts", label: "Podcasts" },
  { value: "downloads", label: "Downloads" },
];

function formatSize(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * YouTube Music's browse feeds — explore, charts, moods and podcasts.
 *
 * All four are the same shape (titled shelves of mixed content), so they share one page with
 * a surface switcher rather than becoming four near-identical files. Shelves render by what
 * they actually contain, because a feed row mixes albums, playlists and artists freely and
 * which appears where changes without notice.
 */
export function BrowsePage({
  initialTab = "explore",
  playerController,
  libraryController,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: {
  /** Which tab to open on. Downloads is reached this way from the home page. */
  initialTab?: BrowseTab;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
  onOpenAlbum: (album: Album) => void;
  onOpenArtist: (artist: Artist) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
}) {
  const [surface, setSurface] = useState<BrowseTab>(initialTab);
  /*
   * Chips drill into further feeds. Kept as a stack inside this page rather than as new tabs:
   * a mood is a filter of the feed you are already in, not a separate destination, and going
   * back should return you to the shelf you tapped from.
   */
  const [drillDown, setDrillDown] = useState<
    Array<{ browseId: string; title: string; params?: string }>
  >([]);
  const isDownloads = surface === "downloads" && drillDown.length === 0;
  const target: BrowseTarget = drillDown[drillDown.length - 1]
    ?? (surface === "downloads" ? "explore" : surface);
  const offline = useOfflineState();
  const downloads = useMemo(
    () => Object.values(offline.entries).sort((left, right) => right.downloadedAt - left.downloadedAt),
    [offline.entries],
  );
  /*
   * Songs still arriving, listed above the finished ones. Without these the tab looks empty
   * for as long as a download takes, which is exactly when you go looking at it.
   */
  const inFlight = useMemo(() => {
    const ids = [
      ...(offline.downloadingId ? [offline.downloadingId] : []),
      ...offline.queued,
    ];
    return ids
      .map((id) => offline.pending[id])
      .filter((track): track is NonNullable<typeof track> => Boolean(track));
  }, [offline.downloadingId, offline.pending, offline.queued]);
  const accountScope = useActiveCacheScope();
  const [invalidationToken, setInvalidationToken] = useState(0);
  const [page, setPage] = useState<BrowsePageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<DataSourceFreshnessInfo | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [confirmRemoveAll, setConfirmRemoveAll] = useState(false);
  const { currentTrackId, isPlaying } = useNowPlaying();
  const { openTrackMenu, openPlaylistPicker } = useTrackContextMenu();
  const pageRef = useRef<BrowsePageData | null>(page);
  const targetRef = useRef<BrowseTarget>(target);
  const targetKey = typeof target === "string" ? target : `${target.browseId}:${target.params ?? ""}`;
  const targetKeyRef = useRef(targetKey);
  const manualRefreshSeqRef = useRef(0);
  pageRef.current = page;
  targetRef.current = target;
  targetKeyRef.current = targetKey;

  useEffect(() => subscribeCacheInvalidation((event) => {
    if (event.reason === "privacy") return;
    if (
      event.scope.type === "all"
      || event.scope.type === "account"
      || (event.scope.type === "category" && event.scope.category === "browse")
    ) {
      setInvalidationToken((token) => token + 1);
    }
  }), []);

  useEffect(() => {
    manualRefreshSeqRef.current += 1;
    setIsManualRefreshing(false);
    // Downloads never hits the network, so the feed fetch is skipped entirely.
    if (isDownloads) {
      setFreshness(null);
      return;
    }

    let cancelled = false;
    const requestScope = accountScope;
    setPage(null);
    setError(null);
    setFreshness(null);

    libraryController
      .getBrowsePage(target, {
        onFreshness: (info) => {
          if (!cancelled && canCommitScopedResult(requestScope)) setFreshness(info);
        },
      })
      .then((loaded) => {
        if (!cancelled && canCommitScopedResult(requestScope)) setPage(loaded);
      })
      .catch((cause: unknown) => {
        logInternalError("BrowsePage.load failed", cause, { surface });
        if (!cancelled && canCommitScopedResult(requestScope)) {
          setError(loadFailedMessage("Could not load this feed."));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accountScope, invalidationToken, isDownloads, libraryController, surface, target]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const handleManualRefresh = useCallback(async () => {
    if (isDownloads || isManualRefreshing) return;
    const activeTarget = targetRef.current;
    const activeTargetKey = targetKeyRef.current;
    const requestScope = accountScope;
    const refreshSeq = ++manualRefreshSeqRef.current;
    const hasVisiblePage = pageRef.current !== null;
    setIsManualRefreshing(true);

    const isRefreshCurrent = () =>
      manualRefreshSeqRef.current === refreshSeq
      && targetKeyRef.current === activeTargetKey
      && canCommitScopedResult(requestScope);

    try {
      const loaded = await libraryController.getBrowsePage(activeTarget, {
        forceRefresh: true,
        onFreshness: (info) => {
          if (isRefreshCurrent()) {
            setFreshness(info);
          }
        },
      });
      if (!isRefreshCurrent()) return;
      setPage(loaded);
      setError(null);
    } catch (cause) {
      if (!isRefreshCurrent()) return;
      logInternalError("BrowsePage.refresh failed", cause, { surface });
      const message = formatRefreshErrorMessage(cause, "Could not refresh this feed.");
      if (hasVisiblePage) {
        showToast(message);
      } else {
        setError(message);
      }
    } finally {
      if (isRefreshCurrent()) {
        setIsManualRefreshing(false);
      }
    }
  }, [accountScope, isDownloads, isManualRefreshing, libraryController, showToast, surface]);

  useWindowFocusRevalidate({
    category: "browse",
    enabled: !isDownloads && page !== null && !error,
    isBusy: isManualRefreshing || page === null,
    onRevalidate: () => {
      const activeTarget = targetRef.current;
      const activeTargetKey = targetKeyRef.current;
      const requestScope = accountScope;
      void libraryController
        .getBrowsePage(activeTarget, {
          onFreshness: (info) => {
            if (targetKeyRef.current === activeTargetKey && canCommitScopedResult(requestScope)) {
              setFreshness(info);
            }
          },
        })
        .then((loaded) => {
          if (targetKeyRef.current === activeTargetKey && canCommitScopedResult(requestScope)) {
            setPage(loaded);
          }
        })
        .catch(() => {
          // Best-effort focus revalidation.
        });
    },
  });

  const playShelfTrack = (shelfTracks: Track[], track: Track) => {
    void playerController.playTrackById(track.id, shelfTracks);
  };

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {drillDown.length > 0 && (
              <button
                type="button"
                onClick={() => setDrillDown((stack) => stack.slice(0, -1))}
                aria-label="Back"
                className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowLeftIcon size={18} aria-hidden="true" />
              </button>
            )}
            <h1 className="text-3xl font-bold tracking-[-0.02em] text-foreground">
              {drillDown[drillDown.length - 1]?.title ?? (isDownloads ? "Downloads" : "Browse")}
            </h1>
            {!isDownloads && <FreshnessBadge freshness={freshness} />}
          </div>
          {!isDownloads && (
            <RefreshButton
              onRefresh={() => void handleManualRefresh()}
              isRefreshing={isManualRefreshing}
              freshness={freshness}
              label="Refresh feed"
              showLabel
              variant="pill"
              tooltipSide="bottom"
            />
          )}
        </div>
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Browse feed">
          {SURFACES.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={surface === item.value && drillDown.length === 0}
              onClick={() => {
                setSurface(item.value);
                setDrillDown([]);
              }}
              className={cn(
                "rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                surface === item.value
                  ? "bg-primary text-primary-foreground"
                  : "bg-card text-muted-foreground hover:text-foreground",
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      {isDownloads ? (
        downloads.length === 0 && inFlight.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-card text-muted-foreground">
              <DownloadIcon size={24} aria-hidden="true" />
            </span>
            <p className="text-sm font-medium text-foreground">Nothing downloaded yet</p>
            <p className="max-w-sm text-sm text-muted-foreground">
              Use the download button on any song to keep it on this machine. Downloaded songs
              play without a connection.
            </p>
          </div>
        ) : (
          <section className="flex flex-col gap-3">
            <div className="flex items-end justify-between gap-4">
              <p className="text-sm text-muted-foreground">
                {downloads.length} {downloads.length === 1 ? "song" : "songs"} ·{" "}
                {formatSize(offline.usedBytes)}
                {inFlight.length > 0 ? ` · ${inFlight.length} in progress` : ""}
                {offline.downloadingId
                  ? offline.progress !== null
                    ? ` · downloading ${offline.progress}%`
                    : " · downloading"
                  : ""}

              </p>
              <div className="flex shrink-0 gap-2">
                {downloads.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => void playDownloads(false)}
                      className="flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <PlayIcon size={16} aria-hidden="true" />
                      Play all
                    </button>
                    <button
                      type="button"
                      onClick={() => void playDownloads(true)}
                      className="flex items-center gap-1.5 rounded-full bg-card px-3.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ShuffleIcon size={16} aria-hidden="true" />
                      Shuffle
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (confirmRemoveAll) {
                      void removeAllDownloads();
                      setConfirmRemoveAll(false);
                      return;
                    }
                    setConfirmRemoveAll(true);
                  }}
                  onBlur={() => setConfirmRemoveAll(false)}
                  className={cn(
                    "shrink-0 rounded-full px-3.5 py-2 text-sm font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    confirmRemoveAll
                      ? "bg-destructive/10 text-destructive"
                      : "bg-card text-muted-foreground hover:text-foreground",
                  )}
                >
                  {confirmRemoveAll ? "Click again to remove all" : "Remove all"}
                </button>
              </div>
            </div>

            {inFlight.length > 0 && (
              <div className="flex flex-col gap-0.5">
                {inFlight.map((track, index) => {
                  const isActive = offline.downloadingId === track.id;
                  return (
                    <TrackRow
                      key={`pending:${track.id}`}
                      track={track}
                      index={index}
                      isCurrent={false}
                      isPlaying={false}
                      onSelect={() => playShelfTrack([track], track)}
                      onContextMenu={(event) => openTrackMenu(event, track)}
                      showDownload

                      showRating
                      className="opacity-70"
                      trailing={
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {isActive
                            ? offline.progress !== null
                              ? `${offline.progress}%`
                              : "Downloading"
                            : "Queued"}
                        </span>
                      }
                    />
                  );
                })}
              </div>
            )}

            <div className="flex flex-col gap-0.5">
              {downloads.map((entry, index) => (
                <TrackRow
                  key={entry.track.id}
                  track={entry.track}
                  index={index}
                  isCurrent={currentTrackId === entry.track.id}
                  isPlaying={isPlaying && currentTrackId === entry.track.id}
                  onSelect={() =>
                    playShelfTrack(downloads.map((item) => item.track), entry.track)
                  }
                  onContextMenu={(event) => openTrackMenu(event, entry.track)}
                  onQuickAdd={() => openPlaylistPicker(entry.track)}
                  onQuickAddToQueue={() => playerController.addToQueue(entry.track)}
                  showDownload

                  showRating
                  trailing={
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {formatSize(entry.byteLength)}
                    </span>
                  }
                />
              ))}
            </div>
          </section>
        )
      ) : error ? (
        <p className="px-2 py-10 text-center text-sm text-muted-foreground">{error}</p>
      ) : page === null ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
          <SpinnerSteps size={18} color="currentColor" />
          Loading {SURFACES.find((item) => item.value === surface)?.label}...
        </div>
      ) : page.shelves.length === 0 ? (
        <p className="px-2 py-10 text-center text-sm text-muted-foreground">
          YouTube Music returned nothing for this feed.
        </p>
      ) : (
        <BrowseShelves
          shelves={page.shelves}
          playerController={playerController}
          onOpenAlbum={onOpenAlbum}
          onOpenArtist={onOpenArtist}
          onOpenPlaylist={onOpenPlaylist}
          onFollowLink={(link) =>
            /* `params` travels with the id: for a mood the id is a constant and this is the
               only thing identifying which mood was tapped. */
            setDrillDown((stack) => [
              ...stack,
              { browseId: link.browseId, title: link.title, params: link.params },
            ])}
        />
      )}

      {toast && createPortal(
        <div
          className="fixed bottom-28 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-2 rounded-full bg-popover/95 px-4 py-2 text-sm text-foreground shadow-2xl backdrop-blur"
          role="status"
        >
          <span>{toast}</span>
        </div>,
        document.body,
      )}
    </div>
  );
}
