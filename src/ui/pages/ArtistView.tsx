import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SpinnerSteps } from "@/components/motion/loader";
import { CheckIcon, CopyIcon, UserPlusIcon } from "@/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/motion/select";
import type { DataSourceFreshnessInfo } from "../../datasource/DataSource";
import type {
  Album,
  Artist,
  ArtistNotificationLevel,
  ArtistPage,
  Playlist,
  Track,
} from "../../datasource/types";
import type { LibraryController } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import { shuffleTracks } from "../../player/shuffleTracks";
import { AlbumCard } from "../components/AlbumCard";
import { ArtistLinks } from "../components/ArtistLinks";
import { MediaHeader } from "../components/MediaHeader";
import { AlbumGridSkeleton, TrackListSkeleton } from "../components/Skeleton";
import { TrackArtwork } from "../components/TrackArtwork";
import { TrackRow } from "../components/TrackRow";
import { useNowPlaying } from "../hooks/useNowPlaying";
import { usePlaylistContextMenu } from "../components/PlaylistContextMenu";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { loadFailedMessage } from "../../internal/connectivity";
import { subscribeCacheInvalidation, useActiveCacheScope } from "../../internal/cache";
import { useWindowFocusRevalidate } from "../components/FreshnessControls";
import { formatRefreshErrorMessage } from "../components/freshnessFormat";
import { artistPageMemoryStore, canCommitScopedResult } from "./viewMemoryCache";

type ReleaseFilter = "all" | "album" | "single" | "ep";

function compactViews(track: Track): string {
  if (track.viewCount) {
    return new Intl.NumberFormat("en", {
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(track.viewCount);
  }
  return track.viewCountText
    ? track.viewCountText.replace(/\s*\b(?:views?|plays?)\b\.?/i, "").trim()
    : "";
}

function getArtistUrl(artist: Artist): string {
  if (artist.id.startsWith("UC")) {
    return `https://music.youtube.com/channel/${encodeURIComponent(artist.id)}`;
  }
  if (artist.id) {
    return `https://music.youtube.com/browse/${encodeURIComponent(artist.id)}`;
  }
  return `https://music.youtube.com/search?q=${encodeURIComponent(artist.name)}`;
}

/** How many of the artist's songs the Popular shelf shows before it is expanded. */
const POPULAR_PREVIEW_COUNT = 6;

/*
 * Last-resolved page per artist, for this session only.
 *
 * Only the active tab's view is mounted (see App.tsx), so switching tabs away from an artist and
 * back is a full unmount/remount — and `getArtist` is async even on a cache hit. Without this,
 * every remount reset `page` to null and repainted the header from the nav-prop `artist` alone,
 * which for the common case — arriving via ArtistLinks on a track/album row — is an
 * `{id, name}` stub with no artworkUrl at all: the avatar dropped to its placeholder every time
 * you came back, however briefly. Seeding from here instead means a remounted of an artist you've
 * already viewed repaints instantly while the background refresh below catches it up.
 *
 * Backed by `artistPageMemoryStore` (`20` entries default / `5` in Paper-PC mode), account-scoped
 * and cleared on `clearCache()`, account switches, or artist invalidations.
 */

export function ArtistView({
  artist,
  playerController,
  libraryController,
  onOpenAlbum,
  onOpenPlaylist,
}: {
  artist?: Artist;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
  onOpenAlbum: (album: Album) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
}) {
  const { openPlaylistPicker, openTrackMenu } = useTrackContextMenu();
  const { openPlaylistMenu, openAlbumMenu } = usePlaylistContextMenu();
  const { currentTrackId, isPlaying, isLoading: isPlayerLoading } = useNowPlaying();
  const accountScope = useActiveCacheScope();
  /*
   * Seeded from the remembered page, not always null.
   *
   * `useEffect` runs after the first paint, so setting this from inside the effect (as the
   * artist-change branch below still needs to, for switching artists without unmounting) left a
   * remount's very first frame — the one right after switching tabs back — rendering with
   * nothing, before the effect caught it up a moment later. Whether that flash was visible
   * depended on timing against the browser's paint, which is exactly an intermittent "sometimes
   * shows, sometimes doesn't". Seeding here means a remounted, already-viewed artist has the
   * right data on the very first render, flash or race no longer possible.
   */
  const [page, setPage] = useState<ArtistPage | null>(
    () => (artist ? artistPageMemoryStore.get(artist.id, accountScope) : null),
  );
  const [showAllSongs, setShowAllSongs] = useState(false);
  const [isLoading, setIsLoading] = useState(
    () => !(artist && artistPageMemoryStore.has(artist.id, accountScope)),
  );
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ReleaseFilter>("all");
  const [isSubscribing, setIsSubscribing] = useState(false);
  const [isSubscribed, setIsSubscribed] = useState(false);
  /*
   * "personalized" is YouTube's default for a new subscription, and the artist page does not
   * report the stored level — so this starts at the default and tracks whatever the user
   * chooses here rather than claiming to know what the account already holds.
   */
  const [notificationLevel, setNotificationLevel] =
    useState<ArtistNotificationLevel>("personalized");
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [freshness, setFreshness] = useState<DataSourceFreshnessInfo | null>(null);
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [invalidationToken, setInvalidationToken] = useState(0);
  const prevArtistTargetRef = useRef<{ artistId: string; scope: string } | null>(null);
  const manualRefreshSeqRef = useRef(0);
  const pageRef = useRef<ArtistPage | null>(page);
  const artistIdRef = useRef<string | undefined>(undefined);
  pageRef.current = page;
  artistIdRef.current = artist?.id;
  const artistId = artist?.id;

  useEffect(() => {
    if (!artistId) return;
    return subscribeCacheInvalidation((event) => {
      if (
        event.scope.type === "all"
        || event.scope.type === "account"
        || (event.scope.type === "category" && event.scope.category === "artist")
        || (event.scope.type === "artist" && event.scope.artistId === artistId)
      ) {
        setInvalidationToken((token) => token + 1);
      }
    });
  }, [artistId]);

  useEffect(() => {
    if (!artist || !artistId) return;
    let active = true;
    const requestScope = accountScope;
    const prevTarget = prevArtistTargetRef.current;
    const isContextChange = !prevTarget
      || prevTarget.artistId !== artistId
      || prevTarget.scope !== accountScope;
    prevArtistTargetRef.current = { artistId, scope: accountScope };
    // Whatever this artist last resolved to for this scope, if anything — shown immediately while
    // the fetch below refreshes it, rather than dropping back to the artwork-less nav stub.
    const remembered = artistPageMemoryStore.get(artist.id, requestScope);
    const hasVisiblePage = Boolean(remembered || (!isContextChange && pageRef.current));
    if (isContextChange) {
      manualRefreshSeqRef.current += 1;
      setPage(remembered);
      setIsLoading(!remembered);
      setError(null);
      setFilter("all");
      setShowAllSongs(false);
      setFreshness(null);
      setIsManualRefreshing(false);
    }
    void libraryController.getArtist(
      artist.id,
      (updated) => {
        if (!active || !canCommitScopedResult(requestScope)) return;
        setPage(updated);
        setError(null);
        artistPageMemoryStore.setIfScopeCurrent(artist.id, requestScope, updated);
      },
      {
        onFreshness: (info) => {
          if (active && canCommitScopedResult(requestScope)) {
            setFreshness(info);
          }
        },
      },
    )
      .then((result) => {
        if (!active || !canCommitScopedResult(requestScope)) return;
        setPage(result);
        setError(null);
        artistPageMemoryStore.setIfScopeCurrent(artist.id, requestScope, result);
      })
      .catch(() => {
        // A remembered page is still good to show; only a cold load has nothing to fall back to.
        if (active && canCommitScopedResult(requestScope) && !hasVisiblePage) {
          setError(loadFailedMessage("Unable to load this artist."));
        }
      })
      .finally(() => {
        if (active && canCommitScopedResult(requestScope)) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [artist, artistId, libraryController, accountScope, invalidationToken]);

  const releaseTypes = useMemo(
    () => new Set(page?.releases.map((release) => release.releaseType) ?? []),
    [page?.releases],
  );
  const releaseFilters = useMemo(
    () => (["all", "album", "single", "ep"] as const)
      .filter((type) => type === "all" || releaseTypes.has(type)),
    [releaseTypes],
  );
  const activeFilterIndex = Math.max(0, releaseFilters.indexOf(filter));
  const visibleReleases = page?.releases.filter(
    (release) => filter === "all" || release.releaseType === filter,
  ) ?? [];

  const displayedArtist = page?.artist ?? artist;
  /*
   * Six is all `popularSongs` ever holds — the data source caps it there when it enriches them
   * with view counts. The rest of the artist's catalogue is already fetched and sitting in
   * `allSongs`, so expanding costs a render rather than a round trip.
   */
  const allSongs = page?.allSongs ?? [];
  const popularSongs = showAllSongs
    ? allSongs
    : (page?.popularSongs.slice(0, POPULAR_PREVIEW_COUNT) ?? []);
  // Hidden when the shelf was unavailable, in which case `allSongs` falls back to these six.
  const hiddenSongCount = allSongs.length - popularSongs.length;

  useEffect(() => {
    setIsSubscribed(page?.subscribed ?? false);
  }, [page?.subscribed]);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  const handleManualRefresh = useCallback(async () => {
    if (!artistId || isManualRefreshing) return;
    const targetId = artistId;
    const requestScope = accountScope;
    const refreshSeq = ++manualRefreshSeqRef.current;
    const hasVisiblePage = Boolean(pageRef.current);
    const isRefreshCurrent = () =>
      manualRefreshSeqRef.current === refreshSeq
      && artistIdRef.current === targetId
      && canCommitScopedResult(requestScope);
    setIsManualRefreshing(true);

    try {
      const result = await libraryController.getArtist(
        targetId,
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
      setPage(result);
      setError(null);
      setIsLoading(false);
      artistPageMemoryStore.setIfScopeCurrent(targetId, requestScope, result);
    } catch (refreshError) {
      if (!isRefreshCurrent()) return;
      const message = formatRefreshErrorMessage(refreshError, "Unable to refresh this artist.");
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
  }, [accountScope, artistId, isManualRefreshing, libraryController, showToast]);

  useWindowFocusRevalidate({
    category: "artist",
    enabled: Boolean(artistId && !isLoading && !error),
    isBusy: isLoading || isManualRefreshing,
    onRevalidate: () => {
      if (!artistId) return;
      const targetId = artistId;
      const requestScope = accountScope;
      void libraryController.getArtist(
        targetId,
        (updated) => {
          if (artistIdRef.current !== targetId || !canCommitScopedResult(requestScope)) return;
          setPage(updated);
          artistPageMemoryStore.setIfScopeCurrent(targetId, requestScope, updated);
        },
        {
          onFreshness: (info) => {
            if (artistIdRef.current === targetId && canCommitScopedResult(requestScope)) {
              setFreshness(info);
            }
          },
        },
      ).catch(() => {
        // Best-effort focus revalidation.
      });
    },
  });

  // Before the early return, so the hook count never changes between renders.
  const trackIds = useMemo(
    () => new Set((page?.allSongs ?? []).map((track) => track.id)),
    [page],
  );
  if (!artist || !displayedArtist) return null;

  const isCurrentCollection = currentTrackId !== null && trackIds.has(currentTrackId);

  const togglePlayCollection = () => {
    if (isCurrentCollection) {
      playerController.togglePlayPause();
      return;
    }
    playInOrder();
  };

  const playInOrder = () => {
    const songs = page?.allSongs ?? [];
    if (songs[0]) void playerController.playTrackById(songs[0].id, songs);
  };

  /*
   * Queued in its listed order with shuffle switched on afterwards, not pre-shuffled — so the
   * player bar's toggle reflects reality, and turning shuffle off restores the original order.
   */
  const playShuffled = async () => {
    const songs = page?.allSongs ?? [];
    const firstTrack = shuffleTracks(songs)[0];
    if (!firstTrack) return;
    const started = await playerController.playTrackById(firstTrack.id, songs, false, true);
    if (!started) return;
    playerController.setShuffleEnabled(true);
  };

  /**
   * Changes how often YouTube notifies about this artist.
   *
   * Optimistic, and deliberately so: YouTube does not report the current level on the artist
   * page, so local state is the only record of the choice within a session. A failure puts the
   * previous value back rather than leaving the control showing something that was refused.
   */
  const changeNotificationLevel = async (level: ArtistNotificationLevel) => {
    const previous = notificationLevel;
    setNotificationLevel(level);
    try {
      await libraryController.setArtistNotificationLevel(displayedArtist, level);
      showToast(
        level === "all"
          ? "Notifying you about every release"
          : level === "none" ? "Notifications off" : "Notifications set to personalized",
      );
    } catch (notificationError) {
      setNotificationLevel(previous);
      showToast(
        notificationError instanceof Error
          ? notificationError.message
          : "Unable to change notifications.",
      );
    }
  };

  const toggleArtistSubscription = async () => {
    if (isSubscribing) return;
    const nextSubscribed = !isSubscribed;
    setIsSubscribing(true);
    try {
      await libraryController.setArtistSubscribed(displayedArtist, nextSubscribed);
      setIsSubscribed(nextSubscribed);
      // Unsubscribing drops the preference server-side; showing the old level after
      // resubscribing would claim a setting that no longer exists.
      if (!nextSubscribed) setNotificationLevel("personalized");
    } catch (subscribeError) {
      showToast(
        subscribeError instanceof Error
          ? subscribeError.message
          : "Unable to update this subscription.",
      );
    } finally {
      setIsSubscribing(false);
    }
  };

  const copyArtistUrl = async () => {
    try {
      await navigator.clipboard.writeText(getArtistUrl(displayedArtist));
      showToast("Url copied to clipboard");
    } catch {
      showToast("Unable to copy the link.");
    }
  };

  return (
    <div className="flex flex-col gap-8">
      <MediaHeader
        eyebrow="Artist"
        title={
          <button
            type="button"
            className="group/title flex items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => void copyArtistUrl()}
            aria-label={`Copy ${displayedArtist.name} URL`}
          >
            <span>{displayedArtist.name}</span>
            <CopyIcon
              className="shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100"
              size={22}
              aria-hidden="true"
            />
          </button>
        }
        meta={displayedArtist.subscriberCount}
        circularArtwork
        /* Supplied even though artworkSlot draws the image: MediaHeader publishes this to
           the ambient store, which is what tints the chrome above the page. */
        artworkUrl={displayedArtist.artworkUrl}
        /*
         * The same component every other cover in the app uses. Its own ladder ends by
         * refetching the image through Tauri and painting the bytes, which is what rescues a
         * url the webview refuses to load directly — the hand-rolled <img> here had no such
         * step, and looped back to the first candidate forever once they had all failed.
         *
         * preferProxy: an artist portrait is a googleusercontent URL far more often than not,
         * and those routinely refuse the webview's own referer. The direct ladder stays as a
         * live fallback either way — this only starts the Rust proxy racing it immediately
         * instead of waiting for the (likely) direct failures first, so switching away mid
         * resolution no longer meant the avatar was still mid-walk whenever you came back.
         */
        artworkSlot={
          <TrackArtwork
            className="size-44 shrink-0 rounded-full bg-card shadow-2xl ring-1 ring-white/10"
            size={176}
            artworkUrl={displayedArtist.artworkUrl}
            iconSize={72}
            variant="artist"
            loading="eager"
            preferProxy
          />
        }
        actionsDisabled={isLoading || Boolean(error) || !page?.allSongs.length}
        refresh={{
          onRefresh: () => void handleManualRefresh(),
          isRefreshing: isManualRefreshing,
          freshness,
          label: "Refresh artist",
          showFreshnessBadge: true,
        }}
        playback={{
          onToggle: togglePlayCollection,
          isPlaying: isCurrentCollection && isPlaying,
          isLoading: isCurrentCollection && isPlayerLoading,
        }}
        onShuffle={() => void playShuffled()}
        onAddToQueue={() => playerController.addTracksToQueue(page?.allSongs ?? [])}
        onAddToPlaylist={() => {
          const songs = page?.allSongs ?? [];
          if (songs.length > 0) openPlaylistPicker(songs[0], songs);
        }}
        actions={
          <div className="flex items-center gap-2">
            <button
              className="flex items-center gap-2 rounded-full bg-card px-4 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              type="button"
              disabled={isLoading || Boolean(error) || isSubscribing}
              onClick={() => void toggleArtistSubscription()}
            >
              {isSubscribing ? (
                <SpinnerSteps size={18} color="currentColor" />
              ) : isSubscribed ? (
                <CheckIcon size={18} />
              ) : (
                <UserPlusIcon size={18} />
              )}
              <span>
                {isSubscribing
                  ? isSubscribed ? "Unsubscribing..." : "Subscribing..."
                  : isSubscribed ? "Subscribed" : "Subscribe"}
              </span>
            </button>

            {/*
              Only while subscribed: YouTube stores the preference against the subscription and
              discards it when that goes away, so offering the control otherwise would accept a
              choice it then silently drops.
            */}
            {isSubscribed && (
              <Select
                className="w-44"
                value={notificationLevel}
                onValueChange={(value) =>
                  void changeNotificationLevel(value as ArtistNotificationLevel)}
              >
                <SelectTrigger aria-label={`Notifications for ${displayedArtist.name}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All new releases</SelectItem>
                  <SelectItem value="personalized">Personalized</SelectItem>
                  <SelectItem value="none">No notifications</SelectItem>
                </SelectContent>
              </Select>
            )}
          </div>
        }
      />

      {/*
       * Section headings stay in place — only the rows/cards under them are placeholders. The
       * release-type filter is left out here rather than shown empty: it lists whichever
       * types this artist actually has (`releaseFilters`), which is not known before `page`
       * arrives, so there is nothing honest to render there yet.
       */}
      {isLoading && (
        <div className="flex flex-col gap-8">
          <section className="flex flex-col gap-3">
            <h2>Popular</h2>
            <TrackListSkeleton count={POPULAR_PREVIEW_COUNT} label="Loading top songs" />
          </section>
          {/*
            Releases has no fixed preview count — unlike Popular, every release the artist has
            is shown. `AlbumGridSkeleton`'s own default is what "Listen again"/"More
            recommendations" on Home use for the same reason: a guess at one row, not a real
            number to match.
          */}
          <section className="flex flex-col gap-3">
            <h2>Releases</h2>
            <AlbumGridSkeleton label="Loading releases" />
          </section>
        </div>
      )}
      {error && <p className="px-2 py-10 text-center text-sm text-muted-foreground">{error}</p>}

      {!isLoading && !error && page && (
        <>
          {popularSongs.length > 0 && (
            <section className="flex flex-col gap-3">
              <h2>Popular</h2>
              <div className="flex flex-col gap-0.5">
                {popularSongs.map((track, index) => (
                  <TrackRow
                    key={track.id}
                    track={track}
                    index={index}
                    showAlbum
                    isCurrent={currentTrackId !== null && track.id === currentTrackId}
                    isPlaying={isPlaying && track.id === currentTrackId}
                    suppressArtistId={displayedArtist.id}
                    trailing={
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {compactViews(track)}
                      </span>
                    }
                    onSelect={() => void playerController.playTrackById(track.id, page.allSongs)}
                    showDownload

                    showRating
                    onQuickAddToQueue={() => playerController.addToQueue(track)}
                    onQuickAdd={() => openPlaylistPicker(track)}
                    onContextMenu={(event) => openTrackMenu(event, track)}
                  />
                ))}
              </div>
              {(hiddenSongCount > 0 || showAllSongs) && (
                <button
                  type="button"
                  onClick={() => setShowAllSongs((current) => !current)}
                  aria-expanded={showAllSongs}
                  className="self-start rounded-full bg-white/[0.04] px-4 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-white/[0.08] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {showAllSongs ? "Show less" : `Show all ${allSongs.length} songs`}
                </button>
              )}
            </section>
          )}

          {page.releases.length > 0 && (
            <section className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <h2>Releases</h2>
                <div
                  className="flex flex-wrap items-center gap-1.5 self-start [&>button]:flex [&>button]:min-h-8 [&>button]:min-w-0 [&>button]:items-center [&>button]:justify-center [&>button]:gap-1.5 [&>button]:rounded-full [&>button]:bg-white/[0.04] [&>button]:px-3 [&>button]:text-sm [&>button]:font-medium [&>button]:text-muted-foreground [&>button]:transition-colors hover:[&>button]:bg-white/[0.08] hover:[&>button]:text-foreground focus-visible:[&>button]:outline-none focus-visible:[&>button]:ring-2 focus-visible:[&>button]:ring-ring"
                  role="group"
                  aria-label="Release type"
                  style={{
                    "--active-filter-offset": `${activeFilterIndex * 100}%`,
                    "--filter-count": releaseFilters.length,
                  } as CSSProperties}
                >
                  {releaseFilters
                    .map((type) => (
                      <button
                        key={type}
                        type="button"
                        className={filter === type ? "bg-primary/15 text-foreground" : ""}
                        aria-pressed={filter === type}
                        onClick={() => setFilter(type)}
                      >
                        {type === "all"
                          ? "All"
                          : type === "ep"
                            ? "EPs"
                            : `${type[0].toUpperCase()}${type.slice(1)}s`}
                      </button>
                    ))}
                </div>
              </div>
              <div key={filter} className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))] grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
                {visibleReleases.map((release) => {
                  const hasLinkedArtists = Boolean(release.artists?.length);
                  return (
                    <div key={release.id} className="">
                      <AlbumCard
                        artworkUrl={release.artworkUrl}
                        title={release.title}
                        subtitle={hasLinkedArtists ? undefined : release.artist}
                        subtitleContent={hasLinkedArtists
                          ? (
                              <ArtistLinks
                                artists={release.artists}
                                fallback={release.artist}
                                suppressArtistId={displayedArtist.id}
                              />
                            )
                          : undefined}
                        onClick={() => onOpenAlbum(release)}
                        onContextMenu={(event) => openAlbumMenu(event, release)}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {page.playlists.length > 0 && (
            <section className="flex flex-col gap-3">
              <h2>Playlists</h2>
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
                {page.playlists.map((playlist) => (
                  <AlbumCard
                    key={playlist.id}
                    artworkUrl={playlist.artworkUrl}
                    title={playlist.title}
                    subtitle={playlist.owner}
                    onClick={() => onOpenPlaylist(playlist)}
                    onContextMenu={(event) => openPlaylistMenu(event, playlist)}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}
      {toast && createPortal(
        <div className="fixed bottom-28 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-2 rounded-full bg-popover/95 px-4 py-2 text-sm text-foreground shadow-2xl backdrop-blur" role="status">
          {toast === "Url copied to clipboard" && (
            <CheckIcon size={18} aria-hidden="true" />
          )}
          <span>{toast}</span>
        </div>,
        document.body,
      )}
    </div>
  );
}
