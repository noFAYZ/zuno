import { type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { CylinderCarousel } from "@/components/motion/cylinder-carousel";
import { PlayActiveIcon } from "@/ui/icons";
import type { Track } from "../../datasource/types";
import type { LibraryController, LibraryState } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import type { SearchController } from "../../player/SearchController";
import { AlbumCard } from "../components/AlbumCard";
import { DiceCard } from "../components/DiceCard";
import { PickCard } from "../components/PickCard";
import { TrackArtwork } from "../components/TrackArtwork";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { HomeDestinations, type HomeDestinationHandlers } from "../components/HomeDestinations";
import { ArtistLinks } from "../components/ArtistLinks";
import { usePlayHistory } from "../../player/playHistory";
import { useMadeForYouVisible } from "../settings/homeSections";
import { AlbumGridSkeleton, PickCardSkeleton, TrackRowSkeleton } from "../components/Skeleton";
import { TrackRow } from "../components/TrackRow";
import { useNowPlaying } from "../hooks/useNowPlaying";
import { isOnline, useOnline } from "../../internal/connectivity";
import { useOfflineEntries } from "../../player/offlineStore";
import { getActiveCacheScope, subscribeCacheInvalidation, useActiveCacheScope } from "../../internal/cache";
import {
  canCommitSuggestionLoad,
  makeSuggestionCacheKey,
  suggestionMemoryStore,
} from "./viewMemoryCache";

const FALLBACK_QUERIES = [
  "new music",
  "popular songs",
  "indie mix",
  "electronic mix",
  "late night music",
  "discover weekly",
];

/*
 * The carousel hands each item a square slot; PickCard is portrait and centres itself inside
 * it, so PICKS_ITEM_SIZE is the card's *height* and the width follows from PICKS_ASPECT.
 * Telling the carousel that aspect (see `itemAspect`) is what lets the cards grow this
 * large: without it the fit rule reserves width for a square the card never fills.
 */
const PICKS_ASPECT = 3 / 4;
const PICKS_VISIBLE_ITEMS = 5;
const PICKS_ITEM_SIZE = 250;
/** How far the carousel shrinks its edge cards. */
const PICKS_MIN_SCALE = 0.72;

/*
 * Skeleton slots to feed the carousel while suggestions load. Unlike the other loading counts on
 * this page, there is no real count to match here — `topSuggestions` does not exist yet — so
 * this is just enough for the wraparound to feel like a shelf rather than three cards rattling
 * around an empty drum.
 */
const PICKS_SKELETON_COUNT = 8;

/*
 * Curve depth. The default is 35% of the item size, which on cards this large lifts the
 * centre ones ~38px above the midline — past the stage's clip-path, so their tops get cut.
 * A flatter arc keeps the cylinder legible and the row inside its box.
 */
const PICKS_ARC = 68;

/*
 * Stage height must clear the tallest thing that can happen: the card, plus half the arc
 * (convex raises the centre cards), plus the hover lift. Sized so nothing reaches the clip
 * edge rather than exactly hugging the card.
 */
const PICKS_STAGE_HEIGHT = PICKS_ITEM_SIZE + PICKS_ARC ;

/*
 * How each section is sliced from the underlying lists — named rather than left as the literal
 * arguments to `.slice()`, so a skeleton can ask for exactly this many placeholders instead of a
 * second, hand-picked number that only happens to agree with the real count today.
 */
const RECENT_COMPACT_COUNT = 6;
const RECENT_LARGE_COUNT = 18;
const TOP_SUGGESTIONS_COUNT = 11;
/** Same size as "Listen again" — two rows of recommendations should read as two equal shelves. */
const MORE_SUGGESTIONS_COUNT = RECENT_LARGE_COUNT;

const EMPTY_TRACKS: Track[] = [];

interface HomePageProps {
  tabId: string;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
  libraryState: LibraryState;
  searchController: SearchController;
  onSignIn: () => Promise<void>;
  destinations: HomeDestinationHandlers;
}

function shuffle<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

function uniqueTracks(tracks: readonly Track[]): Track[] {
  return [...new Map(tracks.map((track) => [track.id, track])).values()];
}

export function HomePage({
  tabId,
  playerController,
  libraryController,
  libraryState,
  searchController,
  onSignIn,
  destinations,
}: HomePageProps) {
  const { openTrackMenu } = useTrackContextMenu();
  const showMadeForYou = useMadeForYouVisible();
  const recentlyPlayed = useMemo(
    () => libraryState.library?.recentlyPlayed ?? EMPTY_TRACKS,
    [libraryState.library],
  );
  const recentTrackIds = useMemo(
    () => recentlyPlayed.map((track) => track.id),
    [recentlyPlayed],
  );
  const accountScope = useActiveCacheScope();
  const suggestionCacheKey = makeSuggestionCacheKey(
    accountScope,
    tabId,
    recentTrackIds,
    libraryState.status,
  );
  const [suggestions, setSuggestions] = useState<Track[]>(
    () => suggestionMemoryStore.get(suggestionCacheKey) ?? [],
  );
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(
    () => !suggestionMemoryStore.has(suggestionCacheKey),
  );
  const [isSurpriseSpinning, setIsSurpriseSpinning] = useState(false);
  const [invalidationToken, setInvalidationToken] = useState(0);
  const loadIdRef = useRef(0);
  /*
   * What is shown as "Recently played": this session's plays first, then YouTube's history.
   * The library snapshot only refreshes on start-up, so on its own the row sat unchanged
   * however much you listened. Suggestions still seed from the snapshot alone — keying them
   * on the live list would refetch them after every song.
   */
  const playHistory = usePlayHistory();
  const recentPlays = useMemo(
    () => uniqueTracks([...playHistory.map((entry) => entry.track), ...recentlyPlayed]),
    [playHistory, recentlyPlayed],
  );
  const online = useOnline();
  const offlineEntries = useOfflineEntries();
  const downloads = useMemo(
    () => Object.values(offlineEntries)
      .sort((left, right) => right.downloadedAt - left.downloadedAt)
      .map((entry) => entry.track),
    [offlineEntries],
  );
  const { currentTrackId, isPlaying } = useNowPlaying();
  const isWaitingForLibrary = !libraryState.library
    && (
      libraryState.status === "restoring"
      || libraryState.status === "loading"
      || libraryState.status === "authorizing"
    );

  useEffect(() => subscribeCacheInvalidation((event) => {
    if (event.reason === "privacy") return;
    if (
      event.scope.type === "all"
      || event.scope.type === "account"
      || (event.scope.type === "category" && event.scope.category === "recommendations")
    ) {
      setInvalidationToken((token) => token + 1);
    }
  }), []);

  useEffect(() => {
    // Offline, every recommendation fails; `online` in the deps reloads them on reconnect.
    if (!online) return;
    if (isWaitingForLibrary) {
      loadIdRef.current += 1;
      setSuggestions([]);
      setIsLoadingSuggestions(true);
      return;
    }

    const cached = suggestionMemoryStore.get(suggestionCacheKey);
    if (cached) {
      setSuggestions(cached);
      setIsLoadingSuggestions(false);
      return;
    }

    const loadId = ++loadIdRef.current;
    const requestScope = accountScope;
    const requestEpoch = suggestionMemoryStore.getEpoch();
    setSuggestions([]);
    setIsLoadingSuggestions(true);

    let loadPromise = suggestionMemoryStore.loads.get(suggestionCacheKey);
    if (!loadPromise) {
      loadPromise = (async () => {
        const seeds = shuffle(recentlyPlayed).slice(0, 3);
        let loaded: Track[] = [];

        if (seeds.length > 0) {
          const recommendationSets = await Promise.allSettled(
            seeds.map((seed) => libraryController.getRecommendations(seed)),
          );
          loaded = recommendationSets.flatMap((result) =>
            result.status === "fulfilled" ? result.value : []
          );
        }

        if (loaded.length < 12) {
          const query = FALLBACK_QUERIES[Math.floor(Math.random() * FALLBACK_QUERIES.length)];
          try {
            loaded.push(...await searchController.searchTracks(query));
          } catch {
            // Recent tracks still provide a useful offline fallback.
          }
        }

        return shuffle(uniqueTracks([...loaded, ...recentlyPlayed])).slice(0, 36);
      })();
      suggestionMemoryStore.loads.set(suggestionCacheKey, loadPromise);
    }

    void loadPromise.then((loadedSuggestions) => {
      const canCommit = canCommitSuggestionLoad(
        loadId,
        loadIdRef.current,
        requestScope,
        getActiveCacheScope(),
        requestEpoch,
        suggestionMemoryStore.getEpoch(),
      );
      if (suggestionMemoryStore.loads.get(suggestionCacheKey) === loadPromise) {
        suggestionMemoryStore.loads.delete(suggestionCacheKey);
      }
      if (!canCommit) return;

      suggestionMemoryStore.setIfScopeCurrent(
        suggestionCacheKey,
        requestScope,
        loadedSuggestions,
        isOnline(),
        requestEpoch,
      );
      setSuggestions(loadedSuggestions);
      setIsLoadingSuggestions(false);
    });
    return () => {
      loadIdRef.current += 1;
    };
  }, [
    accountScope,
    online,
    isWaitingForLibrary,
    libraryController,
    recentlyPlayed,
    searchController,
    suggestionCacheKey,
    invalidationToken,
  ]);

  const compactRecent = useMemo(
    () => recentPlays.slice(0, RECENT_COMPACT_COUNT),
    [recentPlays],
  );
  const largeRecent = useMemo(
    () => recentPlays.slice(RECENT_COMPACT_COUNT, RECENT_COMPACT_COUNT + RECENT_LARGE_COUNT),
    [recentPlays],
  );
  const topSuggestions = suggestions.slice(0, TOP_SUGGESTIONS_COUNT);
  const moreSuggestions = suggestions.slice(
    TOP_SUGGESTIONS_COUNT,
    TOP_SUGGESTIONS_COUNT + MORE_SUGGESTIONS_COUNT,
  );
  const surpriseSuggestions = suggestions.slice(TOP_SUGGESTIONS_COUNT);

  const playTrack = (track: Track, queue: readonly Track[]) => {
    void playerController.playTrackById(track.id, queue, true);
  };

  const playSurprise = () => {
    if (surpriseSuggestions.length === 0 || isSurpriseSpinning) return;
    setIsSurpriseSpinning(true);
    window.setTimeout(() => {
      const selected = surpriseSuggestions[
        Math.floor(Math.random() * surpriseSuggestions.length)
      ];
      setIsSurpriseSpinning(false);
      playTrack(selected, surpriseSuggestions);
    }, 720);
  };

  const madeForYouSection = (
    <section
      className={`${"flex flex-col gap-3 overflow-y-visible"} ${
        isLoadingSuggestions ? "opacity-60" : "opacity-100 transition-opacity"
      }`}
    >
        
      <div className="flex items-center justify-between gap-3">
        <h3>Made for you</h3>
      </div>
      {/*
        The picks ride the inside of a cylinder instead of sitting in a grid: the row recedes
        toward the middle and grows at the edges, so a shelf of recommendations reads as
        something you roll through rather than a wall you scan. Drag, wheel or arrow-key it.

        `key` forces a fresh mount on the swap from skeleton to real cards, rather than handing
        one live instance a whole new set of children — `CylinderCarousel` keys its slides on
        position ("slides are positional and stable", see its own render) because it is built
        for a fixed deck, not one that gets replaced under it; reusing the instance carried the
        skeleton's scroll position and measurements into the real carousel. A fresh mount still
        gets the same `ResizeObserver`-driven sizing, curve and taper — just measured for the
        content that is actually there.
      */}
      <CylinderCarousel
        key={isLoadingSuggestions ? "skeleton" : "content"}
        itemSize={PICKS_ITEM_SIZE}
        height={PICKS_STAGE_HEIGHT}
        visibleItems={PICKS_VISIBLE_ITEMS}
        itemAspect={PICKS_ASPECT}
        arc={PICKS_ARC}
        /*
          Convex, not the default concave: a shelf of picks wants its hero in the middle
          where the eye already is. Concave puts the *largest* cards at the container edge,
          which is exactly where they get clipped — the biggest, loudest items end up half
          cut off while the centre of attention holds the smallest one.
        */
        minScale={PICKS_MIN_SCALE}
        variant="convex"
        className="-mx-4 cursor-grab active:cursor-grabbing overflow-x-clip overflow-y-visible"
      >
        {isLoadingSuggestions ? (
          Array.from({ length: PICKS_SKELETON_COUNT }, (_, index) => (
            <PickCardSkeleton key={index} />
          ))
        ) : (
          /*
           * A real array, not a `<>Fragment</>` — `CylinderCarousel` walks its children with
           * `Children.toArray`, which flattens an array but does not reach inside a Fragment.
           * A Fragment here counted as a single slide holding all twelve cards, which block-
           * flowed vertically inside that one slot instead of taking one slide each.
           */
          [
            <DiceCard
              key="dice"
              tracks={surpriseSuggestions}
              isSpinning={isSurpriseSpinning}
              onClick={playSurprise}
            />,
            ...topSuggestions.map((track) => (
              <PickCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitle={track.artist}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onSelect={() => playTrack(track, suggestions)}
              />
            )),
          ]
        )}
      </CylinderCarousel>
      {isLoadingSuggestions && <span className="sr-only" role="status">Loading suggestions</span>}

    </section>
  );

  if (!online) {
    return (
      <OfflineHome
        downloads={downloads}
        currentTrackId={currentTrackId}
        isPlaying={isPlaying}
        onPlay={(track) => playerController.playTrackById(track.id, downloads)}
        onContextMenu={openTrackMenu}
        onOpenDownloads={destinations.onOpenDownloads}
      />
    );
  }

  return (
    <div className="flex flex-col gap-8">
      {libraryState.status === "signed-out" && (
        <section className="flex items-center justify-between gap-4 rounded-xl bg-card/60 px-4 py-3 text-sm text-muted-foreground">
          <div>
            <h1>You&apos;re not signed in</h1>
            <p>Sign in to access your history, playlists, and albums.</p>
          </div>
          <button type="button" onClick={() => void onSignIn()}>
            Sign in
          </button>
        </section>
      )}

      {showMadeForYou && madeForYouSection}

      {/* Directly under the carousel: the picks are what you came for, these are where you
          go when none of them appeal. */}
      <HomeDestinations {...destinations} />

      {compactRecent.length === 0 && isWaitingForLibrary && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">Recently played</h2>
          <div
            className="grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(16rem,1fr))]"
            role="status"
            aria-label="Loading recently played"
          >
            {Array.from({ length: RECENT_COMPACT_COUNT }, (_, index) => (
              <TrackRowSkeleton key={index} delayMs={index * 60} />
            ))}
          </div>
        </section>
      )}

      {compactRecent.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">Recently played</h2>
          <div className="grid gap-1.5 [grid-template-columns:repeat(auto-fill,minmax(16rem,1fr))]">
            {compactRecent.map((track) => (
              <button
                key={track.id}
                type="button"
                className="group/row flex w-full items-center gap-3   px-2 py-1.5 text-left transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onContextMenu={(event) => openTrackMenu(event, track)}
                onClick={() => playTrack(track, recentPlays)}
              >
                <TrackArtwork
                  className="size-11 shrink-0   object-cover"
                  size={44}
                  artworkUrl={track.artworkUrl}
                  iconSize={24}
                />
                <span className="flex min-w-0 flex-1 flex-col [&_span]:truncate [&_span]:text-xs [&_span]:text-muted-foreground [&_strong]:truncate [&_strong]:text-sm [&_strong]:font-medium">
                  <strong>{track.title}</strong>
                  <ArtistLinks artists={track.artists} fallback={track.artist} />
                </span>
                <PlayActiveIcon size={18} />
              </button>
            ))}
          </div>
        </section>
      )}

      {moreSuggestions.length === 0 && isLoadingSuggestions && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">More recommendations</h2>
          <AlbumGridSkeleton count={MORE_SUGGESTIONS_COUNT} label="Loading more recommendations" />
        </section>
      )}

      {moreSuggestions.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">More recommendations</h2>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
            {moreSuggestions.map((track) => (
              <AlbumCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitleContent={<ArtistLinks artists={track.artists} fallback={track.artist} />}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onClick={() => playTrack(track, suggestions)}
              />
            ))}
          </div>
        </section>
      )}

      {largeRecent.length === 0 && isWaitingForLibrary && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">Listen again</h2>
          <AlbumGridSkeleton count={RECENT_LARGE_COUNT} label="Loading listen again" />
        </section>
      )}

      {largeRecent.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-semibold text-foreground">Listen again</h2>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
            {largeRecent.map((track) => (
              <AlbumCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitleContent={<ArtistLinks artists={track.artists} fallback={track.artist} />}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onClick={() => playTrack(track, recentPlays)}
              />
            ))}
          </div>
        </section>
      )}

      {!isLoadingSuggestions && suggestions.length === 0 && (
        <div className="px-2 py-10 text-center text-sm text-muted-foreground">
          <p>Recommendations could not be loaded.</p>
          {libraryState.status === "signed-out" && (
            <button onClick={() => void onSignIn()}>
              Sign in with YouTube Music
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const OFFLINE_HOME_LIMIT = 50;

/**
 * Home with no connection: the downloads, since they are the only thing that can play.
 *
 * The online feed is recommendations and history, which offline is a wall of songs that fail.
 */
function OfflineHome({
  downloads,
  currentTrackId,
  isPlaying,
  onPlay,
  onContextMenu,
  onOpenDownloads,
}: {
  downloads: Track[];
  currentTrackId: string | null;
  isPlaying: boolean;
  onPlay: (track: Track) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>, track: Track) => void;
  onOpenDownloads: () => void;
}) {
  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1" role="status">
        <h1 className="text-3xl font-bold tracking-[-0.02em] text-foreground">You&apos;re offline</h1>
        <p className="text-sm text-muted-foreground">
          {downloads.length > 0
            ? "Your downloaded songs play without a connection."
            : "Nothing is downloaded yet. Songs you download play here when you're offline."}
        </p>
      </header>

      {downloads.length > 0 && (
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-xl font-semibold text-foreground">Downloads</h2>
            {downloads.length > OFFLINE_HOME_LIMIT && (
              <button
                type="button"
                className="rounded-full px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={onOpenDownloads}
              >
                See all {downloads.length}
              </button>
            )}
          </div>
          <div className="flex flex-col gap-0.5">
            {downloads.slice(0, OFFLINE_HOME_LIMIT).map((track, index) => (
              <TrackRow
                key={track.id}
                track={track}
                index={index}
                isCurrent={currentTrackId === track.id}
                isPlaying={isPlaying && currentTrackId === track.id}
                onSelect={() => onPlay(track)}
                onContextMenu={(event) => onContextMenu(event, track)}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
