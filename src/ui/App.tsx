import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { AnimatePresence, MotionConfig } from "motion/react";
import { invoke } from "@tauri-apps/api/core";
import type { Album, Artist, Playlist, SearchResults, Track } from "../datasource/types";
import { looksLikeYouTubeLink } from "../datasource/youtube/links";
import { useDisableContextMenu } from "./hooks/useDisableContextMenu";
import { HomePage } from "./pages/HomePage";

/*
 * Every page used to be statically imported, so the whole app — settings, lyrics, all four
 * browse views — was parsed before the first frame could paint. Only Home is reachable at
 * startup, so the rest load on first navigation.
 *
 * The chunks come off local disk in a Tauri app, not the network, so the win here is startup
 * parse/compile time rather than transfer size. Each page is a named export, hence the
 * default-shim; `lazy` requires a module whose default is the component.
 */
const AlbumView = lazy(() => import("./pages/AlbumView").then((m) => ({ default: m.AlbumView })));
const ArtistView = lazy(() => import("./pages/ArtistView").then((m) => ({ default: m.ArtistView })));
const PlaylistView = lazy(() =>
  import("./pages/PlaylistView").then((m) => ({ default: m.PlaylistView })));
const RelatedPage = lazy(() =>
  import("./pages/RelatedPage").then((m) => ({ default: m.RelatedPage })));
const SearchResultsPage = lazy(() =>
  import("./pages/SearchResultsPage").then((m) => ({ default: m.SearchResultsPage })));
const LibraryPage = lazy(() =>
  import("./pages/LibraryPage").then((m) => ({ default: m.LibraryPage })),
);
const BrowsePage = lazy(() =>
  import("./pages/BrowsePage").then((m) => ({ default: m.BrowsePage })),
);
const HistoryPage = lazy(() =>
  import("./pages/HistoryPage").then((m) => ({ default: m.HistoryPage })),
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const LyricsView = lazy(() => import("./pages/LyricsView").then((m) => ({ default: m.LyricsView })));
import { SearchOverlay } from "./components/SearchOverlay";
import { TrackContextMenuProvider } from "./components/TrackContextMenu";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { VolumeSyncBridge } from "./components/player/VolumeSyncBridge";
import { PlaylistContextMenuProvider } from "./components/PlaylistContextMenu";
import { ArtistNavigationProvider } from "./components/ArtistLinks";
import { cn } from "@/lib/utils";
import { TitleBar } from "./components/TitleBar";
import { PlayerBar } from "./components/player/PlayerBar";
import { QueuePanel } from "./components/player/QueuePanel";
import { useQueuePanelCollapsed } from "./settings/queuePanel";
import { useNativeWindowControls, useWindowOutline } from "./settings/windowControls";

/** Wide enough for a 44px cover plus breathing room, matching the sidebar rail's feel. */
const COLLAPSED_QUEUE_WIDTH = 62;
import { Layout } from "./components/Layout";
import type { Tab, TabViewState } from "./types/tab";
import {
  libraryController,
  playerController,
  searchController,
  tabManager,
  useLibraryState,
  usePlayerSelector,
  shallowEqual,
} from "../player/playerStore";
import { clearAppSession, loadAppSession, saveAppSession } from "../player/appSession";
import { useMediaSession } from "../player/useMediaSession";
import { LastFmService } from "../player/LastFm";
import { playerUIStore, usePlayerUIState } from "./stores/playerUIStore";
import { AppLoadingScreen } from "./components/AppLoadingScreen";
import { AuthOverlay } from "./components/AuthOverlay";
import { UpdateToast } from "./components/UpdateToast";
import { ReleaseNoteDialog } from "./components/ReleaseNoteDialog";
import { markReleaseNoteSeen, resolveReleaseNoteVersion } from "../internal/releaseNote";
import {
  checkForUpdates,
  isUpdateSnoozed,
  type UpdateInfo,
} from "../internal/updateChecker";
import {
  clearAppSettings,
  getAppSetting,
  removeAppSetting,
  setAppSetting,
} from "../internal/appSettings";
import { cacheStore, clearCache, subscribeCacheInvalidation, trimCacheMemory } from "../internal/cache";
import { trimArtworkBlobs } from "../internal/artworkCache";
import { createMemoryTrimScheduler } from "../internal/memoryTrim";
import { readCacheSettings } from "./settings/cacheSettings";
import {
  Onboarding,
  OnboardingCompleteToast,
  KeychainNotice,
  OnboardingWelcome,
  nextOnboardingStep,
  previousOnboardingStep,
  type OnboardingStep,
} from "./components/Onboarding";
import { isLinux, isMacOS } from "./platform";
import { useReduceMotion } from "./settings/renderEffects";

import { emit, listen } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  availableMonitors,
  currentMonitor,
  getCurrentWindow,
  primaryMonitor,
} from "@tauri-apps/api/window";
import { logInternalInfo, logInternalWarn } from "../internal/logging";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import {
  destroyMiniPlayerWindow,
  ensureMiniPlayerWindow,
  getSavedMiniPlayerPosition,
  saveMiniPlayerPosition,
  useMiniPlayerEnabled,
  useMiniPlayerWindowLive,
} from "./settings/miniPlayer";
import { setAutostartEnabled } from "./settings/autostart";
import {
  eventMatchesShortcut,
  useKeyboardShortcuts,
  type KeyboardShortcutAction,
} from "./settings/keyboardShortcuts";
import { useLastFmHidden, useLastFmScrobblingEnabled } from "./settings/lastfm";
import { persistMainWindowGeometry } from "./settings/mainWindowGeometry";
import { hydratePlaybackSettings } from "../player/playbackSettings";
const restoredSession = loadAppSession();
const LOADING_SCREEN_FADE_MS = 80;
const LOADING_SCREEN_MAX_MS = 4000;
const ONBOARDING_COMPLETE_KEY = "yt-music-dock:onboarding-complete";
const ONBOARDING_COMPLETE_SETTING_KEY = "onboardingComplete";
const KEYCHAIN_NOTICE_COMPLETE_KEY = "yt-music-dock:keychain-notice-complete";
const LOADING_SCREEN_MIN_MS = 1000;
const MOUSE_BACK_BUTTON = 3;
const MOUSE_FORWARD_BUTTON = 4;
const MINI_PLAYER_BOTTOM_MARGIN = 24;
// Safety net only — the suppression is normally cleared on pointerup or refocus.
// A long fixed timeout used to swallow the mini player when the window was moved
// and then minimised shortly after.
const MAIN_WINDOW_DRAG_BACKGROUND_SUPPRESS_MS = 1500;
/** How often the session is written purely to keep the restored playback position fresh. */
const SESSION_HEARTBEAT_MS = 5000;
/** Player changes settle this long before the session is written. */
const SESSION_PERSIST_DEBOUNCE_MS = 1000;
const SLEEP_RECOVERY_TIMER_INTERVAL_MS = 15000;
const SLEEP_RECOVERY_TIMER_DRIFT_MS = 60000;
const TAB_SHORTCUT_ACTIONS: KeyboardShortcutAction[] = [
  "tab1",
  "tab2",
  "tab3",
  "tab4",
  "tab5",
  "tab6",
  "tab7",
  "tab8",
  "tab9",
];

/**
 * How many pages back a tab remembers.
 *
 * Each entry is a whole view — a playlist's entire track list, a page of search results — so an
 * uncapped stack grows by a hundred-odd KB per page navigated, per tab, for as long as the app
 * stays open. Nothing reads deeper than the user can click, and fifty is well past that.
 */
const MAX_NAVIGATION_HISTORY = 50;

function pushNavigationState(
  entries: readonly TabViewState[],
  state: TabViewState,
): TabViewState[] {
  return [...entries, state].slice(-MAX_NAVIGATION_HISTORY);
}

function getNavigationState(tab: Tab): TabViewState | null {
  if (tab.view === "settings") return null;

  return {
    title: tab.title,
    view: tab.view,
    album: tab.album,
    artist: tab.artist,
    playlist: tab.playlist,
    relatedTrack: tab.relatedTrack,
    searchQuery: tab.searchQuery,
    searchResults: tab.searchResults,
    mixedSearchResults: tab.mixedSearchResults,
    searchLoading: tab.searchLoading,
  };
}

function getNavigationKey(state: TabViewState): string {
  switch (state.view) {
    case "album":
      return `album:${state.album?.id ?? ""}`;
    case "artist":
      return `artist:${state.artist?.id ?? state.artist?.name ?? ""}`;
    case "playlist":
      return `playlist:${state.playlist?.id ?? ""}`;
    case "related":
      return `related:${state.relatedTrack?.id ?? ""}`;
    case "search":
      return `search:${state.searchQuery ?? ""}`;
    case "home":
      return "home";
    case "history":
      return "history";
    case "browse":
      return "browse";
    case "library":
      return "library";
  }
}

function applyNavigationState(tab: Tab, state: TabViewState): Tab {
  return {
    ...tab,
    title: state.title,
    view: state.view,
    album: state.album,
    artist: state.artist,
    playlist: state.playlist,
    relatedTrack: state.relatedTrack,
    searchQuery: state.searchQuery,
    searchResults: state.searchResults,
    mixedSearchResults: state.mixedSearchResults,
    searchLoading: state.searchLoading,
  };
}

function stripNavigationHistory(tab: Tab): Tab {
  const { navigationHistory, ...sessionTab } = tab;
  void navigationHistory;
  return sessionTab;
}

function normalizeCollectionId(id: string): string {
  return id.replace(/^VL/, "");
}

function samePlaylistMetadata(left: Playlist, right: Playlist): boolean {
  return left.id === right.id
    && left.title === right.title
    && left.owner === right.owner
    && left.artworkUrl === right.artworkUrl
    && left.description === right.description
    && left.isEditable === right.isEditable
    && left.isSaved === right.isSaved;
}

function reconcileTabsWithLibrary(
  tabs: Tab[],
  library: ReturnType<typeof libraryController.getState>["library"],
): Tab[] {
  if (!library) return tabs;
  const playlistById = new Map(
    library.playlists.map((item) => [normalizeCollectionId(item.id), item]),
  );

  const matchPlaylist = (playlist: Playlist | undefined): Playlist | undefined => {
    if (!playlist || playlist.kind === "local") return playlist;
    const isLiked = playlist.kind === "liked-songs" || normalizeCollectionId(playlist.id) === "LM";
    const matched = isLiked
      ? library.likedSongsPlaylist
      : playlistById.get(normalizeCollectionId(playlist.id));
    if (!matched) return playlist;
    const next = { ...playlist, ...matched, id: playlist.id };
    return samePlaylistMetadata(playlist, next) ? playlist : next;
  };

  let anyChanged = false;
  const nextTabs = tabs.map((tab) => {
    const nextPlaylist = matchPlaylist(tab.playlist);
    let historyChanged = false;
    const nextBack = tab.navigationHistory?.back.map((entry) => {
      const updated = matchPlaylist(entry.playlist);
      if (updated === entry.playlist) return entry;
      historyChanged = true;
      return { ...entry, playlist: updated };
    });
    const nextForward = tab.navigationHistory?.forward.map((entry) => {
      const updated = matchPlaylist(entry.playlist);
      if (updated === entry.playlist) return entry;
      historyChanged = true;
      return { ...entry, playlist: updated };
    });

    if (nextPlaylist === tab.playlist && !historyChanged) {
      return tab;
    }

    anyChanged = true;
    return {
      ...tab,
      playlist: nextPlaylist,
      navigationHistory: tab.navigationHistory
        ? {
            back: nextBack ?? tab.navigationHistory.back,
            forward: nextForward ?? tab.navigationHistory.forward,
          }
        : undefined,
    };
  });

  return anyChanged ? nextTabs : tabs;
}

async function placeMiniPlayerAtBottomCenter(miniWin: WebviewWindow) {
  const savedPosition = getSavedMiniPlayerPosition();
  if (savedPosition) {
    await miniWin.setPosition(new PhysicalPosition(savedPosition.x, savedPosition.y));
    return;
  }

  const monitor = await currentMonitor()
    ?? await primaryMonitor()
    ?? (await availableMonitors())[0];
  if (!monitor) return;

  const size = await miniWin.outerSize();
  const x = monitor.position.x + Math.round((monitor.size.width - size.width) / 2);
  const y = monitor.position.y + monitor.size.height - size.height - MINI_PLAYER_BOTTOM_MARGIN;

  await miniWin.setPosition(new PhysicalPosition(x, y));
  saveMiniPlayerPosition({ x, y });
}

function readLocalOnboardingComplete(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_COMPLETE_KEY) === "true";
  } catch {
    return false;
  }
}

function saveLocalOnboardingComplete(): void {
  try {
    localStorage.setItem(ONBOARDING_COMPLETE_KEY, "true");
  } catch {
    // Durable app settings are the source of truth.
  }
}

function clearLocalOnboardingComplete(): void {
  try {
    localStorage.removeItem(ONBOARDING_COMPLETE_KEY);
  } catch {
    // Durable app settings are the source of truth.
  }
}

async function hasStoredYoutubeSession(): Promise<boolean> {
  // The cookie is the session. This used to also consult an OAuth credential, which nothing in
  // the app has ever written — a branch that could only ever be false, dressed as a second way
  // of being signed in.
  const cookie = await Promise.allSettled([invoke<string | null>("load_youtube_music_cookie")]);
  return cookie[0].status === "fulfilled" && cookie[0].value !== null;
}

function isTextEntry(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null;
}

export default function App() {
  useDisableContextMenu();
  const libraryState = useLibraryState();
  /*
   * Only the three fields the root actually reads. Selecting the whole state here made the
   * application's largest component a subscriber to every field of it, including volume —
   * which commits on every pointer move of the slider. Narrowing it is also self-enforcing:
   * reading a field that is not selected is a type error rather than stale data.
   */
  const playerState = usePlayerSelector(
    (state) => ({
      currentTrack: state.currentTrack,
      status: state.status,
      error: state.error,
    }),
    shallowEqual,
  );
  /* Resolved once at startup. Null in every case except the first launch after an update —
     see resolveReleaseNoteVersion, which records silently for all the others. */
  const [releaseNoteVersion, setReleaseNoteVersion] = useState<string | null>(null);
  const playerUIState = usePlayerUIState();
  const miniPlayerEnabled = useMiniPlayerEnabled();
  const miniPlayerWindowLive = useMiniPlayerWindowLive();
  const keyboardShortcuts = useKeyboardShortcuts();
  const lastFmHidden = useLastFmHidden();
  const lastFmScrobblingEnabled = useLastFmScrobblingEnabled() && !lastFmHidden;
  // The stylesheet kills CSS animation via !important; this is the JS half. Motion writes
  // inline styles, so no stylesheet can reach it — and its own `useReducedMotion` reads the
  // OS media query alone, which is why this is the app's hook and not that one.
  const reduceMotion = useReduceMotion();

  // The window is transparent so the app root can round its own corners. When the window
  // is maximised or fullscreen those corners would expose the desktop, so drop the radius.
  useEffect(() => {
    const appWindow = getCurrentWindow();
    let disposed = false;

    const syncWindowRadius = async () => {
      try {
        const [maximized, fullscreen] = await Promise.all([
          appWindow.isMaximized(),
          appWindow.isFullscreen(),
        ]);
        if (disposed) return;
        document.documentElement.toggleAttribute(
          "data-window-maximized",
          maximized || fullscreen,
        );
      } catch (error) {
        logInternalWarn("App.syncWindowRadius failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    void syncWindowRadius();
    const unlistenResized = appWindow.onResized(() => void syncWindowRadius());

    return () => {
      disposed = true;
      void unlistenResized.then((unlisten) => unlisten());
    };
  }, []);

  // Full-screen lyrics is real OS fullscreen, not just a wider layout — the whole point is
  // the window chrome getting out of the way too.
  useEffect(() => {
    void getCurrentWindow()
      .setFullscreen(playerUIState.isLyricsFullscreen)
      .catch((error) => {
        logInternalWarn("App.syncLyricsFullscreen failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [playerUIState.isLyricsFullscreen]);

  const [tabs, setTabs] = useState<Tab[]>(
    () => restoredSession?.tabs.map(stripNavigationHistory) ?? [{ id: "1", view: "home" }],
  );
  const [activeTabId, setActiveTabId] = useState(
    () => restoredSession?.activeTabId ?? "1",
  );
  const [nextTabId, setNextTabId] = useState(
    () => restoredSession?.nextTabId ?? 2,
  );
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  /*
   * The sidebar is a fixed icon rail. 72px sits below the Sidebar's own text-hide threshold,
   * so every row renders as artwork only and explains itself through a tooltip on hover.
   * Still state rather than a constant because TitleBar aligns its home button to this width.
   */
  const [sidebarWidth, setSidebarWidth] = useState(62);
  const [queuePanelWidth, setQueuePanelWidth] = useState(340);
  const isQueuePanelCollapsed = useQueuePanelCollapsed();
  const nativeWindowControls = useNativeWindowControls();
  const windowOutline = useWindowOutline();
  const [loadingScreenState, setLoadingScreenState] = useState<"visible" | "leaving" | "hidden">("visible");
  const [onboardingComplete, setOnboardingComplete] = useState<boolean | null>(() =>
    readLocalOnboardingComplete() ? true : null
  );
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep | null>(null);
  const [onboardingFirstTabId, setOnboardingFirstTabId] = useState(activeTabId);
  const [onboardingSecondTabId, setOnboardingSecondTabId] = useState<string | null>(null);
  const [, setOnboardingSearchQuery] = useState("");
  const [showOnboardingComplete, setShowOnboardingComplete] = useState(false);
  const [showKeychainNotice, setShowKeychainNotice] = useState(
    () => isMacOS && localStorage.getItem(KEYCHAIN_NOTICE_COMPLETE_KEY) !== "true"
  );
  const [showOnboardingWelcome, setShowOnboardingWelcome] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void hydratePlaybackSettings().then((settings) => {
      if (cancelled) return;
      tabManager.applyPlaybackSettings(settings);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let cancelled = false;

    void persistMainWindowGeometry().then((unlisten) => {
      if (cancelled) {
        unlisten();
        return;
      }
      cleanup = unlisten;
    });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(null);
  const [isExpandedPlayerBar,setIsExpandedPlayerBar]=  useState(false)
  const dismissAvailableUpdate = useCallback(() => {
    setAvailableUpdate(null);
  }, []);
  const loadingScreenDismissedRef = useRef(false);
  const loadingScreenStartedAtRef = useRef(performance.now());
  const miniPlayerEnabledRef = useRef(miniPlayerEnabled);
  const miniPlayerRestoreSuppressUntilRef = useRef(0);
  const mainWindowDragSuppressUntilRef = useRef(0);
  const lastErrorAlertRef = useRef<string | null>(null);
  const sessionStateRef = useRef({ tabs, activeTabId, nextTabId });
  const sessionPersistenceDisabledRef = useRef(false);
  const sleepRecoveryLastTickRef = useRef(Date.now());
  const sleepRecoveryReloadingRef = useRef(false);
  sessionStateRef.current = { tabs, activeTabId, nextTabId };
  miniPlayerEnabledRef.current = miniPlayerEnabled;
  const persistAppSession = useCallback(() => {
    if (sessionPersistenceDisabledRef.current) return;
    const current = sessionStateRef.current;
    saveAppSession({
      version: 1,
      tabs: current.tabs.map((tab) => ({
        ...stripNavigationHistory(tab),
        searchLoading: false,
      })),
      activeTabId: current.activeTabId,
      nextTabId: current.nextTabId,
      player: tabManager.exportSession(),
    });
  }, []);

  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const isQueuePanelOpen = activeTab?.isQueueOpen ?? false;
  const canNavigateBack = (activeTab?.navigationHistory?.back.length ?? 0) > 0;
  const canNavigateForward = (activeTab?.navigationHistory?.forward.length ?? 0) > 0;

  const dismissLoadingScreen = useCallback(() => {
    if (loadingScreenDismissedRef.current) return;

    loadingScreenDismissedRef.current = true;
    setLoadingScreenState("leaving");
    window.setTimeout(() => {
      setLoadingScreenState("hidden");
    }, LOADING_SCREEN_FADE_MS);
  }, []);

  const markOnboardingComplete = useCallback((showCompleteToast: boolean) => {
    saveLocalOnboardingComplete();
    setOnboardingComplete(true);
    setOnboardingStep(null);
    setShowOnboardingWelcome(false);
    if (showCompleteToast) setShowOnboardingComplete(true);
    void setAppSetting(ONBOARDING_COMPLETE_SETTING_KEY, true);
  }, []);

  useEffect(() => {
    if (showKeychainNotice) return;

    let active = true;

    const loadOnboardingCompletion = async () => {
      if (readLocalOnboardingComplete()) {
        markOnboardingComplete(false);
        return;
      }

      const storedComplete = await getAppSetting<boolean>(ONBOARDING_COMPLETE_SETTING_KEY);
      if (!active) return;

      if (storedComplete === true) {
        markOnboardingComplete(false);
        return;
      }

      if (await hasStoredYoutubeSession()) {
        if (!active) return;
        markOnboardingComplete(false);
        return;
      }

      if (!active) return;
      setOnboardingComplete(false);
      setOnboardingStep("open-search");
      setShowOnboardingWelcome(true);
    };

    void loadOnboardingCompletion();
    return () => {
      active = false;
    };
  }, [markOnboardingComplete, showKeychainNotice]);

  const navigateTab = useCallback((tabId: string, nextState: TabViewState) => {
    setTabs((prevTabs) =>
      prevTabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const currentState = getNavigationState(tab);
        if (!currentState) return applyNavigationState(tab, nextState);

        const nextTab = applyNavigationState(tab, nextState);
        if (getNavigationKey(currentState) === getNavigationKey(nextState)) {
          return nextTab;
        }

        return {
          ...nextTab,
          navigationHistory: {
            back: pushNavigationState(tab.navigationHistory?.back ?? [], currentState),
            forward: [],
          },
        };
      })
    );
  }, []);

  const updateSearchTab = useCallback((tabId: string, query: string, nextState: TabViewState) => {
    setTabs((prevTabs) =>
      prevTabs.map((tab) => {
        if (tab.id !== tabId) return tab;

        const updateHistoryState = (state: TabViewState) =>
          state.view === "search" && state.searchQuery === query
            ? nextState
            : state;
        const navigationHistory = tab.navigationHistory
          ? {
              back: tab.navigationHistory.back.map(updateHistoryState),
              forward: tab.navigationHistory.forward.map(updateHistoryState),
            }
          : undefined;

        if (tab.searchQuery !== query) {
          return {
            ...tab,
            navigationHistory,
          };
        }

        return {
          ...applyNavigationState(tab, nextState),
          navigationHistory,
        };
      })
    );
  }, []);

  const handleNavigateBack = useCallback(() => {
    playerUIStore.setLyricsOpen(false);
    setTabs((prevTabs) =>
      prevTabs.map((tab) => {
        if (tab.id !== activeTabId) return tab;

        const currentState = getNavigationState(tab);
        const back = tab.navigationHistory?.back ?? [];
        if (!currentState || back.length === 0) return tab;

        const previousState = back[back.length - 1];
        const nextTab = applyNavigationState(tab, previousState);
        return {
          ...nextTab,
          navigationHistory: {
            back: back.slice(0, -1),
            forward: [currentState, ...(tab.navigationHistory?.forward ?? [])],
          },
        };
      })
    );
  }, [activeTabId]);

  const handleNavigateForward = useCallback(() => {
    playerUIStore.setLyricsOpen(false);
    setTabs((prevTabs) =>
      prevTabs.map((tab) => {
        if (tab.id !== activeTabId) return tab;

        const currentState = getNavigationState(tab);
        const forward = tab.navigationHistory?.forward ?? [];
        if (!currentState || forward.length === 0) return tab;

        const nextState = forward[0];
        const nextTab = applyNavigationState(tab, nextState);
        return {
          ...nextTab,
          navigationHistory: {
            back: pushNavigationState(tab.navigationHistory?.back ?? [], currentState),
            forward: forward.slice(1),
          },
        };
      })
    );
  }, [activeTabId]);

  const setIsQueuePanelOpen = useCallback(
    (open: boolean) => {
      setTabs((prevTabs) =>
        prevTabs.map((tab) =>
          tab.id === activeTabId
            ? { ...tab, isQueueOpen: open }
            : tab
        )
      );
    },
    [activeTabId],
  );

  useMediaSession(playerState, playerController);

  useEffect(() => {
    let cancelled = false;
    void resolveReleaseNoteVersion().then((version) => {
      if (!cancelled) setReleaseNoteVersion(version);
    });
    return () => {
      cancelled = true;
    };
  }, []);


  useEffect(() => {
    const syncLastFm = () => {
      LastFmService.updatePlayback({
        track: playerState.currentTrack,
        status: playerState.status,
        currentTime: playerController.getCurrentTime(),
        duration: playerController.getDuration(),
        enabled: lastFmScrobblingEnabled,
      });
    };

    /*
     * The single call is the one that matters on every other status: it is what tells the
     * scrobbler a track was paused, changed or stopped. The interval exists only to watch a
     * playing track cross its scrobble threshold, so it has nothing to do while the position
     * is not moving — and it was running once a second for the whole session regardless, with
     * scrobbling switched off, with nothing loaded, engine reads and all.
     */
    syncLastFm();
    if (!lastFmScrobblingEnabled || playerState.status !== "playing") return;

    const intervalId = window.setInterval(syncLastFm, 1000);
    return () => window.clearInterval(intervalId);
  }, [
    lastFmScrobblingEnabled,
    playerState.currentTrack,
    playerState.status,
  ]);

  const activeViewKey = [
    activeTabId,
    activeTab?.view,
    activeTab?.album?.id,
    activeTab?.artist?.id,
    activeTab?.playlist?.id,
    activeTab?.searchQuery,
  ].filter(Boolean).join(":");

  const handleNavigateHome = () => {
    playerUIStore.setLyricsOpen(false);
    navigateTab(activeTabId, {
      title: activeTab?.title,
      view: "home",
    });
  };

  useEffect(() => {
    if (showKeychainNotice) return;
    void libraryController.initialize();
  }, [showKeychainNotice]);

  useEffect(() => {
    if (libraryState.status !== "error" || !libraryState.error) return;
    const message = `YouTube Music sign-in or library sync failed:\n\n${libraryState.error}`;
    if (lastErrorAlertRef.current === message) return;
    lastErrorAlertRef.current = message;
    window.alert(message);
  }, [libraryState.error, libraryState.status]);

  useEffect(() => {
    if (playerState.status !== "error" || !playerState.error) return;
    const message = `Playback failed:\n\n${playerState.error}`;
    if (lastErrorAlertRef.current === message) return;
    lastErrorAlertRef.current = message;
    window.alert(message);
  }, [playerState.error, playerState.status]);

  useEffect(() => {
    if (showKeychainNotice) return;

    const elapsed = performance.now() - loadingScreenStartedAtRef.current;
    const remainingMaximum = Math.max(0, LOADING_SCREEN_MAX_MS - LOADING_SCREEN_FADE_MS - elapsed);
    const maxTimer = window.setTimeout(dismissLoadingScreen, remainingMaximum);

    return () => {
      window.clearTimeout(maxTimer);
    };
  }, [dismissLoadingScreen, showKeychainNotice]);

  useEffect(() => {
    if (showKeychainNotice) {
      loadingScreenDismissedRef.current = true;
      setLoadingScreenState("hidden");
      return;
    }

    const hasRenderableLibrary = Boolean(libraryState.library);
    if (
      !hasRenderableLibrary
      && (libraryState.status === "restoring" || libraryState.status === "loading")
    ) {
      return;
    }

    let cancelled = false;
    let fadeTimer: number | undefined;

    const finishStartup = async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (cancelled || loadingScreenDismissedRef.current) return;

      const elapsed = performance.now() - loadingScreenStartedAtRef.current;
      const remainingMinimum = Math.max(0, LOADING_SCREEN_MIN_MS - elapsed);
      fadeTimer = window.setTimeout(() => {
        if (cancelled || loadingScreenDismissedRef.current) return;

        dismissLoadingScreen();
      }, remainingMinimum);
    };

    void finishStartup();
    return () => {
      cancelled = true;
      if (fadeTimer !== undefined) window.clearTimeout(fadeTimer);
    };
  }, [dismissLoadingScreen, libraryState.library, libraryState.status, showKeychainNotice]);

  /*
   * A heartbeat, not the primary persistence path.
   *
   * Every change to the tabs or the player session is already written by the effect below, and
   * `beforeunload` catches a clean exit. All this adds is `positionSec` freshness for a restore
   * after a crash or a kill — so it ran every second, rebuilding every tab's full queue and
   * history into a multi-megabyte object graph, stringifying it and writing it synchronously,
   * for a field that only has to be roughly right.
   *
   * At five seconds a hard kill costs at most five seconds of playback position.
   */
  useEffect(() => {
    /*
     * Only while playing. The one field this heartbeat exists to keep fresh is `positionSec`,
     * and a paused or idle player's position does not move — so on a machine sitting on the
     * home page it was rebuilding and stringifying every tab's queue and history, on a timer,
     * to write back a number that was already correct. The effect below still persists on
     * every real change, and the teardown here still writes on the way out.
     */
    const intervalId = playerState.status === "playing"
      ? window.setInterval(persistAppSession, SESSION_HEARTBEAT_MS)
      : 0;
    window.addEventListener("beforeunload", persistAppSession);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("beforeunload", persistAppSession);
      persistAppSession();
    };
  }, [persistAppSession, playerState.status]);

  useEffect(() => {
    persistAppSession();
  }, [activeTabId, nextTabId, persistAppSession, tabs]);

  // Subscribed outside render: as a hook this re-rendered the whole app and stringified every
  // tab's queue on each player emit, a volume drag included.
  useEffect(() => {
    let timer = 0;
    const unsubscribe = tabManager.subscribe(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(persistAppSession, SESSION_PERSIST_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [persistAppSession]);

  useEffect(() => {
    const unlistenPromise = listen("main-window-recovery-reload", persistAppSession);
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, [persistAppSession]);

  useEffect(() => {
    sleepRecoveryLastTickRef.current = Date.now();

    const resetSleepTimerOnVisible = () => {
      if (document.visibilityState === "visible") {
        sleepRecoveryLastTickRef.current = Date.now();
      }
    };
    document.addEventListener("visibilitychange", resetSleepTimerOnVisible);

    const intervalId = window.setInterval(() => {
      const now = Date.now();
      const elapsed = now - sleepRecoveryLastTickRef.current;
      sleepRecoveryLastTickRef.current = now;

      if (
        elapsed < SLEEP_RECOVERY_TIMER_INTERVAL_MS + SLEEP_RECOVERY_TIMER_DRIFT_MS
        || document.visibilityState === "hidden"
        || sleepRecoveryReloadingRef.current
      ) {
        return;
      }

      sleepRecoveryReloadingRef.current = true;
      persistAppSession();
      window.location.reload();
    }, SLEEP_RECOVERY_TIMER_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", resetSleepTimerOnVisible);
    };
  }, [persistAppSession]);

  const handleDeleteAllAppData = useCallback(async () => {
    sessionPersistenceDisabledRef.current = true;
    playerUIStore.setLyricsOpen(false);
    setIsSearchOpen(false);
    setAvailableUpdate(null);
    setOnboardingComplete(null);
    setOnboardingStep(null);
    setShowOnboardingComplete(false);
    setShowOnboardingWelcome(false);

    tabManager.reset("1");
    setTabs([{ id: "1", view: "home" }]);
    setActiveTabId("1");
    setNextTabId(2);
    setSidebarWidth(240);
    setQueuePanelWidth(340);
    clearAppSession();

    const results = await Promise.allSettled([
      setAutostartEnabled(false),
      libraryController.signOut(),
      clearCache(),
      clearAppSettings(),
    ]);

    try {
      localStorage.clear();
    } catch {
      clearLocalOnboardingComplete();
      clearAppSession();
    }

    const failed = results.find((result) => result.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
  }, []);

  useEffect(() => {
    const tabId = tabManager.getActivePlayerId();
    if (!tabId) return;

    setTabs((prevTabs) =>
      prevTabs.map((tab) =>
        tab.id === tabId && tab.view !== "settings"
          ? { ...tab, title: playerState.currentTrack?.title }
          : tab
      )
    );
  }, [playerState.currentTrack, playerState.status]);

  useEffect(() => {
    if (!playerState.currentTrack && playerUIState.isLyricsOpen) {
      playerUIStore.setLyricsOpen(false);
    }
  }, [playerState.currentTrack, playerUIState.isLyricsOpen]);

  useEffect(() => {
    setTabs((prevTabs) => reconcileTabsWithLibrary(prevTabs, libraryState.library));
  }, [libraryState.library]);

  useEffect(() => subscribeCacheInvalidation((event) => {
    if (
      event.scope.type === "all"
      || event.scope.type === "account"
      || event.scope.type === "library"
      || event.scope.type === "liked-songs"
      || event.scope.type === "playlist"
    ) {
      setTabs((prevTabs) =>
        reconcileTabsWithLibrary(prevTabs, libraryController.getState().library),
      );
    }
  }), []);

  const handleNavigateAlbum = (album: Album) => {
    playerUIStore.setLyricsOpen(false);
    navigateTab(activeTabId, {
      title: activeTab?.title,
      view: "album",
      album,
    });
  };

  /**
   * Opens the album a track belongs to.
   *
   * `Track.album` is a name with no id, so there is nothing to navigate to directly — the album
   * has to be looked up. The top album result for "<album> <artist>" is the right one in
   * practice; when nothing matches, the search page is a more useful landing place than an
   * error, since the query is already the thing the listener asked about.
   */
  const handleNavigateAlbumForTrack = async (track: Track) => {
    /*
     * The linked id, whenever the row carried one.
     *
     * Searching for "<album> <artist>" and taking the first hit is a guess, and it guesses
     * wrong on compilations, remasters and singles that share a title. The id names the album
     * outright — the header fills itself in once the page loads, the same way a pasted album
     * link is handled.
     */
    if (track.albumId) {
      handleNavigateAlbum({
        id: track.albumId,
        title: track.album ?? "Album",
        artist: track.artist ?? "",
        artworkUrl: track.artworkUrl,
      });
      return;
    }

    const query = [track.album, track.artist].filter(Boolean).join(" ").trim();
    if (!query) return;

    try {
      const results = await searchController.search(query);
      const album = results?.albums?.[0];
      if (album) {
        handleNavigateAlbum(album);
        return;
      }
    } catch (error) {
      logInternalWarn("App.handleNavigateAlbumForTrack failed", {
        trackId: track.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    handleSearch(query, false);
  };

  const handleNavigateArtist = (artist: Artist, openInNewTab = false) => {
    playerUIStore.setLyricsOpen(false);
    if (!artist.id) {
      const fallbackToSearch = () => handleSearch(artist.name, openInNewTab);
      void searchController.search(artist.name)
        .then((results) => {
          const normalizedName = artist.name.trim().toLocaleLowerCase();
          const resolved = results.artists.find(
            (candidate) => candidate.name.trim().toLocaleLowerCase() === normalizedName,
          ) ?? results.artists.find((candidate) => {
            const candidateName = candidate.name.trim().toLocaleLowerCase();
            return candidateName.includes(normalizedName)
              || normalizedName.includes(candidateName);
          }) ?? results.artists[0];

          if (resolved) {
            handleNavigateArtist(resolved, openInNewTab);
            return;
          }

          fallbackToSearch();
        })
        .catch(fallbackToSearch);
      return;
    }
    if (openInNewTab) {
      const newId = nextTabId.toString();
      tabManager.createTab(newId);
      void tabManager.setActive(newId);
      setTabs((prevTabs) => [
        ...prevTabs,
        { id: newId, view: "artist", artist, title: artist.name },
      ]);
      setActiveTabId(newId);
      setNextTabId((currentId) => currentId + 1);
      return;
    }

    navigateTab(activeTabId, {
      view: "artist",
      artist,
      title: artist.name,
    });
  };

  /*
   * Memoized because `PlayerBar` hangs its whole connectivity chain off this identity:
   * `updateConnectionState` → `checkConnection` → the effect that calls it on mount. A fresh
   * function each render re-ran that effect on every render, firing a live connectivity probe
   * each time — several per track change.
   */
  const handleConnectionRestored = useCallback(async () => {
    await libraryController.recoverConnection();
  }, []);

  const handleNavigatePlaylist = (playlist: Playlist) => {
    playerUIStore.setLyricsOpen(false);
    navigateTab(activeTabId, {
      title: activeTab?.title,
      view: "playlist",
      playlist,
    });
  };

  const handleNavigateRelated = (track: Track) => {
    playerUIStore.setLyricsOpen(false);
    navigateTab(activeTabId, {
      title: `Related to ${track.title}`,
      view: "related",
      relatedTrack: track,
    });
  };

  const createTab = () => {
    playerUIStore.setLyricsOpen(false);
    const newId = nextTabId.toString();
    tabManager.createTab(newId);
    void tabManager.setActive(newId);
    setTabs((prevTabs) => [
      ...prevTabs,
      { id: newId, view: "home" },
    ]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
    if (onboardingStep === "new-tab") {
      setOnboardingSecondTabId(newId);
      setOnboardingSearchQuery("");
      setOnboardingStep("type-second");
      setIsSearchOpen(true);
    }
  };

  const handleCreateTab = () => createTab();

  const handleSignIn = async () => {
    if (!(await libraryController.signIn())) return;

    playerUIStore.setLyricsOpen(false);
    const newId = nextTabId.toString();
    tabManager.createTab(newId);
    await tabManager.setActive(newId);
    setTabs((prevTabs) => [
      ...prevTabs,
      { id: newId, view: "home" },
    ]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
  };

  /**
   * Opens a pasted YouTube link instead of searching for its text.
   *
   * Searching for a URL returns nothing useful, so a link in the search box is treated as a
   * request to go there. Anything that fails to resolve falls through to an ordinary search,
   * which is the behaviour without this.
   */
  const handleOpenLink = async (url: string, openInNewTab: boolean): Promise<boolean> => {
    let resolved: Awaited<ReturnType<typeof libraryController.resolveLink>> = null;
    try {
      resolved = await libraryController.resolveLink(url);
    } catch {
      return false;
    }
    if (!resolved) return false;

    playerUIStore.setLyricsOpen(false);
    if (resolved.kind === "track") {
      await playerController.playTrackById(resolved.id);
      return true;
    }

    if (resolved.kind === "artist") {
      const page = await libraryController.getArtist(resolved.id);
      handleNavigateArtist(page.artist, openInNewTab);
      return true;
    }

    if (resolved.kind === "album") {
      /*
       * The link carries an id and nothing else, so the header would read "Album" until the
       * page loaded. Fetching the tracks first — a request the album view then serves from
       * cache — supplies a real title and cover from the first row.
       */
      const stub: Album = { id: resolved.id, title: "Album", artist: "" };
      const tracks = await libraryController.getAlbumTracks(stub).catch(() => [] as Track[]);
      handleNavigateAlbum({
        ...stub,
        title: tracks[0]?.album ?? stub.title,
        artist: tracks[0]?.artist ?? "",
        artworkUrl: tracks[0]?.artworkUrl,
      });
      return true;
    }

    // ponytail: a playlist link has no title until its page loads, and the tracks do not
    // carry one. Fetch the playlist header here if the placeholder ever becomes a complaint.
    const saved = libraryController.getState().library?.playlists.find(
      (item) => item.id.replace(/^VL/, "") === resolved.id.replace(/^VL/, ""),
    );
    handleNavigatePlaylist(saved ?? {
      id: resolved.id,
      title: "Playlist",
      owner: "",
    });
    return true;
  };

  const handleSearch = (query: string, openInNewTab: boolean) => {
    playerUIStore.setLyricsOpen(false);

    if (looksLikeYouTubeLink(query)) {
      void handleOpenLink(query, openInNewTab).then((opened) => {
        // Not a link Zuno can open after all — fall back to searching for the text, so a
        // paste that resolves to nothing still does something.
        if (!opened) runSearch(query, openInNewTab);
      });
      return;
    }

    runSearch(query, openInNewTab);
  };

  const runSearch = (query: string, openInNewTab: boolean) => {
    let targetTabId = activeTabId;

    if (openInNewTab) {
      targetTabId = nextTabId.toString();
      tabManager.createTab(targetTabId);
      void tabManager.setActive(targetTabId);
      setTabs((prevTabs) => [
        ...prevTabs,
        {
          id: targetTabId,
          view: "search",
          title: query,
          searchQuery: query,
          searchResults: [],
          mixedSearchResults: { artists: [], tracks: [], albums: [], playlists: [] },
          searchLoading: true,
        },
      ]);
      setActiveTabId(targetTabId);
      setNextTabId((currentId) => currentId + 1);
    } else {
      navigateTab(targetTabId, {
        view: "search",
        title: query,
        searchQuery: query,
        searchResults: [],
        mixedSearchResults: { artists: [], tracks: [], albums: [], playlists: [] },
        searchLoading: true,
      });
    }

    const searchTabId = targetTabId;
    if (onboardingStep === "type-first") setOnboardingStep("play-first");
    if (onboardingStep === "type-second") setOnboardingStep("play-second");
    const applySearchResults = (results: SearchResults) => {
      updateSearchTab(searchTabId, query, {
        view: "search",
        title: query,
        searchQuery: query,
        searchResults: results.tracks,
        mixedSearchResults: results,
        searchLoading: false,
      });
    };

    void searchController.search(query, applySearchResults)
      .then(applySearchResults)
      .catch(() => {
        updateSearchTab(searchTabId, query, {
          view: "search",
          title: query,
          searchQuery: query,
          searchResults: [],
          mixedSearchResults: { artists: [], tracks: [], albums: [], playlists: [] },
          searchLoading: false,
        });
      });
  };

  const handleOpenSettings = () => {
    playerUIStore.setLyricsOpen(false);
    const settingsTab = tabs.find((tab) => tab.view === "settings");
    if (settingsTab) {
      setActiveTabId(settingsTab.id);
      return;
    }

    const newId = nextTabId.toString();
    setTabs((prevTabs) => [
      ...prevTabs,
      { id: newId, view: "settings" },
    ]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
  };

  /* Reuses an open History tab the way Settings does — it is a single destination, not
     something you want three copies of. */
  const handleOpenHistory = () => {
    playerUIStore.setLyricsOpen(false);
    const historyTab = tabs.find((tab) => tab.view === "history");
    if (historyTab) {
      setActiveTabId(historyTab.id);
      return;
    }

    const newId = nextTabId.toString();
    setTabs((prevTabs) => [...prevTabs, { id: newId, view: "history", title: "History" }]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
  };

  const handleOpenLibrary = () => {
    playerUIStore.setLyricsOpen(false);
    const libraryTab = tabs.find((tab) => tab.view === "library");
    if (libraryTab) {
      setActiveTabId(libraryTab.id);
      return;
    }

    const newId = nextTabId.toString();
    setTabs((prevTabs) => [...prevTabs, { id: newId, view: "library", title: "Library" }]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
  };

  const handleOpenBrowse = (browseTab?: string) => {
    playerUIStore.setLyricsOpen(false);
    const existing = tabs.find((tab) => tab.view === "browse");
    if (existing) {
      // Reusing the tab must still honour the requested section, or "Downloads" would land
      // on whatever the Browse tab happened to be showing.
      if (browseTab && existing.browseTab !== browseTab) {
        setTabs((prevTabs) =>
          prevTabs.map((tab) => (tab.id === existing.id ? { ...tab, browseTab } : tab)));
      }
      setActiveTabId(existing.id);
      return;
    }

    const newId = nextTabId.toString();
    setTabs((prevTabs) => [
      ...prevTabs,
      { id: newId, view: "browse", title: "Browse", browseTab },
    ]);
    setActiveTabId(newId);
    setNextTabId((currentId) => currentId + 1);
  };

  const handleCloseTab = (tabId: string) => {
    playerUIStore.setLyricsOpen(false);
    if (tabs.length === 1) return;
    // Settings/Library/History/Browse tabs never get a tabManager entry, so `tabs.length` above
    // can be >1 while this is still the last actual music tab — block that too, or TabManager
    // is left with zero tabs and every playback control throws "No active music tab."
    if (tabManager.isOnlyTab(tabId)) return;

    const closedTab = tabs.find((tab) => tab.id === tabId);
    if (!closedTab) return;

    const newTabs = tabs.filter((tab) => tab.id !== tabId);

    const closedIndex = tabs.findIndex((tab) => tab.id === tabId);
    const replacementMusicTab =
      tabs
        .slice(0, closedIndex)
        .reverse()
        .find((tab) => tab.id !== tabId && tab.view !== "settings") ??
      tabs
        .slice(closedIndex + 1)
        .find((tab) => tab.view !== "settings");

    if (closedTab.view !== "settings" && tabManager.getActiveId() === tabId) {
      if (replacementMusicTab) {
        void tabManager.setActive(replacementMusicTab.id);
      }
    }

    if (activeTabId === tabId) {
      const playingTabId = tabManager.getActiveId();
      const playingTab = newTabs.find((tab) => tab.id === playingTabId);

      if (closedTab.view === "settings" && playingTab) {
        setActiveTabId(playingTab.id);
      } else {
        const nextTab = replacementMusicTab ?? newTabs[Math.max(0, closedIndex - 1)];
        if (nextTab.view !== "settings" && tabManager.getActiveId() !== nextTab.id) {
          void tabManager.setActive(nextTab.id);
        }
        setActiveTabId(nextTab.id);
      }
    }

    if (closedTab.view !== "settings") {
      tabManager.removeTab(tabId);
    }
    setTabs(newTabs);
  };

  const handleSwitchTab = (tabId: string) => {
    playerUIStore.setLyricsOpen(false);
    const tab = tabs.find((item) => item.id === tabId);
    if (tab?.view !== "settings") {
      void tabManager.setActive(tabId);
    }
    setActiveTabId(tabId);
    if (onboardingStep === "switch-back" && tabId === onboardingFirstTabId) {
      markOnboardingComplete(true);
    }
  };

  const finishOnboarding = () => {
    markOnboardingComplete(false);
  };

  /*
   * Skipping advances the tour without performing the step.
   *
   * Deliberately not "do it for them": creating the tab or playing the track on their behalf
   * would make Skip an action button, and someone skipping a step is saying they do not want
   * that thing to happen. Later steps may then have nothing to point at, which is fine — they
   * are skippable too, and the last one finishes the tour.
   */
  const skipOnboardingStep = () => {
    if (!onboardingStep) return;
    const next = nextOnboardingStep(onboardingStep);
    if (next) setOnboardingStep(next);
    else markOnboardingComplete(true);
  };

  const backOnboardingStep = () => {
    if (!onboardingStep) return;
    const previous = previousOnboardingStep(onboardingStep);
    if (previous) setOnboardingStep(previous);
  };

  const handlePlaySearchTrack = async (track: Track) => {
    const stepAtStart = onboardingStep;
    const tabAtStart = activeTabId;
    const started = await playerController.playTrackById(track.id, [track], true);
    if (!started) return;

    if (
      (stepAtStart === "type-first" || stepAtStart === "play-first")
      && tabAtStart === onboardingFirstTabId
    ) {
      setOnboardingStep("new-tab");
      setIsSearchOpen(false);
    }
    if (
      (stepAtStart === "type-second" || stepAtStart === "play-second")
      && tabAtStart === onboardingSecondTabId
    ) {
      setOnboardingStep("switch-back");
      setIsSearchOpen(false);
    }
  };

  const handlePlaySearchResult = async (track: Track) => {
    const stepAtStart = onboardingStep;
    const tabAtStart = activeTabId;
    const started = await playerController.playTrackById(track.id, [track], true);
    if (!started) return;

    if (stepAtStart === "play-first" && tabAtStart === onboardingFirstTabId) {
      setOnboardingStep("new-tab");
    }
    if (stepAtStart === "play-second" && tabAtStart === onboardingSecondTabId) {
      setOnboardingStep("switch-back");
    }
  };

  const dismissSearch = () => {
    setIsSearchOpen(false);
    if (
      onboardingStep === "type-first"
      || onboardingStep === "play-first"
      || onboardingStep === "type-second"
      || onboardingStep === "play-second"
    ) {
      setOnboardingSearchQuery("");
      setOnboardingStep("open-search");
    }
  };

  const restartOnboarding = () => {
    const firstMusicTab = tabs.find((tab) => tab.view !== "settings");
    if (!firstMusicTab) return;
    clearLocalOnboardingComplete();
    setOnboardingComplete(false);
    setOnboardingFirstTabId(firstMusicTab.id);
    setOnboardingSecondTabId(null);
    setOnboardingSearchQuery("");
    setOnboardingStep("open-search");
    setShowOnboardingWelcome(false);
    void removeAppSetting(ONBOARDING_COMPLETE_SETTING_KEY);
    handleSwitchTab(firstMusicTab.id);
  };

  useEffect(() => {
    if (onboardingStep === "open-search" && isSearchOpen) {
      setOnboardingSearchQuery("");
      setOnboardingStep(
        onboardingSecondTabId && activeTabId === onboardingSecondTabId
          ? "type-second"
          : "type-first"
      );
    }
  }, [activeTabId, isSearchOpen, onboardingSecondTabId, onboardingStep]);

  useEffect(() => {
    if (!showOnboardingComplete) return;
    const timer = window.setTimeout(() => setShowOnboardingComplete(false), 3400);
    return () => window.clearTimeout(timer);
  }, [showOnboardingComplete]);

  useEffect(() => {
    if (!showOnboardingWelcome || loadingScreenState !== "hidden") return;
    const timer = window.setTimeout(() => setShowOnboardingWelcome(false), 2600);
    return () => window.clearTimeout(timer);
  }, [loadingScreenState, showOnboardingWelcome]);

  useEffect(() => {
    if (
      loadingScreenState !== "hidden"
      || showKeychainNotice
      || showOnboardingWelcome
    ) {
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      void checkForUpdates()
        .then((update) => {
          if (
            active
            && update
            && !isUpdateSnoozed(update.version)
          ) {
            setAvailableUpdate(update);
          }
        })
        .catch(() => {
          // Startup update checks should not interrupt the app.
        });
    }, 3000);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [loadingScreenState, showKeychainNotice, showOnboardingWelcome]);

  const handleToggleLyrics = () => {
    if (playerUIState.isLyricsOpen) {
      playerUIStore.setLyricsOpen(false);
      return;
    }

    const playbackTabId = tabManager.getPlaybackOwnerId();
    if (playbackTabId && playbackTabId !== activeTabId) {
      const playbackTab = tabs.find((tab) => tab.id === playbackTabId);
      if (playbackTab) {
        void tabManager.setActive(playbackTabId);
        setActiveTabId(playbackTabId);
      }
    }
    playerUIStore.setLyricsOpen(true);
  };

  const handleToggleQueue = () => {
    // Toggle asynchronously to avoid triggering synchronous store updates
    // during React commit phase which can cause "Maximum update depth".
    setTimeout(() => setIsQueuePanelOpen(!isQueuePanelOpen), 0);
  };

  const handleKeychainNoticeContinue = () => {
    localStorage.setItem(KEYCHAIN_NOTICE_COMPLETE_KEY, "true");
    setShowKeychainNotice(false);
  };

  const handleReorderTab = (
    draggedTabId: string,
    targetTabId: string,
    insertAfter: boolean,
  ) => {
    setTabs((currentTabs) => {
      const draggedIndex = currentTabs.findIndex((tab) => tab.id === draggedTabId);
      const targetIndex = currentTabs.findIndex((tab) => tab.id === targetTabId);
      if (draggedIndex < 0 || targetIndex < 0 || draggedIndex === targetIndex) {
        return currentTabs;
      }

      const nextTabs = [...currentTabs];
      const [draggedTab] = nextTabs.splice(draggedIndex, 1);
      const adjustedTargetIndex = nextTabs.findIndex((tab) => tab.id === targetTabId);
      nextTabs.splice(adjustedTargetIndex + (insertAfter ? 1 : 0), 0, draggedTab);
      return nextTabs;
    });
    // Persist immediately so tab order survives app restart
    window.setTimeout(persistAppSession, 0);
  };

  useEffect(() => {
    const preventTabFocusTraversal = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;

      event.preventDefault();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    };

    window.addEventListener("keydown", preventTabFocusTraversal);
    return () => window.removeEventListener("keydown", preventTabFocusTraversal);
  }, []);

  const handleMouseNavigation = useEffectEvent((event: MouseEvent) => {
    if (
      event.button !== MOUSE_BACK_BUTTON
      && event.button !== MOUSE_FORWARD_BUTTON
    ) {
      return;
    }
    if (isTextEntry(event.target)) return;

    if (event.button === MOUSE_BACK_BUTTON) {
      if (isSearchOpen && activeTab?.view !== "settings") {
        event.preventDefault();
        setIsSearchOpen(false);
        return;
      }
      if (canNavigateBack) {
        event.preventDefault();
        handleNavigateBack();
      }
      return;
    }

    if (canNavigateForward) {
      event.preventDefault();
      handleNavigateForward();
    }
  });

  useEffect(() => {
    const listener = (event: MouseEvent) => handleMouseNavigation(event);
    const preventAuxNavigation = (event: MouseEvent) => {
      if (event.button === MOUSE_BACK_BUTTON || event.button === MOUSE_FORWARD_BUTTON) {
        event.preventDefault();
      }
    };
    window.addEventListener("mousedown", listener);
    window.addEventListener("auxclick", preventAuxNavigation);
    return () => {
      window.removeEventListener("mousedown", listener);
      window.removeEventListener("auxclick", preventAuxNavigation);
    };
  }, []);

  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.repeat) return;
    if (event.defaultPrevented) return;
    const textEntry = isTextEntry(event.target);

    if (!textEntry) {
      const tabShortcutIndex = TAB_SHORTCUT_ACTIONS.findIndex((action) =>
        eventMatchesShortcut(event, keyboardShortcuts[action])
      );
      const tab = tabs[tabShortcutIndex];
      if (tabShortcutIndex >= 0 && tab) {
        event.preventDefault();
        handleSwitchTab(tab.id);
      }
      if (tabShortcutIndex >= 0) return;
    }

    if (textEntry) return;

    if (
      eventMatchesShortcut(event, keyboardShortcuts.search)
      && activeTab?.view !== "settings"
    ) {
      event.preventDefault();
      if (isSearchOpen) dismissSearch();
      else setIsSearchOpen(true);
      return;
    }

    if (eventMatchesShortcut(event, keyboardShortcuts.newTab)) {
      event.preventDefault();
      createTab();
      return;
    }

    if (eventMatchesShortcut(event, keyboardShortcuts.closeTab)) {
      event.preventDefault();
      handleCloseTab(activeTabId);
      return;
    }

    if (eventMatchesShortcut(event, keyboardShortcuts.navigateBack)) {
      if (isSearchOpen && activeTab?.view !== "settings") {
        event.preventDefault();
        setIsSearchOpen(false);
        return;
      }
      if (canNavigateBack) {
        event.preventDefault();
        handleNavigateBack();
      }
      return;
    }

    if (eventMatchesShortcut(event, keyboardShortcuts.navigateForward)) {
      if (canNavigateForward) {
        event.preventDefault();
        handleNavigateForward();
      }
      return;
    }

    if (
      eventMatchesShortcut(event, keyboardShortcuts.playPause)
      && playerState.currentTrack
      && playerState.status !== "loading"
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (event.target instanceof HTMLElement) {
        event.target.blur();
      }
      void playerController.togglePlayPause();
      return;
    }

    if (
      eventMatchesShortcut(event, keyboardShortcuts.mute)
      && playerState.currentTrack
      && playerState.status !== "loading"
    ) {
      event.preventDefault();
      void playerController.toggleMute();
      return;
    }

    if (
      eventMatchesShortcut(event, keyboardShortcuts.previousTrack)
      && playerState.currentTrack
      && playerState.status !== "loading"
    ) {
      event.preventDefault();
      void playerController.skipToPrevious();
      return;
    }

    if (
      eventMatchesShortcut(event, keyboardShortcuts.nextTrack)
      && playerState.currentTrack
      && playerState.status !== "loading"
    ) {
      event.preventDefault();
      void playerController.skipToNext();
    }
  });

  // An Effect Event reads the latest state, so the listener is bound once rather than re-bound on
  // every change to the dozen values it reads (and never runs a stale handler in between).
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleShortcut(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);


  const handlePlayerBarClick=()=>{
    setIsExpandedPlayerBar(!isExpandedPlayerBar)
  }



/*
 * The window exists only while it is on screen.
 *
 * It used to be created on mount and merely hidden on return, which left an idle WebView2
 * renderer resident for the whole session — ~32 MB, plus its share of the shared GPU process,
 * paid by everyone including the users who never background the app. Creation is deferred to
 * the moment it is shown and the window is destroyed when the main window comes back; only
 * destroying returns the memory.
 *
 * The cost is a cold webview start on each show. That is paid while the user is looking at
 * another application, which is the one moment it does not read as lag.
 */
useEffect(() => {
  if (miniPlayerEnabled) return;
  void destroyMiniPlayerWindow();
}, [miniPlayerEnabled]);


useEffect(() => {
  const setupListeners = async () => {
    /** Destroys rather than hides: a hidden webview keeps its whole renderer process alive. */
    const dismissMiniPlayer = () => destroyMiniPlayerWindow();

    /**
     * @param force bypasses the drag/restore suppression windows. Used for an explicit
     *   minimise, where the user's intent to background the app is unambiguous.
     */
    const showMiniPlayerIfAllowed = async (_event?: unknown, force = false) => {
      /*
       * Every one of these is checked before the window is asked for, not after.
       *
       * Asking is what creates it, so a suppression tested afterwards would spawn a whole
       * webview process only to tear it down again — which is the cost this window is
       * lazily created to avoid in the first place.
       */
      if (!miniPlayerEnabledRef.current) return;
      if (!force && Date.now() < mainWindowDragSuppressUntilRef.current) return;
      if (!force && Date.now() < miniPlayerRestoreSuppressUntilRef.current) return;

      const miniWin = await ensureMiniPlayerWindow();
      if (!miniWin) return;

      // Placed on every show, because every show is a new window. `placeMiniPlayerAtBottomCenter`
      // prefers the saved position, so a window the user dragged still comes back where they left it.
      try {
        await placeMiniPlayerAtBottomCenter(miniWin);
      } catch (_) {}

      // Focus coming back mid-show destroys the window under these calls ("window not found").
      try {
        await miniWin.show();
        if (isLinux) {
          try {
            await placeMiniPlayerAtBottomCenter(miniWin);
          } catch (_) {}
        }
        await miniWin.setFocus();
      } catch (_) {}
    };

    /*
     * Launching straight into the background — autostart, or a click elsewhere while the app
     * was still starting — produces no blur event, because focus was never held to lose.
     */
    const recoverMissedBackgroundEvent = async () => {
      if (!miniPlayerEnabledRef.current) return;

      const mainWin = await WebviewWindow.getByLabel("main");
      if (!mainWin || (await mainWin.isFocused())) return;

      await showMiniPlayerIfAllowed();
    };

    const unlistenBackgrounded = await listen("main-window-backgrounded", () =>
      showMiniPlayerIfAllowed(),
    );
    // Minimise always wins over the drag suppression below.
    const unlistenMinimized = await listen("main-window-minimized", () =>
      showMiniPlayerIfAllowed(undefined, true),
    );

    const handleMainWindowDragStarted = () => {
      mainWindowDragSuppressUntilRef.current = Date.now() + MAIN_WINDOW_DRAG_BACKGROUND_SUPPRESS_MS;
    };
    // Dragging ends on pointer release; clearing here means the suppression lasts for the
    // gesture rather than for a fixed timeout that outlives it.
    const handleMainWindowDragEnded = () => {
      mainWindowDragSuppressUntilRef.current = 0;
    };

    const unlistenFocus = await listen("window-focused", () => {
      mainWindowDragSuppressUntilRef.current = 0;
      void dismissMiniPlayer();
    });
    window.addEventListener("main-window-drag-started", handleMainWindowDragStarted);
    window.addEventListener("pointerup", handleMainWindowDragEnded);
    window.addEventListener("pointercancel", handleMainWindowDragEnded);
    const unlistenRestoreMain = await listen("mini-player:restore-main", async () => {
      miniPlayerRestoreSuppressUntilRef.current = Date.now() + 800;
      await dismissMiniPlayer();
    });
    const unlistenPositionChanged = await listen<{ x: number; y: number }>(
      "mini-player:position-changed",
      (event) => {
        saveMiniPlayerPosition(event.payload);
      },
    );

    void recoverMissedBackgroundEvent();

    return () => {
      window.removeEventListener("main-window-drag-started", handleMainWindowDragStarted);
      window.removeEventListener("pointerup", handleMainWindowDragEnded);
      window.removeEventListener("pointercancel", handleMainWindowDragEnded);
      unlistenBackgrounded();
      unlistenMinimized();
      unlistenFocus();
      unlistenRestoreMain();
      unlistenPositionChanged();
    };
  };

  const cleanup = setupListeners();
  return () => { cleanup.then(fn => fn?.()); };
}, []);


useEffect(() => {
  const setup = async () => {
    const unlistenPlayPause = await listen("mini-player:toggle-play-pause", () => {
      void playerController.togglePlayPause();
    });
    const unlistenNext = await listen("mini-player:skip-next", () => {
      void playerController.skipToNext();
    });
    const unlistenPrev = await listen("mini-player:skip-previous", () => {
      void playerController.skipToPrevious();
    });

    return () => {
      unlistenPlayPause();
      unlistenNext();
      unlistenPrev();
    };
  };

  const cleanup = setup();
  return () => { cleanup.then(fn => fn?.()); };
}, []);

useEffect(() => {
  const scheduler = createMemoryTrimScheduler({
    isEnabled: () => readCacheSettings().trimMemoryOnMinimize,
    onTrim: (reason) => {
      logInternalInfo("memory.trim", {
        reason,
        lowMemoryMode: cacheStore.isLowMemoryMode(),
      });
      trimArtworkBlobs();
      libraryController.trimMemory();
      void trimCacheMemory({ aggressive: true });
    },
  });

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      scheduler.onVisibilityHidden();
    } else {
      scheduler.onVisibilityVisible();
    }
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);

  let disposed = false;
  let unlisteners: Array<() => void> = [];
  const setup = async () => {
    const registered = await Promise.all([
      listen("main-window-minimized", () => scheduler.onMinimized()),
      listen("main-window-trim-memory", () => scheduler.onMinimized()),
      listen("main-window-hidden", () => scheduler.onHiddenToTray()),
      listen("main-window-backgrounded", () => scheduler.onBackgrounded()),
      listen("window-focused", () => scheduler.onFocused()),
    ]);
    if (disposed) {
      for (const unlisten of registered) unlisten();
      return;
    }
    unlisteners = registered;
  };
  void setup();

  return () => {
    disposed = true;
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    for (const unlisten of unlisteners) unlisten();
    scheduler.dispose();
  };
}, []);
useEffect(() => {
  let lastTrackId: string | null = null;
  let lastStatus: string | null = null;
  let lastArtworkUrl: string | null = null;

  const syncPlayerState = () => {
    const state = tabManager.getActiveState();
    const trackId = state.currentTrack?.id ?? null;
    const status = state.status;
    const artworkUrl = state.currentTrack?.artworkUrl ?? null;

    if (trackId === lastTrackId && status === lastStatus && artworkUrl === lastArtworkUrl) return;
    lastTrackId = trackId;
    lastStatus = status;
    lastArtworkUrl = artworkUrl;

    void emit("player-state-sync", {
      status,
      artworkUrl,
      title: state.currentTrack?.title ?? null,
      artist: state.currentTrack?.artist ?? null,
    });
  };

  syncPlayerState();
  const unsubscribe = tabManager.subscribe(syncPlayerState);

  const syncTime = () => {
    void emit("player-time-sync", {
      currentTime: playerController.getCurrentTime(),
      duration: playerController.getDuration(),
    });
    void emit("player-volume-sync", {
      muted: playerController.isMuted(),
      volume: playerController.getVolume(),
    });
  };

  /*
   * Only while somebody is listening.
   *
   * This pushes playback position and volume to the mini player. It ran unconditionally for
   * the whole session — two Tauri events a second, each one a serialize and a hop across the
   * IPC boundary — into a window that is created on demand, destroyed the moment the main
   * window comes back, and never created at all for anyone with the mini player switched off.
   *
   * `syncPlayerState` above stays subscribed either way: it is edge-triggered and deduped, so
   * it costs nothing between track changes, and it is what the mini player reads first.
   */
  let timeSyncIntervalId = 0;
  if (miniPlayerWindowLive) {
    syncTime();
    timeSyncIntervalId = window.setInterval(syncTime, 1000);
  }

  /*
   * A window that just appeared has missed every state emit so far, and the dedupe above means
   * the next one may be minutes away. Clearing the memo makes the following call unconditional.
   */
  const resync = listen("mini-player:request-sync", () => {
    lastTrackId = null;
    lastStatus = null;
    lastArtworkUrl = null;
    syncPlayerState();
    syncTime();
  });

  return () => {
    unsubscribe();
    window.clearInterval(timeSyncIntervalId);
    void resync.then((unlisten) => unlisten());
  };
}, [miniPlayerWindowLive]);

useEffect(() => {
  const setup = async () => {
    const unlisten = await listen<{ time: number }>("mini-player:seek", (event) => {
      void playerController.seekTo(event.payload.time);
    });
    return unlisten;
  };
  const cleanup = setup();
  return () => { cleanup.then(fn => fn()); };
}, []);

useEffect(() => {
  const setup = async () => {
    const unlisten = await listen<{ volume: number }>("mini-player:volume", (event) => {
      const volume = Math.min(1, Math.max(0, event.payload.volume));
      void playerController.setVolume(volume);
    });
    return unlisten;
  };
  const cleanup = setup();
  return () => { cleanup.then(fn => fn()); };
}, []);

  return (
    <MotionConfig reducedMotion={reduceMotion ? "always" : "user"}>
    <ArtistNavigationProvider onNavigate={handleNavigateArtist}>
    <TrackContextMenuProvider
      libraryController={libraryController}
      onOpenRelated={handleNavigateRelated}
      onOpenAlbum={(track) => void handleNavigateAlbumForTrack(track)}
    >
    <PlaylistContextMenuProvider libraryController={libraryController}>
    {/*
      `ring-inset` is load-bearing: the window is transparent, so an outward ring would be
      drawn into nothing and clipped. The specular line along the top edge is the same cue
      the picks cards and the mini player use, which is what makes the whole app read as one
      material rather than three separately-styled surfaces.

      Both drop out under OS native decorations: the WM already draws a real frame above the
      webview there, so this edge would just be a stray line under the OS title bar.
      The "Window outline" setting can also turn it off for desktops where it reads as a
      white border rather than an edge.
    */}
    <div
      className={`relative flex h-screen flex-col overflow-hidden rounded-[var(--window-radius)] ${
        nativeWindowControls || !windowOutline
          ? ""
          : "border border-border ring-1 ring-inset ring-[var(--window-edge)]"
      }`}
    >
 {/*    {!paperPcMode && <StarField />}
    <span
      className="pointer-events-none absolute inset-x-0 top-0 z-50 h-px bg-linear-to-r from-transparent via-[var(--window-edge-highlight)] to-transparent"
      aria-hidden="true"
    /> */}
      {/* Dropped entirely in full-screen lyrics, not just visually hidden: the window is
          real OS fullscreen at that point, so there is no frame left to drag or minimize. */}
      {!playerUIState.isLyricsFullscreen && (
      <TitleBar
        tabs={tabs}
        activeTabId={activeTabId}
        playingTabId={
          playerState.status === "playing"
            ? tabManager.getActivePlayerId()
            : null
        }
        nonClosableTabId={tabs.find((tab) => tabManager.isOnlyTab(tab.id))?.id ?? null}
        sidebarWidth={sidebarWidth}
        isHomeActive={activeTab?.view === "home"}
        onNavigateHome={handleNavigateHome}
        onCreateTab={handleCreateTab}
        onCloseTab={handleCloseTab}
        onSwitchTab={handleSwitchTab}
        onReorderTab={handleReorderTab}
        onOpenSettings={handleOpenSettings}
        onOpenDownloads={() => handleOpenBrowse("downloads")}
        onboardingFirstTabId={onboardingStep ? onboardingFirstTabId : undefined}
      />
      )}

      <div className="flex min-h-0 flex-1 flex-col">

        <Layout
          sidebarWidth={sidebarWidth}
          onSidebarWidthChange={setSidebarWidth}
          onNavigateAlbum={handleNavigateAlbum}
          onNavigatePlaylist={handleNavigatePlaylist}
          onOpenDownloads={() => handleOpenBrowse("downloads")}
          showSearchBar={activeTab?.view !== "settings" && !playerUIState.isLyricsOpen}
          onOpenSearch={() => setIsSearchOpen(true)}
          canGoBack={canNavigateBack}
          canGoForward={canNavigateForward}
          onNavigateBack={handleNavigateBack}
          onNavigateForward={handleNavigateForward}
          fullBleedContent={playerUIState.isLyricsOpen}
          hideSidebar={playerUIState.isLyricsFullscreen}
          showTransientScrollbar={
            !playerUIState.isLyricsOpen
            && (activeTab?.view === "playlist" || activeTab?.view === "album")
          }
          rightPanelWidth={isQueuePanelCollapsed ? COLLAPSED_QUEUE_WIDTH : queuePanelWidth}
          onRightPanelWidthChange={isQueuePanelCollapsed ? undefined : setQueuePanelWidth}
          scrollKey={activeViewKey}
          /*
            Bound straight to `isQueuePanelOpen`, not a delayed mirror of it: `AnimatePresence`
            in Layout already keeps the last-rendered panel mounted for the whole exit
            animation on its own. An extra `showQueueMounted` state used to sit between this
            and the panel, unmounting it 200ms after close on a hardcoded guess — which meant
            the close animation didn't start until that guess elapsed, then had to play out a
            spring on top of it. Removing the mirror is what makes closing start immediately.
          */
          rightPanel={isQueuePanelOpen ? (
            <QueuePanel onClose={() => setIsQueuePanelOpen(false)} />
          ) : undefined}
        >
{/* <ExpandedPlayerBar 
        isOpen={isExpandedPlayerBar} 
        onClose={() => setIsExpandedPlayerBar(false)} 
      /> */}

          {/* Chunks resolve off local disk in single-digit ms, so an empty fallback reads as
              an instant transition rather than a flash of spinner. */}
          {/*
            Keyed on the view so navigating away clears a caught error: a page that failed on
            one album's malformed response must not stay broken for the next one. The player
            bar and sidebar sit outside, so a dead page still leaves playback controllable.
          */}
          <ErrorBoundary
            key={`boundary:${activeViewKey}`}
            label="This page"
            onDismiss={canNavigateBack ? handleNavigateBack : undefined}
          >
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
          {playerUIState.isLyricsOpen && activeTab?.view !== "settings" ? (
            <LyricsView onClose={() => playerUIStore.setLyricsOpen(false)} />
          ) : (
          <div key={activeViewKey} className="min-h-0 flex-1">
            {activeTab?.view === "home" && (
              <HomePage
                tabId={activeTabId}
                playerController={playerController}
                libraryController={libraryController}
                libraryState={libraryState}
                searchController={searchController}
                onSignIn={handleSignIn}
                destinations={{
                  onOpenLibrary: handleOpenLibrary,
                  onOpenBrowse: () => handleOpenBrowse(),
                  onOpenHistory: handleOpenHistory,
                  onOpenDownloads: () => handleOpenBrowse("downloads"),
                }}
              />
            )}
            {activeTab?.view === "album" && (
              <AlbumView
                album={activeTab?.album}
                playerController={playerController}
                libraryController={libraryController}
              />
            )}
            {activeTab?.view === "artist" && (
              <ArtistView
                artist={activeTab.artist}
                playerController={playerController}
                libraryController={libraryController}
                onOpenAlbum={handleNavigateAlbum}
                onOpenPlaylist={handleNavigatePlaylist}
              />
            )}
            {activeTab?.view === "playlist" && (
              <PlaylistView
                playlist={activeTab.playlist}
                playerController={playerController}
                libraryController={libraryController}
              />
            )}
            {activeTab?.view === "related" && activeTab.relatedTrack && (
              <RelatedPage
                track={activeTab.relatedTrack}
                playerController={playerController}
                onOpenAlbum={handleNavigateAlbum}
                onOpenArtist={(artist) => handleNavigateArtist(artist)}
                onOpenPlaylist={handleNavigatePlaylist}
              />
            )}
            {activeTab?.view === "search" && (
                <SearchResultsPage
                query={activeTab.searchQuery ?? ""}
                results={activeTab.mixedSearchResults ?? {
                  artists: [],
                  tracks: activeTab.searchResults ?? [],
                  albums: [],
                  playlists: [],
                }}
                isLoading={activeTab.searchLoading ?? false}
                  playerController={playerController}
                    onPlayTrack={handlePlaySearchResult}
                onOpenArtist={(artist) => handleNavigateArtist(artist)}
                onOpenAlbum={handleNavigateAlbum}
                onOpenPlaylist={handleNavigatePlaylist}
                />
            )}
            {activeTab?.view === "library" && (
              <LibraryPage
                libraryState={libraryState}
                libraryController={libraryController}
                playerController={playerController}
                onOpenAlbum={handleNavigateAlbum}
                onOpenArtist={(artist) => handleNavigateArtist(artist)}
                onOpenPlaylist={handleNavigatePlaylist}
              />
            )}
            {activeTab?.view === "browse" && (
              <BrowsePage
                key={activeTab.browseTab ?? "explore"}
                initialTab={(activeTab.browseTab ?? "explore") as never}
                playerController={playerController}
                libraryController={libraryController}
                onOpenAlbum={handleNavigateAlbum}
                onOpenArtist={(artist) => handleNavigateArtist(artist)}
                onOpenPlaylist={handleNavigatePlaylist}
              />
            )}
            {activeTab?.view === "history" && (
              <HistoryPage playerController={playerController} />
            )}
            {activeTab?.view === "settings" && (
              <SettingsPage
                libraryController={libraryController}
                libraryState={libraryState}
                onRestartOnboarding={restartOnboarding}
                onSignIn={handleSignIn}
                onDeleteAllAppData={handleDeleteAllAppData}
              />
            )}
          </div>
          )}
          </Suspense>
          </ErrorBoundary>
        </Layout>
      </div>
      
      <VolumeSyncBridge />

      {/*
        Fullscreen lyrics: the bar becomes a bottom overlay instead of a row that permanently
        eats height, hidden until the pointer reaches the bottom edge — same reveal-on-hover
        contract as a fullscreen video player's controls. `group/immersive-playerbar` is a
        different name than PlayerBar's own `group/playerbar` (used internally for its icon
        fade-in), so nesting them here doesn't make PlayerBar's hover styling fire early.
      */}
      <div
        className={cn(
          "group/immersive-playerbar",
          playerUIState.isLyricsFullscreen && "absolute inset-x-0 bottom-0 z-40",
        )}
      >
        {playerUIState.isLyricsFullscreen && (
          /*
           * Translating the bar away moves its hitbox with it, so there is nothing left under
           * the pointer to hover — this stand-in strip is what the reveal actually triggers
           * on. Kept to the literal screen edge (8px) rather than a comfortable target size:
           * this sits above the lyrics footer's own buttons (offset controls, source panel),
           * so anything taller would eat clicks meant for them before the bar is revealed. A
           * mouse run to the physical bottom of the window hits it regardless of how thin it
           * is — that's the same trick fullscreen video controls rely on.
           */
          <div className="absolute inset-x-0 bottom-0 h-2" aria-hidden="true" />
        )}
        <div
          className={cn(
            playerUIState.isLyricsFullscreen &&
              "translate-y-full transition-transform duration-300 ease-out group-hover/immersive-playerbar:translate-y-0 group-focus-within/immersive-playerbar:translate-y-0",
          )}
        >
          {/* Its own boundary: the player bar is the one region whose loss ends the session —
              audio keeps playing but nothing can pause or skip it. */}
          <ErrorBoundary label="Playback controls">
            <PlayerBar
              onToggleLyrics={handleToggleLyrics}
              onToggleQueue={handleToggleQueue}
              isQueueOpen={isQueuePanelOpen}
              onConnectionRestored={handleConnectionRestored}
              handlePlayerBarClick={handlePlayerBarClick}
            />
          </ErrorBoundary>
        </div>
      </div>
      <SearchOverlay
        isOpen={isSearchOpen && activeTab?.view !== "settings"}
        activeTabId={activeTabId}
        searchController={searchController}
        albums={libraryState.library?.albums ?? []}
        playlists={libraryState.library?.playlists ?? []}
          onClose={() => setIsSearchOpen(false)}
          onDismiss={dismissSearch}
        onSubmit={handleSearch}
        onPlayTrack={(track) => void handlePlaySearchTrack(track)}
        onOpenAlbum={handleNavigateAlbum}
        onOpenArtist={(artist) => handleNavigateArtist(artist)}
        onOpenPlaylist={handleNavigatePlaylist}
        onQueryChange={setOnboardingSearchQuery}
      />
      {loadingScreenState !== "hidden" && (
        <AppLoadingScreen isLeaving={loadingScreenState === "leaving"} />
      )}
      {showKeychainNotice ? (
        <KeychainNotice onContinue={handleKeychainNoticeContinue} />
      ) : (
        <>
          {loadingScreenState === "hidden" && showOnboardingWelcome && (
            <OnboardingWelcome />
          )}
          {loadingScreenState === "hidden" && onboardingComplete === false && !showOnboardingWelcome && onboardingStep && (
            <Onboarding
              step={onboardingStep}
              onSkip={finishOnboarding}
              onSkipStep={skipOnboardingStep}
              onBack={backOnboardingStep}
            />
          )}
          {showOnboardingComplete && <OnboardingCompleteToast />}
        </>
      )}
      {availableUpdate && (
        <UpdateToast
          update={availableUpdate}
          onDismiss={dismissAvailableUpdate}
        />
      )}

      <ReleaseNoteDialog
        version={releaseNoteVersion}
        onDismiss={() => {
          if (releaseNoteVersion) markReleaseNoteSeen(releaseNoteVersion);
          setReleaseNoteVersion(null);
        }}
      />
      {/*
        Mounted only while a sign-in is running: `signInProgress` is null at every other moment,
        so the overlay and its animation cost nothing for the whole rest of the session.
      */}
      <AnimatePresence>
        {libraryState.authProgress && (
          <AuthOverlay
            progress={libraryState.authProgress}
            onCancel={() => void libraryController.cancelSignIn()}
          />
        )}
      </AnimatePresence>
    </div>
    </PlaylistContextMenuProvider>
    </TrackContextMenuProvider>
    </ArtistNavigationProvider>
    </MotionConfig>
  );
}
