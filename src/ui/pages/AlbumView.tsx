import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { CloseIcon, SearchIcon } from "@/ui/icons";
import { TrackRow } from "../components/TrackRow";
import { TrackListSkeleton } from "../components/Skeleton";
import { useNowPlaying } from "../hooks/useNowPlaying";
import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import type { Album, Track } from "../../datasource/types";
import type { LibraryController } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import { shuffleTracks } from "../../player/shuffleTracks";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { SelectionBar } from "../components/SelectionBar";
import { useTrackSelection } from "../hooks/useTrackSelection";
import { queueDownloads, useOfflineState } from "../../player/offlineStore";
import { ArtistLinks } from "../components/ArtistLinks";
import { formatCollectionMeta, MediaHeader } from "../components/MediaHeader";
import { useKeyboardShortcuts } from "../settings/keyboardShortcuts";
import { shouldStartPageSearch } from "./pageSearchKeyboard";
import { loadFailedMessage } from "../../internal/connectivity";
import { subscribeCacheInvalidation, useActiveCacheScope } from "../../internal/cache";
import { useWindowFocusRevalidate } from "../components/FreshnessControls";
import { formatRefreshErrorMessage } from "../components/freshnessFormat";
import { canCommitScopedResult } from "./viewMemoryCache";

/*
 * Collapsed search affordance that widens on hover/focus or while it holds a query —
 * the behaviour the original .playlistSearch width transition provided.
 */
const SEARCH_FIELD =
  "group/search flex min-h-8 items-center gap-1.5 overflow-hidden rounded-full bg-white/[0.04] px-2.5 " +
  "text-muted-foreground transition-[width,background-color] duration-200 cursor-text " +
  "hover:bg-white/[0.08] focus-within:bg-white/[0.08] focus-within:text-foreground " +
  "[&_input]:min-w-0 [&_input]:flex-1 [&_input]:bg-transparent [&_input]:text-sm " +
  "[&_input]:text-foreground [&_input]:outline-none [&_input]:placeholder:text-muted-foreground";
const SEARCH_FIELD_COLLAPSED = "w-9 hover:w-56 focus-within:w-56";

interface AlbumViewProps {
  album?: Album;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
}

function getTrackRenderKey(track: Track, index: number): string {
  return track.playlistItemId ?? `${track.id}:${index}`;
}

export function AlbumView({ album, playerController, libraryController }: AlbumViewProps) {
  const { openPlaylistPicker, openTrackMenu } = useTrackContextMenu();
  const keyboardShortcuts = useKeyboardShortcuts();
  const {
    currentTrackId,
    isPlaying,
    isLoading: isPlayerLoading,
    playbackOrderMode,
  } = useNowPlaying();
  const [tracks, setTracks] = useState<Track[]>([]);
  /*
   * Derived from the offline store so the header button can say what pressing it would do.
   * Recomputed from entries rather than tracked separately: a count kept in parallel with the
   * store is a count that drifts the moment a download finishes elsewhere.
   */
  const offlineState = useOfflineState();
  const downloadCounts = useMemo(
    () => ({
      downloaded: tracks.filter((track) => Boolean(offlineState.entries[track.id])).length,
      total: tracks.length,
    }),
    [tracks, offlineState.entries],
  );

  const accountScope = useActiveCacheScope();
  const [invalidationToken, setInvalidationToken] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<DataSourceFreshnessInfo | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [albumSearchQuery, setAlbumSearchQuery] = useState("");
  const albumSearchInputRef = useRef<HTMLInputElement | null>(null);
  const albumRef = useRef<Album | undefined>(album);
  const albumIdRef = useRef<string | undefined>(undefined);
  const prevAlbumTargetRef = useRef<{ albumId: string; scope: string } | null>(null);
  const manualRefreshSeqRef = useRef(0);
  const tracksRef = useRef<Track[]>([]);

  albumRef.current = album;
  albumIdRef.current = album?.id;
  tracksRef.current = tracks;
  const albumId = album?.id;

  useEffect(() => {
    if (!albumId) return;
    return subscribeCacheInvalidation((event) => {
      if (
        event.scope.type === "all"
        || event.scope.type === "account"
        || (event.scope.type === "category" && event.scope.category === "album")
        || (event.scope.type === "album" && event.scope.albumId === albumId)
      ) {
        setInvalidationToken((token) => token + 1);
      }
    });
  }, [albumId]);

  useEffect(() => {
    const activeAlbum = albumRef.current;
    if (!activeAlbum || !albumId) return;
    const prevTarget = prevAlbumTargetRef.current;
    const isContextChange = !prevTarget
      || prevTarget.albumId !== albumId
      || prevTarget.scope !== accountScope;
    prevAlbumTargetRef.current = { albumId, scope: accountScope };
    const requestScope = accountScope;
    const hadVisibleTracks = !isContextChange && tracksRef.current.length > 0;

    let active = true;
    if (isContextChange) {
      manualRefreshSeqRef.current += 1;
      setTracks([]);
      setAlbumSearchQuery("");
      setIsLoading(true);
      setError(null);
      setFreshness(null);
      setIsManualRefreshing(false);
    }
    let showedTracks = false;
    void libraryController.getAlbumTracks(
      activeAlbum,
      (updatedTracks) => {
        if (!active || !canCommitScopedResult(requestScope)) return;
        showedTracks = updatedTracks.length > 0;
        setTracks(updatedTracks);
        setError(null);
        if (updatedTracks.length > 0) setIsLoading(false);
      },
      {
        onFreshness: (info) => {
          if (active && canCommitScopedResult(requestScope)) {
            setFreshness(info);
          }
        },
      },
    )
      .then((items) => {
        if (!active || !canCommitScopedResult(requestScope)) return;
        showedTracks = true;
        setTracks(items);
        setError(null);
      })
      .catch(() => {
        if (active && canCommitScopedResult(requestScope) && !showedTracks && !hadVisibleTracks) {
          setError(loadFailedMessage("Unable to load this album."));
        }
      })
      .finally(() => {
        if (active && canCommitScopedResult(requestScope)) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [accountScope, albumId, invalidationToken, libraryController]);

  const visibleTracks = useMemo(() => {
    const query = albumSearchQuery.trim().toLocaleLowerCase();
    if (!query) return tracks;
    return tracks.filter((track) => [
      track.title,
      track.artist,
      track.album,
      ...(track.artists?.map((artist) => artist.name) ?? []),
    ].some((value) => value?.toLocaleLowerCase().includes(query)));
  }, [albumSearchQuery, tracks]);

  useEffect(() => {
    if (!album || isLoading || error || tracks.length === 0) return;

    const handlePageSearchKeyDown = (event: KeyboardEvent) => {
      if (!shouldStartPageSearch(event, keyboardShortcuts)) return;
      event.preventDefault();
      setAlbumSearchQuery((current) => `${current}${event.key}`);
      window.requestAnimationFrame(() => albumSearchInputRef.current?.focus());
    };

    window.addEventListener("keydown", handlePageSearchKeyDown);
    return () => window.removeEventListener("keydown", handlePageSearchKeyDown);
  }, [album, error, isLoading, keyboardShortcuts, tracks.length]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const handleManualRefresh = useCallback(async () => {
    const activeAlbum = albumRef.current;
    if (!activeAlbum || isManualRefreshing) return;

    const targetId = activeAlbum.id;
    const requestScope = accountScope;
    const refreshSeq = ++manualRefreshSeqRef.current;
    const hadVisibleTracks = tracksRef.current.length > 0;
    const isRefreshCurrent = () =>
      manualRefreshSeqRef.current === refreshSeq
      && albumIdRef.current === targetId
      && canCommitScopedResult(requestScope);
    setIsManualRefreshing(true);

    try {
      const items = await libraryController.getAlbumTracks(
        activeAlbum,
        undefined,
        {
          forceRefresh: true,
          onFreshness: (info) => {
            if (isRefreshCurrent()) {
              setFreshness(info);
            }
          },
        },
      );
      if (!isRefreshCurrent()) return;
      setTracks(items);
      setError(null);
      setIsLoading(false);
    } catch (refreshError) {
      if (!isRefreshCurrent()) return;
      const message = formatRefreshErrorMessage(refreshError, "Unable to refresh this album.");
      if (hadVisibleTracks) {
        showToast(message);
      } else {
        setError(message);
      }
    } finally {
      if (isRefreshCurrent()) {
        setIsManualRefreshing(false);
      }
    }
  }, [accountScope, isManualRefreshing, libraryController, showToast]);

  useWindowFocusRevalidate({
    category: "album",
    enabled: Boolean(albumId && !isLoading && !error),
    isBusy: isLoading || isManualRefreshing,
    onRevalidate: () => {
      const activeAlbum = albumRef.current;
      if (!activeAlbum) return;
      const targetId = activeAlbum.id;
      const requestScope = accountScope;
      void libraryController.getAlbumTracks(
        activeAlbum,
        (updatedTracks) => {
          if (albumIdRef.current === targetId && canCommitScopedResult(requestScope)) {
            setTracks(updatedTracks);
          }
        },
        {
          onFreshness: (info) => {
            if (albumIdRef.current === targetId && canCommitScopedResult(requestScope)) {
              setFreshness(info);
            }
          },
        },
      ).catch(() => {
        // Best-effort focus revalidation.
      });
    },
  });

  // Every hook runs before the early return: a hook after it changes the hook count between renders.
  const trackIds = useMemo(() => new Set(tracks.map((track) => track.id)), [tracks]);
  const selection = useTrackSelection(visibleTracks);
  if (!album) return null;

  const isCurrentCollection = currentTrackId !== null && trackIds.has(currentTrackId);

  const togglePlayCollection = () => {
    if (isCurrentCollection) {
      playerController.togglePlayPause();
      return;
    }
    playInOrder();
  };

  const playInOrder = () => {
    const firstTrack = tracks[0];
    if (firstTrack) void playerController.playTrackById(firstTrack.id, tracks);
  };

  /*
   * Order is set before playback starts, not after: playTrackById resolves asynchronously,
   * and a mode applied afterwards can lose a race with a track that ends almost immediately.
   */
  const playInLoop = () => {
    const firstTrack = tracks[0];
    if (!firstTrack) return;
    playerController.setPlaybackOrderMode("repeat-all");
    void playerController.playTrackById(firstTrack.id, tracks);
  };

  /*
   * Queued in album order with shuffle switched on afterwards, not pre-shuffled — so the player
   * bar's toggle reflects reality, and turning shuffle off restores the album's real running
   * order rather than treating the shuffle as the original.
   */
  const playShuffled = async () => {
    const firstTrack = shuffleTracks(tracks)[0];
    if (!firstTrack) return;
    const started = await playerController.playTrackById(firstTrack.id, tracks, false, true);
    if (!started) return;
    playerController.setShuffleEnabled(true);
  };

  const handleAlbumSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Backspace" || albumSearchQuery) return;
    event.preventDefault();
    event.currentTarget.blur();
  };

  return (
    <div className="flex flex-col gap-8">
      <MediaHeader
        eyebrow="Album"
        title={album.title}
        subtitle={<ArtistLinks artists={album.artists} fallback={album.artist} />}
        meta={formatCollectionMeta(tracks)}
        artworkUrl={album.artworkUrl}
        artworkVariant="album"
        actionsDisabled={isLoading || Boolean(error) || tracks.length === 0}
        refresh={{
          onRefresh: () => void handleManualRefresh(),
          isRefreshing: isManualRefreshing,
          freshness,
          label: "Refresh album",
          showFreshnessBadge: true,
        }}
        playback={{
          onToggle: togglePlayCollection,
          isPlaying: isCurrentCollection && isPlaying,
          isLoading: isCurrentCollection && isPlayerLoading,
        }}
        onShuffle={() => void playShuffled()}
        loop={{
          onPlay: playInLoop,
          onCycle: () => playerController.setPlaybackOrderMode(
            playbackOrderMode === "repeat-all" ? "repeat-one" : "in-order",
          ),
          mode: isCurrentCollection ? playbackOrderMode : "in-order",
        }}
        onAddToQueue={() => playerController.addTracksToQueue(tracks)}
        onAddToPlaylist={() => openPlaylistPicker(tracks[0], tracks)}
        download={{ onStart: () => queueDownloads(tracks), counts: downloadCounts }}
      />
      {error && <p className="px-2 py-10 text-center text-sm text-muted-foreground">{error}</p>}
      {/*
       * The toolbar stands apart from the loading state below it: it doesn't depend on the
       * tracks being in yet, and hiding it behind the skeleton would make every album page
       * flash the search field in only once songs had already arrived.
       */}
      {!error && (isLoading || tracks.length > 0) && (
        <>
          <div
            className="flex flex-wrap items-center gap-1.5 self-start [&>button]:flex [&>button]:min-h-8 [&>button]:min-w-0 [&>button]:items-center [&>button]:justify-center [&>button]:gap-1.5 [&>button]:rounded-full [&>button]:bg-white/[0.04] [&>button]:px-3 [&>button]:text-sm [&>button]:font-medium [&>button]:text-muted-foreground [&>button]:transition-colors hover:[&>button]:bg-white/[0.08] hover:[&>button]:text-foreground focus-visible:[&>button]:outline-none focus-visible:[&>button]:ring-2 focus-visible:[&>button]:ring-ring"
            role="group"
            aria-label="Album song tools"
          >
            <div
              className={cn(SEARCH_FIELD, albumSearchQuery ? "w-56" : SEARCH_FIELD_COLLAPSED)}
              role="search"
              onClick={() => albumSearchInputRef.current?.focus()}
            >
              <span className="shrink-0">
                <SearchIcon size={16} aria-hidden="true" />
              </span>
              <input
                ref={albumSearchInputRef}
                type="text"
                value={albumSearchQuery}
                aria-label="Search songs in album"
                placeholder="Search album"
                onChange={(event) => setAlbumSearchQuery(event.target.value)}
                onKeyDown={handleAlbumSearchKeyDown}
              />
              {albumSearchQuery && (
                <button
                  className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  type="button"
                  aria-label="Clear album search"
                  onClick={() => setAlbumSearchQuery("")}
                >
                  <CloseIcon size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {isLoading ? (
            <TrackListSkeleton label="Loading songs" />
          ) : visibleTracks.length === 0 && albumSearchQuery.trim() ? (
            <p className="px-2 py-10 text-center text-sm text-muted-foreground">No songs match this search.</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {visibleTracks.map((track, index) => {
                /*
                 * Matched on track identity rather than row position: the queue can be
                 * shuffled or reordered independently of how this album is displayed.
                 */
                const isCurrent = currentTrackId !== null && track.id === currentTrackId;
                return (
                  <TrackRow
                    key={getTrackRenderKey(track, index)}
                    track={track}
                    index={index}
                    isCurrent={isCurrent}
                    isPlaying={isCurrent && isPlaying}
                    isSelected={selection.isSelected(track.id)}
                    isSelectionActive={selection.isActive}
                    onToggleSelected={() => selection.toggle(track.id, index)}
                    onSelect={(event) => {
                      if (selection.handleRowClick(event, index)) return;
                      void playerController.playTrackById(track.id, visibleTracks);
                    }}
                    showDownload

                    showRating
                    onQuickAddToQueue={() => playerController.addToQueue(track)}
                    onQuickAdd={() => openPlaylistPicker(track)}
                    onContextMenu={(event) => openTrackMenu(event, track)}
                  />
                );
              })}
            </div>
          )}
        </>
      )}
      <SelectionBar
        selection={selection}
        onAddToQueue={(selected) => {
          playerController.addTracksToQueue(selected);
          selection.clear();
        }}
        onAddToPlaylist={(selected) => {
          openPlaylistPicker(selected[0], selected);
          selection.clear();
        }}
        onDownload={(selected) => {
          queueDownloads(selected);
          selection.clear();
        }}
      />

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
