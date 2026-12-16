import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { SpinnerSteps } from "@/components/motion/loader";
import { ArrowDownIcon, ArrowUpIcon, CloseIcon, FolderAddIcon, SearchIcon } from "@/ui/icons";
import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import type { Playlist, Track } from "../../datasource/types";
import type { LibraryController } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import { markPlaylistPlayed } from "../../player/recentPlaylists";
import { shuffleTracks } from "../../player/shuffleTracks";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { addLocalPlaylistPath, isLocalPlaylist } from "../../player/localPlaylists";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Tooltip } from "@/components/motion/tooltip";
import { logInternalError } from "../../internal/logging";
import { SelectionBar } from "../components/SelectionBar";
import { useTrackSelection } from "../hooks/useTrackSelection";
import { queueDownloads, useOfflineState } from "../../player/offlineStore";
import { usePlaylistContextMenu } from "../components/PlaylistContextMenu";
import { formatCollectionMeta, MediaHeader } from "../components/MediaHeader";
import { isLikedSongsId, likedSongsCover } from "../likedSongsArtwork";
import { TrackListSkeleton } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { useNowPlaying } from "../hooks/useNowPlaying";
import { useKeyboardShortcuts } from "../settings/keyboardShortcuts";
import { shouldStartPageSearch } from "./pageSearchKeyboard";
import { collectTrackPages } from "./collectTrackPages";
import { isOnline, loadFailedMessage } from "../../internal/connectivity";
import { subscribeCacheInvalidation, useActiveCacheScope } from "../../internal/cache";
import { useWindowFocusRevalidate } from "../components/FreshnessControls";
import { formatRefreshErrorMessage } from "../components/freshnessFormat";
import {
  canCommitScopedResult,
  normalizePlaylistScopeId,
  playlistResumeMemoryStore,
} from "./viewMemoryCache";
import {
  setPlaylistSort,
  setPlaylistSortDirection,
  usePlaylistSort,
  usePlaylistSortDirection,
  type PlaylistSort,
  type SortDirection,
} from "../settings/sortPreferences";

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

/*
 * Ceiling on a whole-playlist sweep. At YouTube page sizes this is far more than any real
 * playlist, and it exists only so a source that keeps reporting "more" cannot loop forever.
 */
const MAX_COLLECT_PAGES = 200;

interface PlaylistViewProps {
  playlist?: Playlist;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
}

const playlistSorts: Array<{ value: PlaylistSort; label: string }> = [
  { value: "name", label: "Name" },
  { value: "album", label: "Album" },
  { value: "dateAdded", label: "Date Added" },
];

function compareText(left: string | undefined, right: string | undefined): number {
  return (left || "\uffff").localeCompare(right || "\uffff", undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function getDirectionLabel(sort: PlaylistSort, direction: SortDirection): string {
  if (sort === "dateAdded") return direction === "desc" ? "Newest" : "Oldest";
  return direction === "asc" ? "Asc" : "Desc";
}

function SortDirectionIcon({ direction }: { direction: SortDirection }) {
  return direction === "asc"
    ? <ArrowUpIcon size={13} strokeWidth={2.2} aria-hidden="true" />
    : <ArrowDownIcon size={13} strokeWidth={2.2} aria-hidden="true" />;
}

function getTrackRenderKey(track: Track, index: number): string {
  return track.playlistItemId ?? `${track.id}:${index}`;
}

function getUniqueNewTracks(current: Track[], next: Track[]): Track[] {
  const existingIds = new Set(current.map((track) => track.id));
  return next.filter((track) => {
    if (existingIds.has(track.id)) return false;
    existingIds.add(track.id);
    return true;
  });
}

function isPlaylistUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /not found|does not exist|unavailable|no longer available|404|deleted/i.test(message);
}

function PlaylistLoadingSpinner({ label }: { label: string }) {
  return (
    <div className="grid place-items-center px-2 py-16 text-muted-foreground" role="status" aria-live="polite" aria-label={label}>
      <SpinnerSteps size={18} color="currentColor" />
    </div>
  );
}

/**
 * A playlist's description, editable in place when the playlist is the user's own.
 *
 * Collapsed to three lines by default. Descriptions are frequently a wall of text pasted from
 * somewhere else, and letting one push the track list off the screen would be a worse default
 * than hiding the tail behind a click.
 */
function PlaylistDescription({
  playlist,
  libraryController,
}: {
  playlist: Playlist;
  libraryController: LibraryController;
}) {
  const canEdit = Boolean(playlist.isEditable) && !isLocalPlaylist(playlist);
  /*
   * Fetched rather than read off the prop. The library shelves that produce Playlist objects
   * carry a title, an owner and a cover but never the description — only the playlist's own
   * page has it, so asking for it is the only way to show one that already exists.
   */
  const [description, setDescription] = useState(playlist.description?.trim() ?? "");
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(description);
  const [isSaving, setIsSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // A different playlist means a different description; keeping the old draft would offer to
  // save one playlist's text onto another.
  useEffect(() => {
    let active = true;
    setIsEditing(false);
    setExpanded(false);
    const initial = playlist.description?.trim() ?? "";
    setDescription(initial);
    setDraft(initial);

    void libraryController.getPlaylistDescription(playlist).then((fetched) => {
      if (!active || fetched === null) return;
      setDescription(fetched);
      setDraft(fetched);
    }).catch(() => {
      // A missing description is indistinguishable from an empty one to the reader.
    });

    return () => {
      active = false;
    };
  }, [libraryController, playlist]);

  if (!description && !canEdit) return null;

  if (isEditing) {
    return (
      <div className="flex flex-col gap-2">
        <textarea
          className="min-h-20 w-full resize-y rounded-xl bg-white/[0.04] px-3 py-2 text-sm text-foreground outline-none ring-1 ring-white/10 placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          value={draft}
          autoFocus
          maxLength={5000}
          placeholder="Describe this playlist"
          onChange={(event) => setDraft(event.target.value)}
          aria-label="Playlist description"
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="rounded-full bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={isSaving}
            onClick={() => {
              setIsSaving(true);
              void libraryController.setPlaylistDescription(playlist, draft)
                .then(() => {
                  setDescription(draft.trim());
                  setIsEditing(false);
                })
                .catch((error: unknown) => {
                  logInternalError("PlaylistView.setPlaylistDescription failed", error);
                })
                .finally(() => setIsSaving(false));
            }}
          >
            {isSaving ? "Saving..." : "Save"}
          </button>
          <button
            type="button"
            className="rounded-full px-4 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={isSaving}
            onClick={() => {
              setDraft(description);
              setIsEditing(false);
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2">
      {description ? (
        <p
          className={cn(
            "min-w-0 flex-1 whitespace-pre-wrap text-sm text-muted-foreground",
            !expanded && "line-clamp-3",
          )}
          onClick={() => setExpanded((previous) => !previous)}
        >
          {description}
        </p>
      ) : (
        <p className="min-w-0 flex-1 text-sm italic text-muted-foreground">No description yet.</p>
      )}
      {canEdit && (
        <button
          type="button"
          className="shrink-0 rounded-full px-3 py-1 text-sm font-medium text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setIsEditing(true)}
        >
          {description ? "Edit" : "Add description"}
        </button>
      )}
    </div>
  );
}

export function PlaylistView({ playlist, playerController, libraryController }: PlaylistViewProps) {
  const { openPlaylistPicker, openTrackMenu } = useTrackContextMenu();
  const { openPlaylistMenu } = usePlaylistContextMenu();
  const keyboardShortcuts = useKeyboardShortcuts();
  /*
   * Only the identity of the current track and the transport status are needed here, and
   * both change at most once per track. Playback *position* deliberately never enters this
   * component — it lives in SeekBar's local state, so a long playlist is not re-rendered on
   * every tick.
   */
  const {
    currentTrackId,
    isPlaying,
    isLoading: isPlayerLoading,
    playbackOrderMode,
  } = useNowPlaying();
  const accountScope = useActiveCacheScope();
  const [tracks, setTracks] = useState<Track[]>([]);
  /** Bumped when a folder is added, so the scan re-runs in place. */
  const [localFolderToken, setLocalFolderToken] = useState(0);
  const [invalidationToken, setInvalidationToken] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasMoreTracks, setHasMoreTracks] = useState(false);
  const [isCollectingAll, setIsCollectingAll] = useState(false);
  const [nextPageKey, setNextPageKey] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<DataSourceFreshnessInfo | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const sort = usePlaylistSort();
  const sortDirection = usePlaylistSortDirection();
  const [playlistSearchQuery, setPlaylistSearchQuery] = useState("");
  const [dropTargetIndex, setDropTargetIndex] = useState<{ localPath: string; insertAfter: boolean } | null>(null);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const playlistSearchInputRef = useRef<HTMLInputElement | null>(null);
  const playlistRef = useRef<Playlist | undefined>(playlist);
  const playlistIdRef = useRef<string | undefined>(undefined);
  const prevLoadTargetRef = useRef<{
    playlistId: string;
    scope: string;
    localFolderToken: number;
  } | null>(null);
  const isLoadingMoreRef = useRef(false);
  const isCollectingAllRef = useRef(false);
  const isPageZeroInFlightRef = useRef(false);
  const manualRefreshSeqRef = useRef(0);
  const tracksRef = useRef<Track[]>([]);
  const pointerDragRef = useRef<{
    pointerId: number;
    localPath: string;
    startY: number;
    isDragging: boolean;
  } | null>(null);
  const dropTargetRef = useRef<{ localPath: string; insertAfter: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  playlistRef.current = playlist;
  playlistIdRef.current = playlist?.id;
  isLoadingMoreRef.current = isLoadingMore;
  tracksRef.current = tracks;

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
      isPartial: hasMoreTracks,
    }),
    [tracks, offlineState.entries, hasMoreTracks],
  );

  const isLocalPlaylistView = playlist ? isLocalPlaylist(playlist) : false;
  /*
   * Reordering now reaches YouTube too, not just local playlists. Liked Songs is excluded
   * because it has no user-defined order to persist.
   */
  // Dragging only makes sense in the playlist's own order; in a sorted view the drop lands elsewhere.
  const canReorderTracks = Boolean(
    playlist
      && sort === "dateAdded"
      && sortDirection === "desc"
      && (isLocalPlaylistView
        || (playlist.isEditable !== false && !isLikedSongsId(playlist.id, playlist.kind))),
  );

  const playlistId = playlist?.id;
  const playlistKind = playlist?.kind;
  const isLikedPlaylist = playlist ? isLikedSongsId(playlist.id, playlist.kind) : false;

  useEffect(() => {
    if (!playlistId || isLocalPlaylistView) return;
    const normalizedId = normalizePlaylistScopeId(playlistId);
    const playlistCategory = isLikedPlaylist ? "liked-songs" : "playlist";

    return subscribeCacheInvalidation((event) => {
      if (
        event.scope.type === "all"
        || event.scope.type === "account"
        || (event.scope.type === "category" && event.scope.category === playlistCategory)
        || (event.scope.type === "liked-songs" && isLikedPlaylist)
        || (event.scope.type === "playlist"
          && normalizePlaylistScopeId(event.scope.playlistId) === normalizedId)
      ) {
        if (event.reason === "refresh" && isPageZeroInFlightRef.current) {
          return;
        }
        setInvalidationToken((token) => token + 1);
      }
    });
  }, [isLikedPlaylist, isLocalPlaylistView, playlistId]);

  useEffect(() => {
    const activePlaylist = playlistRef.current;
    if (!activePlaylist || !playlistId) return;

    const prevTarget = prevLoadTargetRef.current;
    const isContextChange = !prevTarget
      || prevTarget.playlistId !== playlistId
      || prevTarget.scope !== accountScope
      || prevTarget.localFolderToken !== localFolderToken;
    prevLoadTargetRef.current = { playlistId, scope: accountScope, localFolderToken };

    const requestScope = accountScope;
    const isLocal = isLocalPlaylist(activePlaylist);

    if (isContextChange) {
      manualRefreshSeqRef.current += 1;
      setPlaylistSearchQuery("");
      setIsLoadingMore(false);
      setLoadMoreError(null);
      setError(null);
      setFreshness(null);
      setIsManualRefreshing(false);

      if (!isLocal) {
        const resumed = playlistResumeMemoryStore.get(activePlaylist.id, requestScope);
        if (resumed && resumed.hasMore && resumed.tracks.length > 0) {
          setTracks(resumed.tracks);
          setHasMoreTracks(resumed.hasMore);
          setNextPageKey(resumed.nextPageKey);
          setFreshness({ state: "fresh", updatedAtMs: null, fromCache: true });
          setIsLoading(false);
          return;
        }
      }

      setTracks([]);
      setIsLoading(true);
      setHasMoreTracks(false);
      setNextPageKey(undefined);
    }

    let active = true;
    const hadVisibleTracks = !isContextChange && tracksRef.current.length > 0;
    let showedPage = false;
    let appliedBackgroundUpdate = false;
    isPageZeroInFlightRef.current = true;
    const showPage = (page: { tracks: Track[]; hasMore: boolean; nextPageKey?: string }) => {
      if (!active || !canCommitScopedResult(requestScope)) return;
      showedPage = true;
      setTracks(page.tracks);
      setHasMoreTracks(page.hasMore);
      setNextPageKey(page.nextPageKey);
      setError(null);
      setLoadMoreError(null);
      setIsLoading(false);
      if (!isLocal) {
        if (page.hasMore && page.nextPageKey && page.tracks.length > 0) {
          playlistResumeMemoryStore.setIfScopeCurrent(activePlaylist.id, requestScope, page);
        } else {
          playlistResumeMemoryStore.delete(activePlaylist.id, requestScope);
        }
      }
    };
    void libraryController.getPlaylistTrackPage(
      activePlaylist,
      undefined,
      (page) => {
        appliedBackgroundUpdate = true;
        showPage(page);
      },
      {
        onFreshness: (info) => {
          if (active && canCommitScopedResult(requestScope)) {
            setFreshness(info);
          }
        },
      },
    )
      .then((page) => {
        if (!appliedBackgroundUpdate) showPage(page);
      })
      .catch((loadError: unknown) => {
        if (!active || !canCommitScopedResult(requestScope)) return;
        const removedFromLibrary = Boolean(
          activePlaylist.isSaved
          && !isLikedSongsId(activePlaylist.id, activePlaylist.kind)
          && libraryController.getState().library
          && !libraryController.isPlaylistSaved(activePlaylist.id),
        );
        if (isOnline() && (isPlaylistUnavailableError(loadError) || removedFromLibrary)) {
          setTracks([]);
          setHasMoreTracks(false);
          setNextPageKey(undefined);
          setError("Playlist no longer available");
          return;
        }
        if (!showedPage && !hadVisibleTracks) {
          setError(loadFailedMessage("Unable to load this playlist."));
        }
      })
      .finally(() => {
        isPageZeroInFlightRef.current = false;
        if (active && canCommitScopedResult(requestScope)) setIsLoading(false);
      });
    return () => {
      active = false;
      isPageZeroInFlightRef.current = false;
    };
  }, [accountScope, invalidationToken, libraryController, localFolderToken, playlistId, playlistKind]);

  /*
   * Assigning folders lives on the page as well as in Settings.
   *
   * A local playlist *is* its list of folders, so an empty one has nothing to offer but a
   * message — and the only way to fix it was a settings screen two levels away with no hint
   * that it was where to go.
   */
  const [isChoosingFolder, setIsChoosingFolder] = useState(false);
  const handleAddLocalFolder = useCallback(async () => {
    if (!playlist) return;
    setIsChoosingFolder(true);
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Choose music folder",
      });
      if (typeof selected !== "string") return;
      addLocalPlaylistPath(playlist.id, selected);
      // The load effect keys off this, so the new folder is scanned without a navigation.
      setLocalFolderToken((token) => token + 1);
    } catch (error) {
      logInternalError("PlaylistView local folder pick failed", error);
    } finally {
      setIsChoosingFolder(false);
    }
  }, [playlist]);

  const loadMoreTracks = useCallback(async () => {
    if (!playlist || !hasMoreTracks || !nextPageKey || isLoading) return;
    if (isLoadingMoreRef.current || isCollectingAllRef.current) return;
    const loadingPlaylistId = playlist.id;
    const requestScope = accountScope;
    const isLocal = isLocalPlaylist(playlist);
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);
    setLoadMoreError(null);

    try {
      const page = await libraryController.getPlaylistTrackPage(
        playlist,
        nextPageKey,
        undefined,
        {
          onFreshness: (info) => {
            if (playlistIdRef.current === loadingPlaylistId && canCommitScopedResult(requestScope)) {
              setFreshness(info);
            }
          },
        },
      );
      if (playlistIdRef.current !== loadingPlaylistId || !canCommitScopedResult(requestScope)) {
        return;
      }
      const uniqueNewTracks = getUniqueNewTracks(tracksRef.current, page.tracks);
      const nextTracks = uniqueNewTracks.length > 0
        ? [...tracksRef.current, ...uniqueNewTracks]
        : tracksRef.current;
      if (uniqueNewTracks.length > 0) {
        setTracks(nextTracks);
      }
      setHasMoreTracks(page.hasMore);
      setNextPageKey(page.nextPageKey);
      if (!isLocal) {
        if (page.hasMore && page.nextPageKey && nextTracks.length > 0) {
          playlistResumeMemoryStore.setIfScopeCurrent(loadingPlaylistId, requestScope, {
            tracks: nextTracks,
            hasMore: true,
            nextPageKey: page.nextPageKey,
          });
        } else if (!page.hasMore) {
          playlistResumeMemoryStore.delete(loadingPlaylistId, requestScope);
          if (isLikedSongsId(loadingPlaylistId, playlist.kind)) {
            libraryController.syncLikedSongsSnapshot(nextTracks, { replace: true });
          }
        }
      }
    } catch {
      if (playlistIdRef.current === loadingPlaylistId && canCommitScopedResult(requestScope)) {
        setLoadMoreError(loadFailedMessage("Could not load more songs."));
      }
    } finally {
      if (playlistIdRef.current === loadingPlaylistId) {
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);
      }
    }
  }, [accountScope, hasMoreTracks, isLoading, libraryController, nextPageKey, playlist]);

  /**
   * Pulls every remaining page, and returns the complete list.
   *
   * Whole-collection actions — download all, queue all, add all to a playlist — are the only
   * things that need more than what is on screen, so the rest is fetched when one is invoked
   * rather than on mount. Eagerly paging a 5,000-track playlist would spend dozens of round
   * trips before the first row appeared, to serve a button most visits never press.
   *
   * Returns the tracks rather than relying on the state it also sets, because callers act on
   * the result immediately and a `setTracks` in the same tick is not visible to them yet.
   */
  const collectAllTracks = useCallback(async (): Promise<Track[]> => {
    if (!playlist || !hasMoreTracks || !nextPageKey) return tracksRef.current;

    const loadingPlaylistId = playlist.id;
    const requestScope = accountScope;
    const isLocal = isLocalPlaylist(playlist);
    // Held for the whole sweep so the scroll sentinel does not fetch the same pages alongside it.
    isCollectingAllRef.current = true;
    setIsCollectingAll(true);
    setLoadMoreError(null);

    try {
      return await collectTrackPages({
        initial: tracksRef.current,
        hasMore: hasMoreTracks,
        nextPageKey,
        maxPages: MAX_COLLECT_PAGES,
        fetchPage: (pageKey) =>
          libraryController.getPlaylistTrackPage(playlist, pageKey, undefined, {
            onFreshness: (info) => {
              if (
                playlistIdRef.current === loadingPlaylistId
                && canCommitScopedResult(requestScope)
              ) {
                setFreshness(info);
              }
            },
          }),
        isStale: () =>
          playlistIdRef.current !== loadingPlaylistId || !canCommitScopedResult(requestScope),
        // Written through on every page so the list fills in as it loads, and the work already
        // done survives if the sweep is abandoned partway.
        onPage: (collected, more, pageKey) => {
          tracksRef.current = collected;
          setTracks(collected);
          setHasMoreTracks(more);
          setNextPageKey(pageKey);
          if (!isLocal) {
            if (more && pageKey && collected.length > 0) {
              playlistResumeMemoryStore.setIfScopeCurrent(loadingPlaylistId, requestScope, {
                tracks: collected,
                hasMore: true,
                nextPageKey: pageKey,
              });
            } else if (!more) {
              playlistResumeMemoryStore.delete(loadingPlaylistId, requestScope);
              if (isLikedSongsId(loadingPlaylistId, playlist.kind)) {
                libraryController.syncLikedSongsSnapshot(collected, { replace: true });
              }
            }
          }
        },
      });
    } catch {
      if (playlistIdRef.current === loadingPlaylistId && canCommitScopedResult(requestScope)) {
        setLoadMoreError(loadFailedMessage("Could not load the rest of this playlist."));
      }
      return tracksRef.current;
    } finally {
      if (playlistIdRef.current === loadingPlaylistId) {
        isCollectingAllRef.current = false;
        setIsCollectingAll(false);
      }
    }
  }, [accountScope, hasMoreTracks, libraryController, nextPageKey, playlist]);

  useEffect(() => {
    if (!hasMoreTracks) return;
    const sentinel = loadMoreRef.current;
    if (!sentinel) return;
    const scrollRoot = sentinel.closest("[data-page-scroll-root]");

    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void loadMoreTracks();
      }
    }, {
      root: scrollRoot instanceof Element ? scrollRoot : null,
      rootMargin: "700px 0px",
    });

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreTracks, loadMoreTracks, tracks.length]);

  useEffect(() => {
    if (!playlist || isLoading || error || tracks.length === 0) return;

    const handlePageSearchKeyDown = (event: KeyboardEvent) => {
      if (!shouldStartPageSearch(event, keyboardShortcuts)) return;
      event.preventDefault();
      setPlaylistSearchQuery((current) => `${current}${event.key}`);
      window.requestAnimationFrame(() => playlistSearchInputRef.current?.focus());
    };

    window.addEventListener("keydown", handlePageSearchKeyDown);
    return () => window.removeEventListener("keydown", handlePageSearchKeyDown);
  }, [error, isLoading, keyboardShortcuts, playlist, tracks.length]);

  const sortedTracks = useMemo(() => {
    if (sort === "dateAdded") {
      return sortDirection === "desc" ? tracks : [...tracks].reverse();
    }
    const sorted = [...tracks].sort((left, right) => {
      if (sort === "name") {
        return compareText(left.title, right.title)
          || compareText(left.artist, right.artist)
          || compareText(left.album, right.album);
      }
      return compareText(left.album, right.album)
        || compareText(left.title, right.title)
        || compareText(left.artist, right.artist);
    });
    return sortDirection === "asc" ? sorted : sorted.reverse();
  }, [sort, sortDirection, tracks]);

  const sortedTracksRef = useRef(sortedTracks);
  sortedTracksRef.current = sortedTracks;

  const visibleTracks = useMemo(() => {
    const query = playlistSearchQuery.trim().toLocaleLowerCase();
    if (!query) return sortedTracks;
    return sortedTracks.filter((track) => [
      track.title,
      track.artist,
      track.album,
      ...(track.artists?.map((artist) => artist.name) ?? []),
    ].some((value) => value?.toLocaleLowerCase().includes(query)));
  }, [playlistSearchQuery, sortedTracks]);

  /*
   * Drag to reorder.
   *
   * Rows are keyed by playlistItemId where there is one, because YouTube addresses a playlist
   * entry by the row it sits in — the same song can appear twice, and keying on the video id
   * would move whichever copy came first.
   */
  useEffect(() => {
    if (!canReorderTracks) return;

    const handlePointerMove = (event: PointerEvent) => {
      const drag = pointerDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;

      if (!drag.isDragging) {
        const distance = Math.abs(event.clientY - drag.startY);
        if (distance < 6) return;
        drag.isDragging = true;
      }

      event.preventDefault();
      const target = document
        .elementFromPoint(event.clientX, event.clientY)
        ?.closest<HTMLElement>("[data-playlist-track-path]");
      if (!target) {
        setDropTargetIndex(null);
        dropTargetRef.current = null;
        return;
      }

      const bounds = target.getBoundingClientRect();
      const nextTarget = {
        localPath: target.dataset.playlistTrackPath ?? "",
        insertAfter: event.clientY >= bounds.top + bounds.height / 2,
      };
      dropTargetRef.current = nextTarget;
      setDropTargetIndex(nextTarget);
    };

    const handlePointerUp = (event: PointerEvent) => {
      const drag = pointerDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;

      if (drag.isDragging && dropTargetRef.current && playlist) {
        const fromPath = drag.localPath;
        const toPath = dropTargetRef.current.localPath;
        if (!fromPath || !toPath) {
          pointerDragRef.current = null;
          setDropTargetIndex(null);
          return;
        }

        const sorted = sortedTracksRef.current;
        const rowKey = (t: Track) => t.localPath ?? t.playlistItemId ?? t.id;
        const fromIndex = sorted.findIndex((item) => rowKey(item) === fromPath);
        const toIndex = sorted.findIndex((item) => rowKey(item) === toPath);
        if (fromIndex < 0 || toIndex < 0) return;

        const clampedToIndex = dropTargetRef.current.insertAfter
          ? Math.min(toIndex + 1, sorted.length)
          : toIndex;
        const insertIndex = fromIndex < clampedToIndex
          ? clampedToIndex - 1
          : clampedToIndex;

        if (fromIndex !== insertIndex) {
          const movedTrack = sorted[fromIndex];
          const reordered = [...sorted];
          reordered.splice(fromIndex, 1);
          reordered.splice(insertIndex, 0, movedTrack);
          // YouTube positions a row *after* another one, so it needs the new neighbour above.
          const predecessorTrack = insertIndex > 0 ? reordered[insertIndex - 1] : null;
          const previousTracks = sorted;

          setTracks(reordered);
          void libraryController
            .reorderPlaylistTracks(playlist, movedTrack, predecessorTrack, {
              from: fromIndex,
              to: clampedToIndex,
            })
            .catch((error: unknown) => {
              // Snapping back is the honest outcome: the row is not where it looks.
              logInternalError("PlaylistView.reorder failed", error, {
                playlistId: playlist.id,
                trackId: movedTrack.id,
              });
              setTracks(previousTracks);
            });
        }
      }

      if (drag.isDragging) {
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
      dropTargetRef.current = null;
      pointerDragRef.current = null;
      setDropTargetIndex(null);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [canReorderTracks, libraryController, playlist]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const handleManualRefresh = useCallback(async () => {
    const activePlaylist = playlistRef.current;
    if (!activePlaylist || isLocalPlaylist(activePlaylist) || isManualRefreshing) return;

    const targetId = activePlaylist.id;
    const requestScope = accountScope;
    const refreshSeq = ++manualRefreshSeqRef.current;
    const hadVisibleTracks = tracksRef.current.length > 0;
    const isRefreshCurrent = () =>
      manualRefreshSeqRef.current === refreshSeq
      && playlistIdRef.current === targetId
      && canCommitScopedResult(requestScope);
    isPageZeroInFlightRef.current = true;
    setIsManualRefreshing(true);

    try {
      if (hadVisibleTracks) {
        // Keep the existing playlist visible while paging all continuations, then swap atomically.
        const allTracks = await libraryController.getPlaylistTracks(
          activePlaylist,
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
        setTracks(allTracks);
        setHasMoreTracks(false);
        setNextPageKey(undefined);
        setError(null);
        setLoadMoreError(null);
        setIsLoading(false);
        playlistResumeMemoryStore.delete(targetId, requestScope);
      } else {
        const page = await libraryController.getPlaylistTrackPage(
          activePlaylist,
          undefined,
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
        setTracks(page.tracks);
        setHasMoreTracks(page.hasMore);
        setNextPageKey(page.nextPageKey);
        setError(null);
        setLoadMoreError(null);
        setIsLoading(false);
        if (page.hasMore && page.nextPageKey && page.tracks.length > 0) {
          playlistResumeMemoryStore.setIfScopeCurrent(targetId, requestScope, page);
        } else {
          playlistResumeMemoryStore.delete(targetId, requestScope);
        }
      }
    } catch (refreshError) {
      if (!isRefreshCurrent()) return;
      if (isOnline() && isPlaylistUnavailableError(refreshError)) {
        setTracks([]);
        setHasMoreTracks(false);
        setNextPageKey(undefined);
        setError("Playlist no longer available");
        return;
      }
      const message = formatRefreshErrorMessage(refreshError, "Unable to refresh this playlist.");
      if (hadVisibleTracks) {
        showToast(message);
      } else {
        setError(message);
      }
    } finally {
      isPageZeroInFlightRef.current = false;
      if (isRefreshCurrent()) {
        setIsManualRefreshing(false);
      }
    }
  }, [accountScope, isManualRefreshing, libraryController, showToast]);

  useWindowFocusRevalidate({
    category: isLikedPlaylist ? "liked-songs" : "playlist",
    enabled: Boolean(playlistId && !isLocalPlaylistView && !isLoading && !error && !hasMoreTracks),
    isBusy: isLoading || isManualRefreshing || isLoadingMore || isCollectingAll,
    onRevalidate: () => {
      const activePlaylist = playlistRef.current;
      if (!activePlaylist) return;
      const targetId = activePlaylist.id;
      const requestScope = accountScope;
      void libraryController.getPlaylistTrackPage(
        activePlaylist,
        undefined,
        (updated) => {
          if (playlistIdRef.current !== targetId || !canCommitScopedResult(requestScope)) return;
          setTracks(updated.tracks);
          setHasMoreTracks(updated.hasMore);
          setNextPageKey(updated.nextPageKey);
        },
        {
          onFreshness: (info) => {
            if (playlistIdRef.current === targetId && canCommitScopedResult(requestScope)) {
              setFreshness(info);
            }
          },
        },
      ).catch(() => {
        // Focus revalidation is best-effort and never replaces visible cached tracks.
      });
    },
  });

  // Every hook runs before the early return: a hook after it changes the hook count between renders.
  const trackIds = useMemo(() => new Set(tracks.map((track) => track.id)), [tracks]);
  const selection = useTrackSelection(visibleTracks);
  if (!playlist) return null;

  const playPlaylistTrack = async (track: Track) => {
    const started = await playerController.playTrackById(track.id, visibleTracks);
    if (started) markPlaylistPlayed(playlist.id);
  };

  const isLikedSongs = isLikedSongsId(playlist.id, playlist.kind);

  const isCurrentCollection = currentTrackId !== null && trackIds.has(currentTrackId);

  /*
   * Resumes rather than restarts when this collection is already loaded: pressing Play on
   * the playlist you just paused should pick up where it left off, not jump to track one.
   */
  const togglePlayCollection = async () => {
    if (isCurrentCollection) {
      playerController.togglePlayPause();
      return;
    }
    await playInOrder();
  };

  const playInOrder = async () => {
    const firstTrack = tracks[0];
    if (!firstTrack) return;

    const started = await playerController.playTrackById(firstTrack.id, tracks);
    if (started) markPlaylistPlayed(playlist.id);
  };

  const playInLoop = async () => {
    const firstTrack = tracks[0];
    if (!firstTrack) return;

    // Set before starting, so a very short first track cannot end before the mode applies.
    playerController.setPlaybackOrderMode("repeat-all");
    const started = await playerController.playTrackById(firstTrack.id, tracks);
    if (started) markPlaylistPlayed(playlist.id);
  };

  /*
   * The queue is handed the playlist in its real order and shuffle is switched on afterwards,
   * rather than being given a pre-shuffled array. Two reasons: the player bar's shuffle toggle
   * then reflects reality instead of reading "off" over a shuffled queue, and turning shuffle
   * back off restores the playlist's actual order — with a pre-shuffled array the queue's
   * "original" order *is* the shuffle, so there is nothing to restore.
   */
  const playShuffled = async () => {
    const firstTrack = shuffleTracks(tracks)[0];
    if (!firstTrack) return;

    const started = await playerController.playTrackById(firstTrack.id, tracks, false, true);
    if (!started) return;
    playerController.setShuffleEnabled(true);
    markPlaylistPlayed(playlist.id);
  };

  const removeTrackFromList = (removedTrack: Track) => {
    setTracks((current) => current.filter((item) =>
      playlist.kind === "liked-songs" || playlist.id === "LM"
        ? item.id !== removedTrack.id
        : removedTrack.localPath
          ? item.localPath !== removedTrack.localPath
          : item.playlistItemId !== removedTrack.playlistItemId
    ));
  };

  const selectSort = (nextSort: PlaylistSort) => {
    if (nextSort === sort) {
      setPlaylistSortDirection(sortDirection === "asc" ? "desc" : "asc");
      return;
    }
    setPlaylistSort(nextSort);
    setPlaylistSortDirection(nextSort === "dateAdded" ? "desc" : "asc");
  };

  const handlePlaylistSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Backspace" || playlistSearchQuery) return;
    event.preventDefault();
    event.currentTarget.blur();
  };

  const handlePointerDown = (event: React.PointerEvent, track: Track) => {
    if (!canReorderTracks || event.button !== 0) return;
    pointerDragRef.current = {
      pointerId: event.pointerId,
      localPath: track.localPath ?? track.playlistItemId ?? track.id,
      startY: event.clientY,
      isDragging: false,
    };
  };

  return (
    <div className="flex flex-col gap-8">
      <div onContextMenu={(event) => openPlaylistMenu(event, playlist)}>
        <MediaHeader
          eyebrow="Playlist"
          title={playlist.title}
          subtitle={playlist.owner}
          meta={formatCollectionMeta(tracks, hasMoreTracks)}
          artworkUrl={playlist.artworkUrl}
          artworkVariant="playlist"
          artworkSlot={isLikedSongs ? (
            <img
              className="size-44 shrink-0 rounded-2xl object-cover shadow-2xl ring-1 ring-white/10"
              src={likedSongsCover}
              alt=""
            />
          ) : undefined}
          {...(isLocalPlaylistView
            ? {
              actions: (
                <Tooltip content="Add a folder of music to this playlist">
                  <button
                    type="button"
                    onClick={() => void handleAddLocalFolder()}
                    disabled={isChoosingFolder}
                    aria-label="Add a music folder"
                    className="flex size-11 items-center justify-center rounded-full bg-card text-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {isChoosingFolder ? (
                      <SpinnerSteps size={18} color="currentColor" />
                    ) : (
                      <FolderAddIcon size={18} aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>
              ),
            }
            : {})}
          actionsDisabled={isLoading || Boolean(error) || tracks.length === 0}
          refresh={!isLocalPlaylistView
            ? {
                onRefresh: () => void handleManualRefresh(),
                isRefreshing: isManualRefreshing,
                freshness,
                label: "Refresh playlist",
                showFreshnessBadge: true,
              }
            : undefined}
          playback={{
            onToggle: () => void togglePlayCollection(),
            isPlaying: isCurrentCollection && isPlaying,
            isLoading: isCurrentCollection && isPlayerLoading,
          }}
          onShuffle={() => void playShuffled()}
          loop={{
            onPlay: () => void playInLoop(),
            onCycle: () => playerController.setPlaybackOrderMode(
              playbackOrderMode === "repeat-all" ? "repeat-one" : "in-order",
            ),
            mode: isCurrentCollection ? playbackOrderMode : "in-order",
          }}
          /*
           * Whole-collection actions page in the rest of the playlist first. Acting on the
           * loaded `tracks` alone would quietly cover only what had scrolled into view —
           * "download this playlist" on a 500-song list would fetch the visible 100 and look
           * finished.
           */
          onAddToQueue={() => {
            void collectAllTracks().then((all) => playerController.addTracksToQueue(all));
          }}
          onAddToPlaylist={() => {
            void collectAllTracks().then((all) => openPlaylistPicker(all[0], all));
          }}
          download={{
            onStart: () => {
              void collectAllTracks().then(queueDownloads);
            },
            counts: downloadCounts,
            isBusy: isCollectingAll,
          }}
        />
        <PlaylistDescription playlist={playlist} libraryController={libraryController} />
      </div>
      {error && <p className="px-2 py-10 text-center text-sm text-muted-foreground">{error}</p>}
      {!isLoading && !error && !hasMoreTracks && tracks.length === 0 && (
        <p className="px-2 py-10 text-center text-sm text-muted-foreground">
          {/* The empty state is exactly when the folder button needs pointing at. */}
          {isLocalPlaylistView
            ? "No music yet — use the folder button above to add one."
            : "This playlist is empty."}
        </p>
      )}
      {/*
       * Sort and search stand apart from the loading state below them: they don't depend on
       * the tracks being in yet, and hiding them behind the skeleton would make every playlist
       * flash them in only once songs had already arrived.
       */}
      {!error && (isLoading || tracks.length > 0 || hasMoreTracks) && (
        <>
          <div
            className="flex flex-wrap items-center gap-1.5 self-start [&>button]:flex [&>button]:min-h-8 [&>button]:min-w-0 [&>button]:items-center [&>button]:justify-center [&>button]:gap-1.5 [&>button]:rounded-full [&>button]:bg-white/[0.04] [&>button]:px-3 [&>button]:text-sm [&>button]:font-medium [&>button]:text-muted-foreground [&>button]:transition-colors hover:[&>button]:bg-white/[0.08] hover:[&>button]:text-foreground focus-visible:[&>button]:outline-none focus-visible:[&>button]:ring-2 focus-visible:[&>button]:ring-ring"
            role="group"
            aria-label="Playlist song tools"
          >
            {playlistSorts.map((item) => (
              <button
                key={item.value}
                type="button"
                className={sort === item.value ? "bg-primary/15 text-foreground" : ""}
                aria-pressed={sort === item.value}
                aria-label={`Sort by ${item.label} ${
                  sort === item.value ? getDirectionLabel(item.value, sortDirection) : ""
                }`.trim()}
                onClick={() => selectSort(item.value)}
              >
                <span>{item.label}</span>
                {sort === item.value && (
                  <span
                    className={`${"flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"} ${
                      item.value === "dateAdded" ? "flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" : ""
                    }`}
                    aria-hidden="true"
                  >
                    <span className="shrink-0">
                      <SortDirectionIcon direction={sortDirection} />
                    </span>
                    {item.value === "dateAdded" && (
                      <span className="sr-only">
                        {getDirectionLabel(item.value, sortDirection)}
                      </span>
                    )}
                  </span>
                )}
              </button>
            ))}
            <div
              className={cn(SEARCH_FIELD, playlistSearchQuery ? "w-56" : SEARCH_FIELD_COLLAPSED)}
              role="search"
              onClick={() => playlistSearchInputRef.current?.focus()}
            >
              <span className="shrink-0">
                <SearchIcon size={16} aria-hidden="true" />
              </span>
              <input
                ref={playlistSearchInputRef}
                type="text"
                value={playlistSearchQuery}
                aria-label="Search songs in playlist"
                placeholder="Search playlist"
                onChange={(event) => setPlaylistSearchQuery(event.target.value)}
                onKeyDown={handlePlaylistSearchKeyDown}
              />
              {playlistSearchQuery && (
                <button
                  className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  type="button"
                  aria-label="Clear playlist search"
                  onClick={() => setPlaylistSearchQuery("")}
                >
                  <CloseIcon size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {isLoading ? (
            <TrackListSkeleton label="Loading songs" />
          ) : visibleTracks.length === 0 && playlistSearchQuery.trim() ? (
            <p className="px-2 py-10 text-center text-sm text-muted-foreground">No songs match this search.</p>
          ) : (
          <div className="flex flex-col gap-0.5">
            {visibleTracks.map((track, index) => {
              const trackPath = track.localPath ?? track.playlistItemId ?? track.id;
              /*
               * Match on the *player's* current track rather than a row index: the same
               * track can appear more than once, and the queue can be reordered or shuffled
               * out from under this list.
               */
              const isCurrent = currentTrackId !== null && track.id === currentTrackId;
              const isCurrentPlaying = isCurrent && isPlaying;
              const isDragged = pointerDragRef.current?.localPath === trackPath && pointerDragRef.current.isDragging;
              const isDropBefore = dropTargetIndex
                && dropTargetIndex.localPath === trackPath
                && !dropTargetIndex.insertAfter;
              const isDropAfter = dropTargetIndex
                && dropTargetIndex.localPath === trackPath
                && dropTargetIndex.insertAfter;
              return (
                <TrackRow
                  key={getTrackRenderKey(track, index)}
                  track={track}
                  index={index}
                  showAlbum
                  isCurrent={isCurrent}
                  isPlaying={isCurrentPlaying}
                  data-playlist-track-path={trackPath}
                  className={cn(isDragged && "opacity-40")}
                  isSelected={selection.isSelected(track.id)}
                  isSelectionActive={selection.isActive}
                  onToggleSelected={() => selection.toggle(track.id, index)}
                  onSelect={(event) => {
                    // A drag that ended on this row must not also count as a click.
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    if (selection.handleRowClick(event, index)) return;
                    void playPlaylistTrack(track);
                  }}
                  showDownload

                  showRating
                  onQuickAddToQueue={() => playerController.addToQueue(track)}
                  onQuickAdd={() => openPlaylistPicker(track)}
                  onContextMenu={(event) => openTrackMenu(event, track, {
                    playlist,
                    onRemove: removeTrackFromList,
                  })}
                  onPointerDown={(event) => handlePointerDown(event, track)}
                >
                  {/* Reorder drop indicators, drawn inside the row so they track it. */}
                  {isDropBefore && (
                    <span className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-primary" />
                  )}
                  {isDropAfter && (
                    <span className="pointer-events-none absolute inset-x-0 -bottom-px h-0.5 bg-primary" />
                  )}
                </TrackRow>
              );
            })}
          </div>
          )}
          {!isLoading && (
            <div ref={loadMoreRef} className="px-2 py-4 text-center text-sm text-muted-foreground" aria-live="polite">
              {isLoadingMore ? (
                <PlaylistLoadingSpinner label="Loading more songs" />
              ) : loadMoreError ? (
                <div className="flex flex-col items-center gap-3">
                  <span>{loadMoreError}</span>
                  {hasMoreTracks && (
                    <button
                      type="button"
                      className="rounded-full bg-card px-4 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => void loadMoreTracks()}
                    >
                      Try again
                    </button>
                  )}
                </div>
              ) : hasMoreTracks ? (
                ""
              ) : (
                ""
              )}
            </div>
          )}
        </>
      )}
      <SelectionBar
        selection={selection}
        removeLabel="Remove"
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
        onRemove={async (selected) => {
          // Sequential for the same reason batch-add is: YouTube rejects rapid bursts of
          // playlist edits, and a half-applied removal is worse than a slow one.
          for (const item of selected) {
            try {
              await libraryController.removeTrackFromPlaylist(item, playlist);
              removeTrackFromList(item);
            } catch (error) {
              logInternalError("PlaylistView.batchRemove failed", error, {
                trackId: item.id,
                playlistId: playlist.id,
              });
            }
          }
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
