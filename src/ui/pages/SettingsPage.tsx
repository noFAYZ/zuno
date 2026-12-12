import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Switch } from "@/components/motion/switch";
import { SpinnerSteps } from "@/components/motion/loader";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { RangeSlider } from "@/components/motion/range-slider";
import { setEqualizerEnabled, useEqualizerEnabled } from "../settings/equalizer";
import { EqualizerPanel } from "../components/Equalizer";
import {
  MAX_CROSSFADE_SEC,
  setCrossfadeSec,
  setGaplessEnabled,
  useCrossfadeSec,
  useGaplessEnabled,
} from "../settings/playbackTransitions";
import { setVolumeNormalization, useVolumeNormalization } from "../settings/volumeNormalization";
import {
  setSessionRestoreEnabled,
  useSessionRestoreEnabled,
} from "../settings/sessionRestore";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/motion/select";
import { Tooltip } from "@/components/motion/tooltip";
import { NewBadge } from "../components/NewBadge";
import {
  BugIcon,
  DownloadIcon,
  EqualizerIcon,
  FolderAddIcon,
  FolderIcon,
  FolderOpenIcon,
  InfoIcon,
  KeyIcon,
  LastFmIcon,
  LogFileIcon,
  LogoutIcon,
  LyricsIcon,
  PaletteIcon,
  PlayIcon,
  QueuePanelIcon,
  RefreshIcon,
  SettingsIcon,
  StarIcon,
  TrashIcon,
  UserIcon,
} from "@/ui/icons";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import {
  setThemePreference,
  useThemePreference,
  type ThemePreference,
} from "../settings/theme";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  checkForUpdates,
  getUpdateFailureMessage,
  getInstalledVersion,
  installUpdate,
  type UpdateInfo,
  type UpdateInstallProgress,
} from "../../internal/updateChecker";
import {
  clearCache,
  clearCacheCategory,
  DEFAULT_CACHE_SIZE_MB,
  deleteLegacyCache,
  getCacheCategoryStats,
  getCacheStats,
  getLegacyCacheStatus,
  migrateLegacyCache,
  setCacheMaxBytes,
  type CacheStats,
  type CacheSyncProfile,
  type CategoryCacheStats,
  type LegacyCacheStatus,
} from "../../internal/cache";
import { clearArtworkCache, getArtworkCacheStats } from "../../internal/artworkCache";
import {
  clearLegacyPlaylistMembership,
  getLegacyPlaylistMembershipSummary,
  getMembershipAccountScope,
  migrateLegacyPlaylistMembershipDetailed,
} from "../../player/playlistMembership";
import { clearRecentSearches } from "../components/SearchOverlay";
import { formatRefreshErrorMessage, formatSyncedAge } from "../components/freshnessFormat";
import {
  ARTWORK_BLOB_MB_OPTIONS,
  setCacheSearchAndBrowse,
  updateCacheSettings,
  useCacheSettings,
  useCacheSettingsStatus,
  useEffectiveCacheSettings,
  type ArtworkBlobMbOption,
} from "../settings/cacheSettings";
import { usePaperPcMode } from "../settings/paperPcMode";
import {
  CACHE_CATEGORY_GROUPS,
  CACHE_SIZE_PRESETS,
  executeLegacyMigration,
  MAX_CACHE_SIZE_MB,
  MIN_CACHE_SIZE_MB,
  parseCustomCacheLimitMb,
  summarizeCategoryGroupStats,
  SYNC_PROFILE_OPTIONS,
  type CacheCategoryGroup,
} from "../settings/storageSettings";
import type { LibraryController, LibraryState } from "../../player/LibraryController";
import {
  getAutostartEnabled,
  setAutostartEnabled,
} from "../settings/autostart";
import {
  setCompactPlayerBar,
  setExtraPlayerControlsAlwaysVisible,
  useCompactPlayerBar,
  useExtraPlayerControlsAlwaysVisible,
} from "../settings/playerControls";
import {
  RENDER_EFFECTS,
  setEffectDisabled,
  setPotatoPcMode,
  useEffectDisabled,
  usePotatoPcMode,
} from "../settings/renderEffects";
import { setMadeForYouVisible, useMadeForYouVisible } from "../settings/homeSections";
import {
  SettingsSearch,
  SettingsSearchResults,
  type SettingsTab,
} from "../components/SettingsSearch";
import { GoogleSignInButton } from "../components/GoogleSignInButton";
import { ExternalLinkButton } from "../components/ExternalLinkButton";
import {
  AUTO_LYRICS_SOURCE,
  setPreferredLyricsSourceId,
  usePreferredLyricsSourceId,
} from "../../internal/lyricsSourcePreference";
import { LYRICS_SOURCES } from "../../datasource/youtube/lyricsSources";
import {
  LYRICS_FONT_SCALES,
  setLyricsFontScale,
  useLyricsFontScale,
} from "../settings/lyricsFontScale";
import { setZoom, useZoom, ZOOM_LEVELS } from "../settings/zoom";
import {
  TRANSLATION_LANGUAGES,
  TRANSLATION_ROMANIZED,
  TRANSLATION_OFF,
  getLanguageLabel,
  setLyricsTranslationLang,
  useLyricsTranslationLang,
} from "../settings/lyricsTranslation";
import {
  setToolbarItemVisible,
  TOOLBAR_ITEMS,
  useToolbarItemVisible,
} from "../settings/toolbarItems";
import {
  setForceWindowControls,
  setNativeWindowControls,
  setWindowOutline,
  setWindowsStyleWindowControls,
  useForceWindowControls,
  useNativeWindowControls,
  useWindowOutline,
  useWindowsStyleWindowControls,
} from "../settings/windowControls";
import {
  resetMiniPlayerPosition,
  setMiniPlayerEnabled,
  setMiniPlayerHoverAction,
  useMiniPlayerEnabled,
  useMiniPlayerHoverAction,
  useMiniPlayerSkin,
  type MiniPlayerHoverAction,
} from "../settings/miniPlayer";
import { MiniPlayerSkinPicker } from "../components/mini-player/SkinPicker";
import {
  setMainWindowGeometryPersistenceEnabled,
  useMainWindowGeometryPersistenceEnabled,
} from "../settings/mainWindowGeometry";
import { setMinimizeToTray, useMinimizeToTray } from "../settings/tray";
import {
  setLinuxMediaSession,
  useLinuxMediaSession,
} from "../settings/mediaSession";
import {
  SIDEBAR_MODES,
  setSidebarMode,
  useSidebarMode,
  type SidebarMode,
} from "../settings/sidebarMode";
import {
  setYouTubeScrobbling,
  useYouTubeScrobbling,
} from "../settings/youtubeAccount";
import {
  AUDIO_ENGINE_MODES,
  setAudioEngineMode,
  useAudioEngineMode,
  type AudioEngineMode,
} from "../settings/audioEngine";
import {
  listOutputDevices,
  setOutputDevice,
  SYSTEM_DEFAULT_DEVICE,
  useOutputDevice,
  type OutputDevice,
} from "../settings/audioOutputDevice";
import {
  captureKeyboardShortcut,
  formatKeyboardShortcut,
  KEYBOARD_SHORTCUT_ACTIONS,
  resetKeyboardShortcut,
  resetKeyboardShortcuts,
  setKeyboardShortcut,
  useKeyboardShortcuts,
  type KeyboardShortcutAction,
} from "../settings/keyboardShortcuts";
import {
  addLocalPlaylistPath,
  createLocalPlaylist,
  deleteLocalPlaylist,
  getLocalPlaylists,
  removeLocalPlaylistPath,
  subscribeToLocalPlaylists,
} from "../../player/localPlaylists";
import { LastFmService, type LastFmAuthStart, type LastFmSessionStatus } from "../../player/LastFm";
import { DiscordRpcService } from "../../player/DiscordRPC";
import {
  useDiscordHideWhenPaused,
  useDiscordPresenceEnabled,
} from "../settings/discord";
import {
  setLastFmHidden,
  setLastFmScrobblingEnabled,
  useLastFmHidden,
  useLastFmScrobblingEnabled,
} from "../settings/lastfm";
import { AUTO_DOWNLOAD_PLAYS, setAutoDownload, useAutoDownload } from "../settings/autoDownload";
import {
  MAX_VIDEO_OFFSET_MS,
  setMusicVideoBlur,
  setMusicVideoEnabled,
  setMusicVideoOffsetMs,
  useMusicVideoBlur,
  useMusicVideoEnabled,
  useMusicVideoOffsetMs,
} from "../settings/musicVideo";
import { isLinux, isMacOS, isTilingWindowManager, subscribeTilingWindowManager } from "../platform";
import { GITHUB_NEW_ISSUE_URL, GITHUB_REPOSITORY_URL } from "../links";
import { AccountAvatar, AccountSwitcher, AddGoogleAccountButton, GoogleAccountSwitcher } from "../components/AccountSwitcher";
import {
  AUDIO_QUALITY_LABELS,
  setDownloadQuality,
  setStreamingQuality,
  useDownloadQuality,
  useStreamingQuality,
  type AudioQuality,
} from "../../internal/audioQuality";
import {
  getOfflineMaxBytes,
  removeAllDownloads,
  setOfflineMaxBytes,
  useOfflineState,
} from "../../player/offlineStore";




/*
 * Label + description pair used by every settings row.
 *
 * `flex flex-col` is the load-bearing part: both children are inline elements, so without a
 * block/flex wrapper the description runs straight on from the label ("Scrobble playsSend
 * now playing updates...") — the CSS Modules used to stack them and the Tailwind migration
 * dropped it.
 */
const SETTING_LABEL =
  "flex flex-col gap-0.5 text-sm text-muted-foreground [&>strong]:text-sm [&>strong]:font-medium [&>strong]:text-foreground";

/** Section card. One shape for every group so the page reads as a single system. */
const SETTINGS_CARD = "flex flex-col gap-5 rounded-2xl bg-card/50 p-6";

/**
 * How long ago YouTube last answered as this account, in words.
 *
 * Deliberately visible rather than internal: with no telemetry, this one line is what turns
 * "liking songs stopped working" into a report somebody can act on.
 */
function formatSessionAge(confirmedAt: number | null): string {
  if (confirmedAt === null) return "not yet";
  const minutes = Math.floor((Date.now() - confirmedAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}

/**
 * Text field. Preflight strips the browser's default input chrome, and these two fields were
 * left bare by the CSS Modules migration — they rendered as invisible text on the card.
 */
const SETTINGS_FIELD =
  "min-w-0 rounded-lg bg-background px-2.5 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-inset focus:ring-ring/60";

/** The equaliser card. The switch is a bypass: off dims the curve but leaves it editable. */
function EqualizerSettings({ engineMode }: { engineMode: AudioEngineMode }) {
  const enabled = useEqualizerEnabled();
  // Only the Rust engine has the samples; the YouTube fallback plays unequalised.
  const available = engineMode === "rust";

  return (
    <section className={SETTINGS_CARD} aria-labelledby="equalizer-settings-title">
      <SettingsCardHeader
        title="Equaliser"
        titleId="equalizer-settings-title"
        icon={<EqualizerIcon size={18} aria-hidden="true" />}
        description={
          available
            ? "Ten bands, shaped live on the track that is playing."
            : "Needs the Rust playback method."
        }
        status={
          <Switch
            checked={enabled}
            onCheckedChange={setEqualizerEnabled}
            disabled={!available}
            aria-labelledby="equalizer-settings-title"
          />
        }
      />
      <EqualizerPanel disabled={!available} />
    </section>
  );
}

/**
 * Which sound card the Rust engine writes to.
 *
 * Only the Rust engine opens one itself — the IFrame and native paths play through the webview
 * and follow whatever the OS default routes to, same as any other browser tab.
 */
function OutputDeviceSetting({ engineMode }: { engineMode: AudioEngineMode }) {
  const selected = useOutputDevice();
  const [devices, setDevices] = useState<OutputDevice[]>([]);
  const available = engineMode === "rust";

  useEffect(() => {
    let cancelled = false;
    listOutputDevices()
      .then((found) => {
        if (!cancelled) setDevices(found);
      })
      // The row still works with an empty list — it just offers nothing but "System default".
      .catch(() => { });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <SettingRow
      title="Output device"
      description="Which sound card the Rust engine plays to."
      disabled={!available}
    >
      {(labelId) => (
        <Select
          className="w-52 max-w-full"
          value={selected ?? SYSTEM_DEFAULT_DEVICE}
          onValueChange={(value) => {
            setOutputDevice(value === SYSTEM_DEFAULT_DEVICE ? null : value);
          }}
        >
          <SelectTrigger aria-labelledby={labelId}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SYSTEM_DEFAULT_DEVICE}>System default</SelectItem>
            {devices.map((device) => (
              <SelectItem key={device.id} value={device.id}>
                {device.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </SettingRow>
  );
}

function InfoTooltip({
  content,
  label = "More information",
}: {
  content: ReactNode;
  label?: string;
}) {
  return (
    <Tooltip
      content={content}
      side="top"
      className="max-w-72 whitespace-normal px-3 py-2 text-left font-normal leading-relaxed"
    >
      <button
        type="button"
        aria-label={label}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <InfoIcon size={14} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

/**
 * One settings row: label and optional description/tooltip on the left, vertically centered control on the right.
 *
 * The wrapper is a `div`, not a `label`, because the controls are now buttons
 * (`role="switch"`, `role="listbox"`) rather than native inputs — a button inside a label
 * gets its activation swallowed by the label's own click forwarding. The association is made
 * explicitly instead, via `aria-labelledby` on the control, so screen readers still announce
 * the row title when the control takes focus.
 */
function SettingRow({
  title,
  description,
  tooltip,
  disabled,
  isNew,
  children,
}: {
  title: string;
  description?: ReactNode;
  tooltip?: ReactNode;
  disabled?: boolean;
  isNew?: boolean;
  /** Receives the id of the row title so the control can point `aria-labelledby` at it. */
  children: (labelId: string) => ReactNode;
}) {
  const labelId = useId();
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-6 py-2",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span id={labelId} className="text-sm font-medium text-foreground">
            {title}
          </span>
          {isNew && <NewBadge />}
          {tooltip ? <InfoTooltip content={tooltip} label={`${title} details`} /> : null}
        </span>
        {description ? (
          <span className="text-sm text-muted-foreground">{description}</span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-2">{children(labelId)}</span>
    </div>
  );
}

/**
 * The Motion & performance card's contents.
 *
 * One switch for the blunt version, and a Manage disclosure for the eleven behind it. The
 * individual switches are a debugging instrument — you flip one, watch the GPU, flip it back —
 * and eleven of them sitting open in Settings read as eleven decisions the user has to make.
 */
function PotatoPcSettings() {
  const potatoPcMode = usePotatoPcMode();
  const [isManaging, setIsManaging] = useState(false);
  const panelId = useId();

  return (
    <>
      <SettingRow
        title="Potato PC"
        description="Turns off animations, blur, shadows and the ambient artwork, and switches to opaque surfaces. Manage picks them off one at a time."
      >
        {(labelId) => (
          <>
            <button
              type="button"
              onClick={() => setIsManaging((current) => !current)}
              aria-expanded={isManaging}
              aria-controls={panelId}
              className="rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {isManaging ? "Done" : "Manage"}
            </button>
            <Switch
              checked={potatoPcMode}
              onCheckedChange={setPotatoPcMode}
              aria-labelledby={labelId}
            />
          </>
        )}
      </SettingRow>

      {isManaging && (
        <div id={panelId} className="flex flex-col">
          <p className="pb-1 pt-2 text-sm text-muted-foreground">
            One switch per effect. Turn them off one at a time to find which one your machine is
            paying for.
          </p>
          {RENDER_EFFECTS.map((effect) => (
            <RenderEffectToggle key={effect.id} effect={effect} />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Same reason as `ToolbarItemToggle`: one subscription per row.
 *
 * The switch reads as "effect on", the store as "effect disabled" — inverted here rather than
 * in the store, because the attribute the CSS matches on is a list of what is *off*, and an
 * empty list has to mean "nothing disabled" for a fresh install to look normal.
 */
function RenderEffectToggle({ effect }: { effect: (typeof RENDER_EFFECTS)[number] }) {
  const disabled = useEffectDisabled(effect.id);
  return (
    <SettingToggle
      title={effect.label}
      description={effect.description}
      checked={!disabled}
      onCheckedChange={(checked) => setEffectDisabled(effect.id, !checked)}
    />
  );
}

/** Its own component so each row can hold its own subscription rather than one per item here. */
function ToolbarItemToggle({ item }: { item: (typeof TOOLBAR_ITEMS)[number] }) {
  const visible = useToolbarItemVisible(item.id);
  return (
    <SettingToggle
      title={item.label}
      description={item.description}
      checked={visible}
      onCheckedChange={(checked) => setToolbarItemVisible(item.id, checked)}
    />
  );
}

/** The common case: a row whose only control is a switch. */
function SettingToggle({
  title,
  description,
  tooltip,
  checked,
  onCheckedChange,
  disabled,
  isNew,
}: {
  title: string;
  description?: ReactNode;
  tooltip?: ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  isNew?: boolean;
}) {
  return (
    <SettingRow title={title} description={description} tooltip={tooltip} disabled={disabled} isNew={isNew}>
      {(labelId) => (
        <Switch
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          aria-labelledby={labelId}
        />
      )}
    </SettingRow>
  );
}

/**
 * Header for a settings card: icon, title and description on the left, status on the right.
 *
 * The four cards each rolled their own, and three of them put the status chip immediately
 * after the description inside a plain `flex gap-3` — so "Signed out" read as part of the
 * sentence rather than as the card's state. `justify-between` plus a `min-w-0 flex-1` text
 * column is what actually pins it to the right edge and truncates instead of overflowing.
 */
function SettingsCardHeader({
  title,
  titleId,
  description,
  icon,
  status,
}: {
  title: string;
  titleId: string;
  description: ReactNode;
  icon?: ReactNode;
  /** Right-aligned state, e.g. "Connected". */
  status?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      {icon ? (
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/15 text-primary">
          {icon}
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 id={titleId} className="text-lg font-semibold text-foreground">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {status ? <span className="shrink-0 text-sm">{status}</span> : null}
    </div>
  );
}

/** Quiet outbound links in the page header. */
type WindowControlStyle = "macos" | "windows" | "native";

const SETTINGS_TABS: Array<{
  id: SettingsTab;
  label: string;
  description: string;
  icon: typeof UserIcon;
}> = [
    { id: "about", label: "Account", description: "Sign-in, integrations, updates", icon: UserIcon },
    { id: "appearance", label: "Appearance", description: "Theme and motion", icon: PaletteIcon },
    {
      id: "playback",
      label: "Playback",
      description: "Transitions and session",
      icon: PlayIcon,
    },
    { id: "system", label: "Library", description: "Cache and local files", icon: FolderIcon },
    { id: "window", label: "Window", description: "Chrome and mini player", icon: QueuePanelIcon },
    { id: "shortcuts", label: "Shortcuts", description: "Keyboard bindings", icon: KeyIcon },
  ];

const THEME_OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  hint: string;
  swatch: string;
}> = [
    { value: "light", label: "Light", hint: "Always light", swatch: "bg-white" },
    { value: "dark", label: "Dark", hint: "Always dark", swatch: "bg-neutral-900" },
    {
      value: "system",
      label: "System",
      hint: "Match the OS",
      swatch: "bg-linear-to-br from-white to-neutral-900",
    },
  ];

interface SettingsPageProps {
  libraryController: LibraryController;
  libraryState: LibraryState;
  onRestartOnboarding: () => void;
  onSignIn: () => Promise<void>;
  onDeleteAllAppData: () => Promise<void>;
}

export function SettingsPage({
  libraryController,
  libraryState,
  onRestartOnboarding,
  onSignIn,
  onDeleteAllAppData,
}: SettingsPageProps) {
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [categoryStats, setCategoryStats] = useState<CategoryCacheStats[]>([]);
  const [artworkStats, setArtworkStats] = useState(() => getArtworkCacheStats());
  const [cacheSizeMb, setCacheSizeMb] = useState(DEFAULT_CACHE_SIZE_MB.toString());
  const [cacheBusy, setCacheBusy] = useState(false);
  const [clearingCategoryId, setClearingCategoryId] = useState<string | null>(null);
  const [cacheError, setCacheError] = useState<string | null>(null);
  const [syncingLibrary, setSyncingLibrary] = useState(false);
  const [librarySyncError, setLibrarySyncError] = useState<string | null>(null);
  const [legacyStatus, setLegacyStatus] = useState<LegacyCacheStatus | null>(null);
  const [legacyMembershipSummary, setLegacyMembershipSummary] = useState(() =>
    getLegacyPlaylistMembershipSummary(),
  );
  const [legacyBusy, setLegacyBusy] = useState<"migrating" | "deleting" | null>(null);
  const [legacyNotice, setLegacyNotice] = useState<string | null>(null);
  const [legacyError, setLegacyError] = useState<string | null>(null);
  const [confirmDeleteLegacy, setConfirmDeleteLegacy] = useState(false);
  const storageMutationInFlightRef = useRef(false);
  const cacheSettings = useCacheSettings();
  const effectiveCacheSettings = useEffectiveCacheSettings();
  const cacheSettingsStatus = useCacheSettingsStatus();
  const paperPcMode = usePaperPcMode();
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [updateResult, setUpdateResult] = useState<UpdateInfo | null>(null);
  const [updateStatus, setUpdateStatus] = useState<
    "idle" | "checking" | "installing" | "current" | "error"
  >("idle");
  const [updateProgress, setUpdateProgress] = useState<UpdateInstallProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [autostartEnabled, setAutostartEnabledState] = useState(false);
  const [autostartLoading, setAutostartLoading] = useState(true);
  const [autostartError, setAutostartError] = useState<string | null>(null);
  const [logOpening, setLogOpening] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [miniPlayerResetting, setMiniPlayerResetting] = useState(false);
  const [resetSettingsConfirming, setResetSettingsConfirming] = useState(false);
  const [resetSettingsBusy, setResetSettingsBusy] = useState(false);
  const [resetSettingsError, setResetSettingsError] = useState<string | null>(null);
  const [localPlaylistName, setLocalPlaylistName] = useState("");
  const [localPlaylistPathInputs, setLocalPlaylistPathInputs] = useState<Record<string, string>>({});
  const [localPlaylistError, setLocalPlaylistError] = useState<string | null>(null);
  const [localPlaylistBrowsingId, setLocalPlaylistBrowsingId] = useState<string | null>(null);
  const [lastFmSession, setLastFmSession] = useState<LastFmSessionStatus | null>(null);
  const [lastFmAuth, setLastFmAuth] = useState<LastFmAuthStart | null>(null);
  const [lastFmBusy, setLastFmBusy] = useState(false);
  const [lastFmError, setLastFmError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>("about");
  const [settingsQuery, setSettingsQuery] = useState("");
  const themePreference = useThemePreference();
  const [listeningShortcut, setListeningShortcut] = useState<KeyboardShortcutAction | null>(null);
  const keyboardShortcuts = useKeyboardShortcuts();
  const miniPlayerEnabled = useMiniPlayerEnabled();
  const miniPlayerHoverAction = useMiniPlayerHoverAction();
  const miniPlayerSkin = useMiniPlayerSkin();
  const sidebarMode = useSidebarMode();
  const audioEngineMode = useAudioEngineMode();
  const youtubeScrobbling = useYouTubeScrobbling();
  const autoDownload = useAutoDownload();
  const musicVideoEnabled = useMusicVideoEnabled();
  const musicVideoBlur = useMusicVideoBlur();
  const musicVideoOffsetMs = useMusicVideoOffsetMs();
  const preferredLyricsSource = usePreferredLyricsSourceId();
  const lyricsFontScale = useLyricsFontScale();
  const zoom = useZoom();
  const lyricsTranslationLang = useLyricsTranslationLang();
  const madeForYouVisible = useMadeForYouVisible();
  const crossfadeSec = useCrossfadeSec();
  const volumeNormalization = useVolumeNormalization();
  const gaplessEnabled = useGaplessEnabled();
  const sessionRestoreEnabled = useSessionRestoreEnabled();
  const extraPlayerControlsAlwaysVisible = useExtraPlayerControlsAlwaysVisible();
  const compactPlayerBar = useCompactPlayerBar();
  const windowsStyleWindowControls = useWindowsStyleWindowControls();
  const nativeWindowControls = useNativeWindowControls();
  const forceWindowControls = useForceWindowControls();
  const windowOutline = useWindowOutline();
  const tilingWindowManager = useSyncExternalStore(
    subscribeTilingWindowManager,
    isTilingWindowManager,
    () => false,
  );
  // "Native" and "Windows-style" used to be two separate switches, one of which only meant
  // anything when the other was off. Collapsing them into one three-way pick removes the
  // combination that did nothing (native + windows-style both on).
  const windowControlStyle: WindowControlStyle = nativeWindowControls
    ? "native"
    : windowsStyleWindowControls ? "windows" : "macos";
  const handleWindowControlStyleChange = (style: WindowControlStyle) => {
    const goingNative = style === "native";
    if (goingNative !== nativeWindowControls) {
      setNativeWindowControls(goingNative);
      // GTK decorations don't reliably flip live on Linux, so this style needs a fresh window.
      if (isLinux) void relaunch().catch(() => window.location.reload());
    }
    if (!goingNative) setWindowsStyleWindowControls(style === "windows");
  };
  const mainWindowGeometryPersistenceEnabled = useMainWindowGeometryPersistenceEnabled();
  const minimizeToTray = useMinimizeToTray();
  const linuxMediaSession = useLinuxMediaSession();
  const offlineState = useOfflineState();
  const streamingQuality = useStreamingQuality();
  const downloadQuality = useDownloadQuality();
  const [offlineMaxGb, setOfflineMaxGb] = useState(
    () => getOfflineMaxBytes() / 1024 ** 3,
  );
  const [clearingDownloads, setClearingDownloads] = useState(false);
  const lastFmScrobblingEnabled = useLastFmScrobblingEnabled();
  const lastFmHidden = useLastFmHidden();
  const discordPresenceEnabled = useDiscordPresenceEnabled();
  const discordHideWhenPaused = useDiscordHideWhenPaused();
  const localPlaylists = useSyncExternalStore(
    subscribeToLocalPlaylists,
    getLocalPlaylists,
    getLocalPlaylists,
  );
  const account = libraryState.library?.account;
  // Confirmed by YouTube rather than inferred from cached data — see LibraryState.
  const isSignedIn = libraryState.status === "ready"
    && account
    && libraryState.sessionConfirmedAt !== null;
  const authBusy = libraryState.status === "restoring"
    || libraryState.status === "authorizing"
    || libraryState.status === "loading";

  const refreshStorageStats = async (options: { syncSizeInput?: boolean } = {}) => {
    const [statsResult, categoriesResult, legacyResult] = await Promise.allSettled([
      getCacheStats(),
      getCacheCategoryStats(),
      getLegacyCacheStatus(),
    ]);
    if (statsResult.status === "fulfilled") {
      setCacheStats(statsResult.value);
      if (options.syncSizeInput) {
        setCacheSizeMb(Math.round(statsResult.value.maxBytes / (1024 * 1024)).toString());
      }
    } else {
      setCacheError("Unable to load cache settings.");
    }
    if (categoriesResult.status === "fulfilled") {
      setCategoryStats(categoriesResult.value);
    }
    if (legacyResult.status === "fulfilled") {
      setLegacyStatus(legacyResult.value);
    }
    setArtworkStats(getArtworkCacheStats());
    setLegacyMembershipSummary(getLegacyPlaylistMembershipSummary());
  };

  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      getCacheStats(),
      getCacheCategoryStats(),
      getLegacyCacheStatus(),
    ]).then(([statsResult, categoriesResult, legacyResult]) => {
      if (!active) return;
      if (statsResult.status === "fulfilled") {
        setCacheStats(statsResult.value);
        setCacheSizeMb(Math.round(statsResult.value.maxBytes / (1024 * 1024)).toString());
      } else {
        setCacheError("Unable to load cache settings.");
      }
      if (categoriesResult.status === "fulfilled") {
        setCategoryStats(categoriesResult.value);
      }
      if (legacyResult.status === "fulfilled") {
        setLegacyStatus(legacyResult.value);
      }
      setArtworkStats(getArtworkCacheStats());
      setLegacyMembershipSummary(getLegacyPlaylistMembershipSummary());
    });
    return () => {
      active = false;
    };
  }, [activeTab]);

  useEffect(() => {
    let active = true;
    void getInstalledVersion()
      .then((version) => {
        if (active) setInstalledVersion(version);
      })
      .catch(() => {
        if (active) setInstalledVersion("Unknown");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void LastFmService.getSession()
      .then((session) => {
        if (active) setLastFmSession(session);
      })
      .catch((error) => {
        if (active) {
          setLastFmError(error instanceof Error ? error.message : "Unable to load Last.fm connection.");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!resetSettingsConfirming) return undefined;
    const timeout = window.setTimeout(() => setResetSettingsConfirming(false), 4000);
    return () => window.clearTimeout(timeout);
  }, [resetSettingsConfirming]);

  const handleCheckForUpdates = async () => {
    setUpdateStatus("checking");
    setUpdateResult(null);
    setUpdateError(null);
    setUpdateProgress(null);
    try {
      const update = await checkForUpdates();
      setUpdateResult(update);
      setUpdateStatus(update ? "idle" : "current");
    } catch (error) {
      setUpdateError(getUpdateFailureMessage(error));
      setUpdateStatus("error");
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateResult) return;
    setUpdateStatus("installing");
    setUpdateError(null);
    try {
      await installUpdate(updateResult, setUpdateProgress);
    } catch {
      setUpdateError("Unable to install the update. You can download it from GitHub.");
      setUpdateStatus("error");
    }
  };

  useEffect(() => {
    let active = true;
    void getAutostartEnabled()
      .then((enabled) => {
        if (active) setAutostartEnabledState(enabled);
      })
      .catch(() => {
        if (active) setAutostartError("Unable to load the startup setting.");
      })
      .finally(() => {
        if (active) setAutostartLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleAutostartChange = async (enabled: boolean) => {
    setAutostartLoading(true);
    setAutostartError(null);
    try {
      await setAutostartEnabled(enabled);
      setAutostartEnabledState(enabled);
    } catch {
      setAutostartError("Unable to update the startup setting.");
    } finally {
      setAutostartLoading(false);
    }
  };

  const handleOpenLog = async () => {
    setLogOpening(true);
    setLogError(null);
    try {
      await invoke("open_current_log");
    } catch {
      setLogError("Unable to open the log file.");
    } finally {
      setLogOpening(false);
    }
  };

  const handleResetMiniPlayerPosition = async () => {
    setMiniPlayerResetting(true);
    try {
      await resetMiniPlayerPosition();
    } finally {
      setMiniPlayerResetting(false);
    }
  };

  useEffect(() => {
    setConfirmDeleteLegacy(false);
  }, [activeTab]);

  useEffect(() => {
    if (!legacyStatus?.exists && !legacyMembershipSummary.hasRawKey) {
      setConfirmDeleteLegacy(false);
    }
  }, [legacyStatus, legacyMembershipSummary.hasRawKey]);

  useEffect(() => {
    if (!confirmDeleteLegacy) return undefined;
    const timeout = window.setTimeout(() => setConfirmDeleteLegacy(false), 4000);
    return () => window.clearTimeout(timeout);
  }, [confirmDeleteLegacy]);

  const anyStorageMutationBusy =
    cacheBusy
    || clearingCategoryId !== null
    || cacheSettingsStatus.pending
    || Boolean(legacyBusy);

  const applyCacheLimitMb = async (sizeMb: number) => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    storageMutationInFlightRef.current = true;
    setConfirmDeleteLegacy(false);
    setCacheBusy(true);
    setCacheError(null);
    try {
      const next = await setCacheMaxBytes(sizeMb * 1024 * 1024);
      setCacheStats(next);
      setCacheSizeMb(Math.round(next.maxBytes / (1024 * 1024)).toString());
    } catch {
      setCacheError("Unable to save the cache size.");
    } finally {
      await refreshStorageStats();
      storageMutationInFlightRef.current = false;
      setCacheBusy(false);
    }
  };

  const saveCacheSize = async () => {
    const sizeMb = parseCustomCacheLimitMb(cacheSizeMb);
    if (sizeMb === null) {
      setCacheError(
        `Cache size must be between ${MIN_CACHE_SIZE_MB} MB and ${MAX_CACHE_SIZE_MB / 1024} GB.`,
      );
      return;
    }
    await applyCacheLimitMb(sizeMb);
  };

  const handleClearCache = async () => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    storageMutationInFlightRef.current = true;
    setConfirmDeleteLegacy(false);
    setCacheBusy(true);
    setCacheError(null);
    try {
      clearRecentSearches();
      setCacheStats(await clearCache());
    } catch {
      setCacheError("Unable to clear cached content.");
    } finally {
      await refreshStorageStats();
      storageMutationInFlightRef.current = false;
      setCacheBusy(false);
    }
  };

  const handleClearCategoryGroup = async (group: CacheCategoryGroup) => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    storageMutationInFlightRef.current = true;
    setConfirmDeleteLegacy(false);
    setClearingCategoryId(group.id);
    setCacheError(null);
    try {
      let latestStats: CacheStats | null = null;
      for (const category of group.categories) {
        latestStats = await clearCacheCategory(category);
      }
      if (group.clearsRecentSearches) {
        clearRecentSearches();
      }
      if (latestStats) setCacheStats(latestStats);
    } catch {
      setCacheError(`Unable to clear ${group.label.toLowerCase()}.`);
    } finally {
      await refreshStorageStats();
      storageMutationInFlightRef.current = false;
      setClearingCategoryId(null);
    }
  };

  const handleClearArtworkCache = () => {
    clearArtworkCache();
    setArtworkStats(getArtworkCacheStats());
  };

  const handleToggleSearchBrowseCache = async (enabled: boolean) => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    storageMutationInFlightRef.current = true;
    setConfirmDeleteLegacy(false);
    setCacheError(null);
    try {
      await setCacheSearchAndBrowse(enabled);
      if (!enabled) {
        clearRecentSearches();
      }
    } catch {
      // `setCacheSearchAndBrowse` rolls back and surfaces status.error via `useCacheSettingsStatus`.
    } finally {
      await refreshStorageStats();
      storageMutationInFlightRef.current = false;
    }
  };

  const handleSyncLibraryNow = async () => {
    if (syncingLibrary || libraryState.status === "loading") return;
    setSyncingLibrary(true);
    setLibrarySyncError(null);
    try {
      await libraryController.refresh({ forceRefresh: true, suppressFailure: true });
    } catch (error) {
      setLibrarySyncError(formatRefreshErrorMessage(error, "Unable to sync your library right now."));
    } finally {
      setSyncingLibrary(false);
      await refreshStorageStats();
    }
  };

  const handleMigrateLegacyCache = async () => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    storageMutationInFlightRef.current = true;
    setConfirmDeleteLegacy(false);
    setLegacyBusy("migrating");
    setLegacyError(null);
    setLegacyNotice(null);
    try {
      const outcome = await executeLegacyMigration({
        migrateDisk: migrateLegacyCache,
        getScope: getMembershipAccountScope,
        migrateMembership: migrateLegacyPlaylistMembershipDetailed,
        hadLegacyMembership: legacyMembershipSummary.hasRawKey,
      });
      setLegacyNotice(outcome.notice);
      setLegacyError(outcome.error);
    } finally {
      await refreshStorageStats();
      storageMutationInFlightRef.current = false;
      setLegacyBusy(null);
    }
  };

  const handleDeleteLegacyCache = async () => {
    if (storageMutationInFlightRef.current || anyStorageMutationBusy) return;
    if (!legacyStatus?.exists && !legacyMembershipSummary.hasRawKey) {
      setConfirmDeleteLegacy(false);
      return;
    }
    setLegacyError(null);
    setLegacyNotice(null);
    if (!confirmDeleteLegacy) {
      setConfirmDeleteLegacy(true);
      return;
    }

    setConfirmDeleteLegacy(false);
    storageMutationInFlightRef.current = true;
    setLegacyBusy("deleting");
    try {
      const removedDisk = await deleteLegacyCache();
      clearLegacyPlaylistMembership();
      setLegacyNotice(
        removedDisk
          ? "Deleted old v1 cache and legacy playlist membership."
          : "Cleared legacy playlist membership (no old v1 folder on disk).",
      );
    } catch (error) {
      setLegacyError(
        error instanceof Error ? error.message : "Unable to delete old cache.",
      );
    } finally {
      await refreshStorageStats();
      setConfirmDeleteLegacy(false);
      storageMutationInFlightRef.current = false;
      setLegacyBusy(null);
    }
  };

  const handleClearAllSettings = async () => {
    setResetSettingsError(null);
    if (!resetSettingsConfirming) {
      setResetSettingsConfirming(true);
      return;
    }

    setResetSettingsBusy(true);
    try {
      await onDeleteAllAppData();
      await relaunch().catch(() => {
        window.location.reload();
      });
    } catch {
      setResetSettingsError("Unable to delete all app data.");
      setResetSettingsBusy(false);
      setResetSettingsConfirming(false);
    }
  };

  const handleCreateLocalPlaylist = () => {
    setLocalPlaylistError(null);
    try {
      createLocalPlaylist(localPlaylistName);
      setLocalPlaylistName("");
    } catch (error) {
      setLocalPlaylistError(error instanceof Error ? error.message : "Unable to create local playlist.");
    }
  };

  const handleStartLastFmAuth = async () => {
    setLastFmBusy(true);
    setLastFmError(null);
    try {
      const auth = await LastFmService.startAuth();
      setLastFmAuth(auth);
    } catch (error) {
      setLastFmError(error instanceof Error ? error.message : "Unable to start Last.fm sign-in.");
    } finally {
      setLastFmBusy(false);
    }
  };

  const handleFinishLastFmAuth = async () => {
    if (!lastFmAuth) return;
    setLastFmBusy(true);
    setLastFmError(null);
    try {
      const session = await LastFmService.completeAuth(lastFmAuth.token);
      setLastFmSession(session);
      setLastFmAuth(null);
      setLastFmScrobblingEnabled(true);
    } catch (error) {
      setLastFmError(error instanceof Error ? error.message : "Unable to finish Last.fm sign-in.");
    } finally {
      setLastFmBusy(false);
    }
  };

  const handleDisconnectLastFm = async () => {
    setLastFmBusy(true);
    setLastFmError(null);
    try {
      await LastFmService.disconnect();
      setLastFmSession(null);
      setLastFmAuth(null);
    } catch (error) {
      setLastFmError(error instanceof Error ? error.message : "Unable to disconnect Last.fm.");
    } finally {
      setLastFmBusy(false);
    }
  };

  const handleAddLocalPlaylistPath = (playlistId: string) => {
    setLocalPlaylistError(null);
    const path = localPlaylistPathInputs[playlistId]?.trim() ?? "";
    if (!path) {
      setLocalPlaylistError("Enter a folder path before adding it.");
      return;
    }
    addLocalPlaylistPath(playlistId, path);
    setLocalPlaylistPathInputs((current) => ({ ...current, [playlistId]: "" }));
  };

  const handleBrowseLocalPlaylistPath = async (playlistId: string) => {
    setLocalPlaylistError(null);
    setLocalPlaylistBrowsingId(playlistId);
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Choose music folder",
      });
      if (typeof selected !== "string") return;
      addLocalPlaylistPath(playlistId, selected);
      setLocalPlaylistPathInputs((current) => ({
        ...current,
        [playlistId]: "",
      }));
    } catch {
      setLocalPlaylistError("Unable to open the folder picker.");
    } finally {
      setLocalPlaylistBrowsingId(null);
    }
  };

  const handleShortcutCapture = (
    event: KeyboardEvent<HTMLButtonElement>,
    action: KeyboardShortcutAction,
  ) => {
    if (listeningShortcut !== action) return;

    event.preventDefault();
    event.stopPropagation();

    if (event.code === "Escape") {
      setListeningShortcut(null);
      return;
    }

    const shortcut = captureKeyboardShortcut(event.nativeEvent);
    if (!shortcut) return;

    setKeyboardShortcut(action, shortcut);
    setListeningShortcut(null);
  };

  useEffect(() => {
    if (!listeningShortcut) return undefined;

    const handleShortcutKeyDown = (event: globalThis.KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();

      if (event.code === "Escape") {
        setListeningShortcut(null);
        return;
      }

      const shortcut = captureKeyboardShortcut(event);
      if (!shortcut) return;

      setKeyboardShortcut(listeningShortcut, shortcut);
      setListeningShortcut(null);
    };

    window.addEventListener("keydown", handleShortcutKeyDown, true);
    return () => window.removeEventListener("keydown", handleShortcutKeyDown, true);
  }, [listeningShortcut]);

  const formatBytes = (bytes: number) => {
    if (bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  };

  const categoryGroupTotals = summarizeCategoryGroupStats(categoryStats);
  const currentLimitMb = cacheStats ? Math.round(cacheStats.maxBytes / (1024 * 1024)) : null;
  const lastLibrarySyncAge = formatSyncedAge(libraryState.libraryFreshness?.updatedAtMs ?? null);
  const isLibrarySyncing = syncingLibrary || libraryState.status === "loading";

  return (
    <main className="@container/settings mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col gap-7">
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 @max-4xl/settings:flex-col @max-4xl/settings:items-stretch">
        <div className="flex flex-col gap-1">
          <h1>Settings</h1>
          <p className="text-sm text-muted-foreground">
            Manage your account, library, appearance, and window behaviour.
          </p>
        </div>

        {/*
          Card pills rather than the bare text links these were: at text weight they read as
          part of the description above and were routinely missed. They stay unfilled so they
          still sit below the category nav in the hierarchy.
        */}
        <div className="flex flex-wrap items-center justify-end gap-2 @max-4xl/settings:justify-start">
          <div className="w-72 max-w-full @max-4xl/settings:w-full">
            <SettingsSearch query={settingsQuery} onQueryChange={setSettingsQuery} />
          </div>
          <ExternalLinkButton
            icon={<StarIcon size={16} aria-hidden="true" />}
            label="Star on GitHub"
            url={GITHUB_REPOSITORY_URL}
          />
          <ExternalLinkButton
            icon={<BugIcon size={16} aria-hidden="true" />}
            label="Report an issue"
            url={GITHUB_NEW_ISSUE_URL}
          />
        </div>
      </header>

      {/* The category rail follows this pane's width, not the application viewport: an embedded
          or scaled Settings pane can be narrow even on a wide desktop window. */}
      <div className="flex min-h-0 w-full flex-1 items-start justify-center gap-10 @max-4xl/settings:flex-col @max-4xl/settings:items-stretch @max-4xl/settings:gap-4">
        <nav
          className="sticky top-0 flex w-56 shrink-0 flex-col gap-0.5 @max-4xl/settings:relative @max-4xl/settings:w-full @max-4xl/settings:flex-row @max-4xl/settings:overflow-x-auto @max-4xl/settings:rounded-xl @max-4xl/settings:bg-card/50 @max-4xl/settings:p-1"
          role="tablist"
          aria-label="Settings categories"
        >
          {SETTINGS_TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "group/tab relative flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors @max-4xl/settings:shrink-0 @max-4xl/settings:px-2.5 @max-4xl/settings:py-2",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isActive ? "text-foreground" : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
                )}
              >
                {isActive && (
                  <motion.span
                    layoutId="settings-tab-active"
                    transition={{ type: "spring", stiffness: 520, damping: 42 }}
                    className="absolute inset-0 -z-10 rounded-xl bg-card"
                  />
                )}
                <span
                  className={cn(
                    "grid size-8 shrink-0 place-items-center rounded-lg transition-colors",
                    isActive ? "bg-primary/15 text-primary" : "bg-card/70 text-muted-foreground",
                  )}
                >
                  <Icon size={17} aria-hidden="true" />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{tab.label}</span>
                  <span className="block truncate text-xs text-muted-foreground @max-4xl/settings:hidden">
                    {tab.description}
                  </span>
                </span>
              </button>
            );
          })}
        </nav>

        <div className="flex min-h-0 w-full min-w-0 max-w-2xl flex-1 flex-col @max-4xl/settings:max-w-none">
          {settingsQuery.trim() ? (
            <SettingsSearchResults
              query={settingsQuery}
              onSelect={(tab) => {
                setActiveTab(tab);
                setSettingsQuery("");
              }}
            />
          ) : (
            <>
              {activeTab === "about" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="About settings">
                  <section className={SETTINGS_CARD} aria-labelledby="account-settings-title">
                    <SettingsCardHeader
                      title="Account"
                      titleId="account-settings-title"
                      icon={<UserIcon size={18} aria-hidden="true" />}
                      description={isSignedIn ? "Signed in to YouTube Music" : "No account connected"}
                      status={
                        <span className={isSignedIn ? "text-primary" : "text-muted-foreground"}>
                          {isSignedIn ? "Connected" : "Signed out"}
                        </span>
                      }
                    />

                    {/* `justify-between` with a `min-w-0 flex-1` text column: without both, the name
                and description push the sign-out button off the right edge on long channel
                names instead of truncating. */}
                    <div className="flex items-center justify-between gap-3">
                      <AccountAvatar artworkUrl={account?.artworkUrl} className="size-11" iconSize={26} />

                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-base font-medium text-foreground">
                          {isSignedIn ? account?.name || "YouTube Music" : "Not signed in"}
                        </span>
                        <span className="truncate text-sm text-muted-foreground">
                          {isSignedIn
                            ? `Session confirmed ${formatSessionAge(libraryState.sessionConfirmedAt)}.`
                            : "Sign in to load your library."}
                        </span>
                      </div>

                      {isSignedIn ? (
                        <button
                          className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          type="button"
                          onClick={() => void libraryController.signOut()}
                        >
                          <LogoutIcon size={18} />
                          Sign out
                        </button>
                      ) : (
                        <GoogleSignInButton
                          isBusy={authBusy}
                          onClick={() => void onSignIn()}
                        />
                      )}
                    </div>

                    {/* Separate Google logins, not channels — always shown once signed in, since this
                is where a second account gets added, not just switched to. */}
                    {isSignedIn && (
                      <div className="flex flex-col gap-1.5 border-t border-border pt-4">
                        <GoogleAccountSwitcher
                          libraryController={libraryController}
                          showSingle
                          allowRemove
                          label="Accounts"
                        />
                        <AddGoogleAccountButton disabled={authBusy} onClick={() => void onSignIn()} />
                      </div>
                    )}

                    {/* Renders nothing unless the account actually has more than one channel. */}
                    {isSignedIn && (
                      <div className="flex flex-col gap-1.5 border-t border-border pt-4">
                        <AccountSwitcher libraryController={libraryController} showSingle label="Channel" />
                      </div>
                    )}

                    {libraryState.error && <p className="text-sm text-destructive">{libraryState.error}</p>}
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="lastfm-settings-title">
                    <SettingsCardHeader
                      title="Last.fm"
                      titleId="lastfm-settings-title"
                      icon={<LastFmIcon size={18} aria-hidden="true" />}
                      description={
                        lastFmSession
                          ? `Connected as ${lastFmSession.username}`
                          : "Connect Last.fm to scrobble your listening history."
                      }
                      status={
                        <span className={lastFmSession ? "text-primary" : "text-muted-foreground"}>
                          {lastFmSession ? "Connected" : "Signed out"}
                        </span>
                      }
                    />

                    <SettingToggle
                      title="Use Last.fm"
                      isNew
                      description="Off hides every Last.fm button and setting, and stops scrobbling."
                      checked={!lastFmHidden}
                      onCheckedChange={(enabled) => setLastFmHidden(!enabled)}
                    />

                    {!lastFmHidden && (
                      <div className="flex flex-col gap-5">
                        <SettingToggle
                          title="Scrobble plays"
                          description="Send now playing updates and scrobbles after a track reaches the Last.fm listening threshold."
                          checked={lastFmSession ? lastFmScrobblingEnabled : false}
                          disabled={!lastFmSession}
                          onCheckedChange={setLastFmScrobblingEnabled}
                        />

                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                            <strong>Account connection</strong>
                            <span>
                              {lastFmAuth
                                ? "Approve the connection in your browser, then finish it here."
                                : lastFmSession
                                  ? "Disconnecting stops future Last.fm updates from this app."
                                  : "A browser window will open so you can approve this app on Last.fm."}
                            </span>
                          </span>
                          {lastFmSession ? (
                            <button
                              className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              type="button"
                              disabled={lastFmBusy}
                              onClick={() => void handleDisconnectLastFm()}
                            >
                              <LastFmIcon size={18} />
                              {lastFmBusy ? "Disconnecting..." : "Disconnect"}
                            </button>
                          ) : lastFmAuth ? (
                            <button
                              className="flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              type="button"
                              disabled={lastFmBusy}
                              onClick={() => void handleFinishLastFmAuth()}
                            >
                              <LastFmIcon size={18} />
                              {lastFmBusy ? "Finishing..." : "Finish connection"}
                            </button>
                          ) : (
                            <button
                              className="flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              type="button"
                              disabled={lastFmBusy}
                              onClick={() => void handleStartLastFmAuth()}
                            >
                              <LastFmIcon size={18} />
                              {lastFmBusy ? "Opening..." : "Connect Last.fm"}
                            </button>
                          )}
                        </div>

                        {lastFmError && <p className="text-sm text-destructive">{lastFmError}</p>}
                      </div>
                    )}
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="discord-settings-title">
                    <h2 className="text-lg font-semibold text-foreground" id="discord-settings-title">
                      Discord
                    </h2>

                    <div className="flex flex-col gap-5">
                      <SettingToggle
                        title="Show what you're playing"
                        description="Publishes the current track, artist and artwork to your Discord profile. Turning this off clears whatever is showing there now."
                        checked={discordPresenceEnabled}
                        onCheckedChange={(enabled) => void DiscordRpcService.setEnabled(enabled)}
                      />
                      <SettingToggle
                        title="Hide status when paused"
                        description="Clear your Discord Rich Presence while playback is paused. It returns when playback resumes."
                        checked={discordHideWhenPaused}
                        disabled={!discordPresenceEnabled}
                        onCheckedChange={(hidden) => void DiscordRpcService.setHideWhenPaused(hidden)}
                      />
                    </div>
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="about-settings-title">
                    <h2 className="text-lg font-semibold text-foreground" id="about-settings-title">
                      About
                    </h2>

                    <div className="flex flex-col gap-5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <strong>Updates</strong>
                          <span>
                            Installed version: {
                              installedVersion
                                ? installedVersion === "Unknown" ? installedVersion : `v${installedVersion}`
                                : "Loading..."
                            }
                          </span>
                        </span>
                        <button
                          className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          type="button"
                          disabled={updateStatus === "checking"}
                          onClick={() => void handleCheckForUpdates()}
                        >
                          <RefreshIcon size={18} />
                          {updateStatus === "checking" ? "Checking..." : "Check for updates"}
                        </button>
                      </div>

                      {updateResult && (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-background/40 px-4 py-3 text-sm">
                          <span className="text-foreground">
                            {updateStatus === "installing"
                              ? updateProgress?.percent !== undefined
                                ? `Downloading version ${updateResult.version}: ${updateProgress.percent}%`
                                : `Preparing version ${updateResult.version}...`
                              : `Version ${updateResult.version} is available.`}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            {updateResult.canInstall && (
                              <button
                                className="flex min-h-9 items-center gap-2 rounded-full bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                type="button"
                                disabled={updateStatus === "installing"}
                                onClick={() => void handleInstallUpdate()}
                              >
                                {updateStatus === "installing" ? "Installing..." : "Install"}
                              </button>
                            )}
                            {/* The one link where a silent failure strands the user: if this cannot
                        open, they have no other route to the download. */}
                            <ExternalLinkButton
                              label={updateResult.canInstall ? "View changes" : "Download"}
                              url={updateResult.releaseUrl}
                              className="px-4 py-2"
                            />
                          </div>
                        </div>
                      )}
                      {updateStatus === "current" && (
                        <p className="text-sm text-muted-foreground">You are up to date.</p>
                      )}
                      {updateStatus === "error" && (
                        <p className="text-sm text-destructive">{updateError}</p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <strong>Quick start</strong>
                          <span>Replay the guided introduction.</span>
                        </span>
                        <button
                          className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          type="button"
                          onClick={onRestartOnboarding}
                        >
                          <RefreshIcon size={18} />
                          Start onboarding
                        </button>
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {activeTab === "system" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="Library settings">
                  <section className={SETTINGS_CARD} aria-labelledby="library-local-title">
                    <SettingsCardHeader
                      title="Local music"
                      titleId="library-local-title"
                      icon={<FolderIcon size={18} aria-hidden="true" />}
                      description="Folders on this computer, scanned into playlists."
                    />

                    <div className="flex flex-col gap-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <strong>Local playlists</strong>
                          <span>Create playlists from folders on this computer.</span>
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            className={cn(SETTINGS_FIELD, "h-9 w-44")}
                            type="text"
                            value={localPlaylistName}
                            placeholder="Playlist name"
                            aria-label="Local playlist name"
                            onChange={(event) => setLocalPlaylistName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") handleCreateLocalPlaylist();
                            }}
                          />
                          <button
                            className="flex min-h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full bg-card px-4 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            type="button"
                            onClick={handleCreateLocalPlaylist}
                          >
                            <FolderAddIcon size={16} aria-hidden="true" />
                            Create
                          </button>
                        </div>
                      </div>

                      {localPlaylistError && <p className="text-sm text-destructive">{localPlaylistError}</p>}

                      {localPlaylists.length > 0 && (
                        <div className="flex flex-col gap-2">
                          {localPlaylists.map((playlist) => (
                            <div className="flex flex-col gap-2 rounded-xl bg-background/40 px-4 py-3 text-sm" key={playlist.id}>
                              <div className="flex items-center justify-between gap-3">
                                <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                                  <FolderIcon size={17} className="shrink-0 text-primary" aria-hidden="true" />
                                  <span className="truncate">{playlist.name}</span>
                                </span>
                                <button
                                  className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  type="button"
                                  onClick={() => deleteLocalPlaylist(playlist.id)}
                                >
                                  <TrashIcon size={15} aria-hidden="true" />
                                  Delete
                                </button>
                              </div>

                              <div className="flex items-center gap-2">
                                <input
                                  className={cn(SETTINGS_FIELD, "h-9 flex-1")}
                                  type="text"
                                  value={localPlaylistPathInputs[playlist.id] ?? ""}
                                  placeholder="/Users/name/Music"
                                  aria-label={`Folder path for ${playlist.name}`}
                                  onChange={(event) => setLocalPlaylistPathInputs((current) => ({
                                    ...current,
                                    [playlist.id]: event.target.value,
                                  }))}
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter") handleAddLocalPlaylistPath(playlist.id);
                                  }}
                                />
                                <Tooltip content="Browse for folder" side="top">
                                  <button
                                    type="button"
                                    className="grid size-9 shrink-0 place-items-center rounded-full bg-card text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                    disabled={localPlaylistBrowsingId === playlist.id}
                                    aria-label={`Browse for a folder for ${playlist.name}`}
                                    onClick={() => void handleBrowseLocalPlaylistPath(playlist.id)}
                                  >
                                    <FolderOpenIcon size={17} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <button
                                  className="flex min-h-9 shrink-0 items-center justify-center rounded-full bg-card px-4 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                  type="button"
                                  onClick={() => handleAddLocalPlaylistPath(playlist.id)}
                                >
                                  Add
                                </button>
                              </div>

                              {playlist.paths.length > 0 ? (
                                <div className="flex flex-col gap-1.5">
                                  {playlist.paths.map((path) => (
                                    <div className="flex items-center justify-between gap-3 rounded-lg bg-background/40 px-3 py-1.5 text-xs" key={path}>
                                      <span className="min-w-0 truncate text-muted-foreground">{path}</span>
                                      <Tooltip content="Remove folder" side="left">
                                        <button
                                          type="button"
                                          className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                          aria-label={`Remove ${path}`}
                                          onClick={() => removeLocalPlaylistPath(playlist.id, path)}
                                        >
                                          <TrashIcon size={14} aria-hidden="true" />
                                        </button>
                                      </Tooltip>
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <p className="px-1 py-1.5 text-xs text-muted-foreground">No paths added yet.</p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="library-storage-title">
                    <SettingsCardHeader
                      title="Storage & Cache"
                      titleId="library-storage-title"
                      icon={<DownloadIcon size={18} aria-hidden="true" />}
                      description="Sync freshness, memory budgets, category usage, and offline downloads."
                    />

                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-background/40 px-4 py-3">
                      <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                        <strong>Library sync</strong>
                        <span>
                          {isLibrarySyncing
                            ? "Syncing YouTube Music library..."
                            : lastLibrarySyncAge
                              ? `Last synced ${lastLibrarySyncAge}.`
                              : libraryState.library
                                ? "Loaded from local cache."
                                : "Not synced yet."}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="flex items-center gap-2 rounded-full bg-card px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        disabled={isLibrarySyncing || libraryState.status === "signed-out"}
                        onClick={() => void handleSyncLibraryNow()}
                      >
                        {isLibrarySyncing ? (
                          <SpinnerSteps size={16} color="currentColor" />
                        ) : (
                          <RefreshIcon size={16} aria-hidden="true" />
                        )}
                        <span>{isLibrarySyncing ? "Syncing..." : "Sync library now"}</span>
                      </button>
                    </div>
                    {librarySyncError && <p className="text-sm text-destructive">{librarySyncError}</p>}

                    <SettingRow
                      title="Sync & freshness profile"
                      description={
                        cacheSettings.syncProfile === "balanced"
                          ? "Balanced (~5m)"
                          : cacheSettings.syncProfile === "eco"
                            ? "Eco (battery & data saver)"
                            : "Fresh (frequent updates)"
                      }
                      tooltip={
                        <div className="flex flex-col gap-1 text-left">
                          {SYNC_PROFILE_OPTIONS.map((option) => (
                            <span key={option.value}>
                              <strong>{option.label}:</strong> {option.description}
                            </span>
                          ))}
                        </div>
                      }
                    >
                      {(labelId) => (
                        <Select
                          className="w-48 max-w-full"
                          value={cacheSettings.syncProfile}
                          onValueChange={(value) =>
                            updateCacheSettings({ syncProfile: value as CacheSyncProfile })}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {SYNC_PROFILE_OPTIONS.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                    <div className="flex flex-col gap-3 py-1">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <span className="flex items-center gap-1.5">
                            <strong className="text-sm font-medium text-foreground">Disk cache limit</strong>
                            <InfoTooltip
                              label="Disk cache limit details"
                              content={`Choose a preset or custom limit between ${MIN_CACHE_SIZE_MB} MB and ${MAX_CACHE_SIZE_MB / 1024} GB. Least recently used entries evict automatically above limit.`}
                            />
                          </span>
                          <span className="tabular-nums">
                            {cacheStats
                              ? `${formatBytes(cacheStats.usedBytes)} of ${formatBytes(cacheStats.maxBytes)} · ${cacheStats.entryCount} items`
                              : "Loading..."}
                          </span>
                        </span>

                        <div className="flex flex-wrap items-center gap-2">
                          <span className="flex h-9 w-28 items-center gap-1.5 rounded-lg bg-background px-2.5 text-sm text-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/60">
                            <input
                              className="w-full min-w-0 bg-transparent tabular-nums outline-none"
                              type="number"
                              min={MIN_CACHE_SIZE_MB}
                              max={MAX_CACHE_SIZE_MB}
                              step={64}
                              value={cacheSizeMb}
                              disabled={anyStorageMutationBusy}
                              aria-label="Custom disk cache size in megabytes"
                              onChange={(event) => setCacheSizeMb(event.target.value)}
                            />
                            <span className="shrink-0 text-xs text-muted-foreground">MB</span>
                          </span>
                          <button
                            className="flex min-h-9 shrink-0 items-center justify-center rounded-full bg-card px-4 py-1.5 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            type="button"
                            disabled={anyStorageMutationBusy}
                            onClick={() => void saveCacheSize()}
                          >
                            Save
                          </button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Cache size presets">
                        {CACHE_SIZE_PRESETS.map((preset) => {
                          const isActive = currentLimitMb === preset.mb;
                          return (
                            <button
                              key={preset.mb}
                              type="button"
                              disabled={anyStorageMutationBusy}
                              aria-pressed={isActive}
                              onClick={() => void applyCacheLimitMb(preset.mb)}
                              className={cn(
                                "rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                isActive
                                  ? "bg-primary text-primary-foreground"
                                  : "bg-card text-muted-foreground hover:bg-muted hover:text-foreground",
                              )}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {cacheStats && !cacheStats.writable && (
                      <p className="rounded-xl bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">
                        {cacheStats.writeError
                          ? `Cache folder is read-only (${cacheStats.writeError}). Using memory-only fallback for this session.`
                          : "Cache folder is read-only. Using memory-only fallback for this session."}
                      </p>
                    )}

                    <SettingToggle
                      title="Trim memory on minimize"
                      description="Release temporary caches when minimized."
                      tooltip="Releases proxied artwork blobs, continuation sessions, and index buffers when the window minimizes or hides."
                      checked={cacheSettings.trimMemoryOnMinimize}
                      onCheckedChange={(checked) => updateCacheSettings({ trimMemoryOnMinimize: checked })}
                    />

                    <SettingRow
                      title="Artwork blob limit"
                      description={
                        cacheSettings.artworkMaxBlobMb === null
                          ? `Auto (${effectiveCacheSettings.artworkMaxBlobMb} MB${paperPcMode ? " · Paper-PC" : ""})`
                          : `${cacheSettings.artworkMaxBlobMb} MB limit`
                      }
                      tooltip="Caps in-memory proxied artwork blobs before oldest cached images fall back cleanly."
                    >
                      {(labelId) => (
                        <Select
                          className="w-48 max-w-full"
                          value={
                            cacheSettings.artworkMaxBlobMb === null
                              ? "auto"
                              : String(cacheSettings.artworkMaxBlobMb)
                          }
                          onValueChange={(value) =>
                            updateCacheSettings({
                              artworkMaxBlobMb:
                                value === "auto" ? null : (Number(value) as ArtworkBlobMbOption),
                            })}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto">
                              Auto ({paperPcMode ? "4 MB" : "16 MB"})
                            </SelectItem>
                            {ARTWORK_BLOB_MB_OPTIONS.map((mb) => (
                              <SelectItem key={mb} value={String(mb)}>
                                {mb} MB
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                    <SettingToggle
                      title="JS view memo"
                      description={
                        paperPcMode ? "Disabled in Paper-PC mode." : "4 MB in-memory view cache."
                      }
                      tooltip="Keeps a small 4 MB in-memory LRU of recently parsed views for faster tab switching."
                      checked={effectiveCacheSettings.jsViewMemoEnabled}
                      disabled={paperPcMode}
                      onCheckedChange={(checked) => updateCacheSettings({ jsViewMemoEnabled: checked })}
                    />

                    <div className="flex flex-col gap-1.5">
                      <SettingRow
                        title="Cache search queries & browse pages"
                        description="Store recent searches & browse feeds."
                        tooltip="Turning this off immediately deletes cached search & browse entries (including recent searches) and blocks future writes."
                        disabled={anyStorageMutationBusy}
                      >
                        {(labelId) => (
                          <div className="flex items-center gap-2">
                            {cacheSettingsStatus.pending && (
                              <SpinnerSteps size={14} color="currentColor" />
                            )}
                            <Switch
                              checked={cacheSettings.cacheSearchAndBrowse}
                              disabled={anyStorageMutationBusy}
                              onCheckedChange={(checked) => void handleToggleSearchBrowseCache(checked)}
                              aria-labelledby={labelId}
                            />
                          </div>
                        )}
                      </SettingRow>
                      {cacheSettingsStatus.error && (
                        <p className="text-sm text-destructive">{cacheSettingsStatus.error}</p>
                      )}
                    </div>

                    <div className="flex flex-col gap-2.5 pt-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-medium text-foreground">Usage by category</span>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {CACHE_CATEGORY_GROUPS.map((group) => {
                          const groupStat = categoryGroupTotals[group.id];
                          const isGroupBusy = anyStorageMutationBusy;
                          return (
                            <div
                              key={group.id}
                              className="flex items-center justify-between gap-3 rounded-xl bg-background/40 px-4 py-2.5"
                            >
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="flex items-center gap-1.5">
                                  <span className="text-sm font-medium text-foreground">{group.label}</span>
                                  <InfoTooltip content={group.description} label={`${group.label} details`} />
                                </span>
                                <span className="text-xs tabular-nums text-muted-foreground">
                                  {formatBytes(groupStat.usedBytes)} · {groupStat.entryCount}{" "}
                                  {groupStat.entryCount === 1 ? "item" : "items"}
                                </span>
                              </span>
                              <button
                                type="button"
                                disabled={isGroupBusy || groupStat.entryCount === 0}
                                onClick={() => void handleClearCategoryGroup(group)}
                                className="flex min-h-8 shrink-0 items-center justify-center rounded-full bg-card px-3.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {clearingCategoryId === group.id ? "Clearing..." : "Clear"}
                              </button>
                            </div>
                          );
                        })}
                        <div className="flex items-center justify-between gap-3 rounded-xl bg-background/40 px-4 py-2.5">
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex items-center gap-1.5">
                              <span className="text-sm font-medium text-foreground">Artwork (memory)</span>
                              <InfoTooltip
                                label="Artwork memory details"
                                content="In-memory resolved artwork URLs and proxied blob URLs."
                              />
                            </span>
                            <span className="text-xs tabular-nums text-muted-foreground">
                              {artworkStats.entryCount} resolved · {formatBytes(artworkStats.blobBytes)} of{" "}
                              {formatBytes(artworkStats.maxBlobBytes)} blobs ({artworkStats.blobCount} proxied)
                            </span>
                          </span>
                          <button
                            type="button"
                            disabled={artworkStats.entryCount === 0}
                            onClick={handleClearArtworkCache}
                            className="flex min-h-8 shrink-0 items-center justify-center rounded-full bg-card px-3.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-background/40 px-4 py-3">
                      <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                        <span className="flex items-center gap-1.5">
                          <strong className="text-sm font-medium text-foreground">Clear all cache</strong>
                          <InfoTooltip
                            label="What Clear all cache keeps"
                            content="Removes cached API metadata and in-memory artwork blobs. Offline downloads, account sessions, local playlists, and play history/dislikes are preserved."
                          />
                        </span>
                        <span>Cached metadata and in-memory artwork blobs.</span>
                      </span>
                      <button
                        className="flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-full px-4 py-1.5 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        type="button"
                        disabled={anyStorageMutationBusy}
                        onClick={() => void handleClearCache()}
                      >
                        <TrashIcon size={16} aria-hidden="true" />
                        Clear cache
                      </button>
                    </div>

                    {cacheError && <p className="text-sm text-destructive">{cacheError}</p>}

                    <div className="flex flex-col gap-2.5 rounded-xl bg-background/40 px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <span className="flex items-center gap-1.5">
                            <strong className="text-sm font-medium text-foreground">Legacy cache (v1)</strong>
                            <InfoTooltip
                              label="Legacy cache details"
                              content="Migrating copies reusable public tracks, lyrics, and translations from data-cache-v1 (and playlist membership when signed in) into v2 without modifying v1. Deleting v1 is independent."
                            />
                          </span>
                          <span className="tabular-nums">
                            {legacyStatus === null
                              ? "Checking for old v1 cache..."
                              : legacyStatus.exists
                                ? `${formatBytes(legacyStatus.usedBytes)} · ${legacyStatus.entryCount} ${legacyStatus.entryCount === 1 ? "entry" : "entries"} on disk`
                                : "No legacy v1 cache folder on disk."}
                            {legacyMembershipSummary.count > 0
                              ? ` · ${legacyMembershipSummary.count} membership ${legacyMembershipSummary.count === 1 ? "track" : "tracks"}`
                              : legacyMembershipSummary.corrupt
                                ? " · Unreadable membership key"
                                : legacyMembershipSummary.storageError
                                  ? " · Storage unavailable"
                                  : ""}
                          </span>
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={
                              anyStorageMutationBusy
                              || ((!legacyStatus || !legacyStatus.exists || legacyStatus.entryCount === 0)
                                && legacyMembershipSummary.count === 0)
                            }
                            onClick={() => void handleMigrateLegacyCache()}
                            className="flex min-h-8 items-center justify-center gap-2 rounded-full bg-card px-3.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {legacyBusy === "migrating" && (
                              <SpinnerSteps size={13} color="currentColor" />
                            )}
                            <span>
                              {legacyBusy === "migrating" ? "Migrating..." : "Migrate old cache"}
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={
                              anyStorageMutationBusy
                              || ((!legacyStatus || !legacyStatus.exists)
                                && !legacyMembershipSummary.hasRawKey)
                            }
                            onClick={() => void handleDeleteLegacyCache()}
                            className={cn(
                              "flex min-h-8 items-center justify-center gap-1.5 rounded-full px-3.5 py-1 text-xs font-medium transition-colors disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              confirmDeleteLegacy
                                ? "bg-destructive/15 text-destructive"
                                : "text-destructive hover:bg-destructive/10",
                            )}
                          >
                            <TrashIcon size={14} aria-hidden="true" />
                            <span>
                              {legacyBusy === "deleting"
                                ? "Deleting..."
                                : confirmDeleteLegacy
                                  ? "Click again to delete"
                                  : "Delete old cache"}
                            </span>
                          </button>
                        </div>
                      </div>
                      {legacyNotice && <p className="text-xs text-muted-foreground">{legacyNotice}</p>}
                      {legacyError && <p className="text-xs text-destructive">{legacyError}</p>}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                        <strong>Downloads</strong>
                        <span>
                          {offlineState.usedBytes > 0 || Object.keys(offlineState.entries).length > 0
                            ? `${Object.keys(offlineState.entries).length} songs · ${formatBytes(offlineState.usedBytes)}`
                            : "No songs downloaded yet."}
                          {offlineState.downloadingId
                            ? offlineState.progress !== null
                              ? ` · downloading ${offlineState.progress}%`
                              : " · downloading"
                            : ""}
                          {offlineState.queued.length > 0
                            ? ` · ${offlineState.queued.length} queued`
                            : ""}
                        </span>
                      </span>
                      <div className="flex flex-wrap items-end gap-2">
                        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                          Maximum size
                          <span className="flex h-9 w-28 items-center gap-1.5 rounded-lg bg-background px-2.5 text-sm text-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/60">
                            <input
                              className="w-full min-w-0 bg-transparent outline-none"
                              type="number"
                              min={1}
                              max={512}
                              value={Math.round(offlineMaxGb)}
                              onChange={(event) => {
                                const next = Number(event.target.value);
                                if (!Number.isFinite(next)) return;
                                setOfflineMaxGb(next);
                                setOfflineMaxBytes(Math.max(1, next) * 1024 ** 3);
                              }}
                              aria-label="Maximum download size in gigabytes"
                            />
                            <span className="shrink-0 text-xs text-muted-foreground">GB</span>
                          </span>
                        </label>
                        <button
                          className="flex min-h-9 items-center gap-2 rounded-full px-4 py-1.5 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          type="button"
                          disabled={clearingDownloads || Object.keys(offlineState.entries).length === 0}
                          onClick={() => {
                            setClearingDownloads(true);
                            void removeAllDownloads().finally(() => setClearingDownloads(false));
                          }}
                        >
                          <TrashIcon size={18} />
                          {clearingDownloads ? "Removing..." : "Remove all"}
                        </button>
                      </div>
                    </div>

                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="library-quality-title">
                    <SettingsCardHeader
                      title="Quality"
                      titleId="library-quality-title"
                      icon={<PlayIcon size={18} aria-hidden="true" />}
                      description="Bitrate picked when a track is streamed or saved."
                    />

                    <SettingRow
                      title="Streaming quality"
                      description="Applies to songs played over the network. Lower uses less data."
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={streamingQuality}
                          onValueChange={(value) => setStreamingQuality(value as AudioQuality)}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(Object.keys(AUDIO_QUALITY_LABELS) as AudioQuality[]).map((quality) => (
                              <SelectItem key={quality} value={quality}>
                                {AUDIO_QUALITY_LABELS[quality]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>


                    <SettingRow
                      title="Download quality"
                      description="Applies to songs saved for offline. Higher sounds better and uses more disk."
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={downloadQuality}
                          onValueChange={(value) => setDownloadQuality(value as AudioQuality)}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(Object.keys(AUDIO_QUALITY_LABELS) as AudioQuality[]).map((quality) => (
                              <SelectItem key={quality} value={quality}>
                                {AUDIO_QUALITY_LABELS[quality]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                    <SettingToggle
                      title="Download songs you play often"
                      isNew
                      description={`Saves a song for offline after ${AUTO_DOWNLOAD_PLAYS} plays. Progress shows on the downloads button.`}
                      checked={autoDownload}
                      onCheckedChange={setAutoDownload}
                    />
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="library-lyrics-title">
                    <SettingsCardHeader
                      title="Lyrics"
                      titleId="library-lyrics-title"
                      icon={<LyricsIcon size={18} aria-hidden="true" />}
                      description="Where lyrics come from and how they read."
                    />

                    <SettingRow
                      title="Translate lyrics"
                      description="Shows a translation, or the words in Latin letters, under each line. Sends the lyrics to Google Translate."
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={lyricsTranslationLang}
                          onValueChange={setLyricsTranslationLang}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={TRANSLATION_OFF}>Off</SelectItem>
                            <SelectItem value={TRANSLATION_ROMANIZED} textValue="Romanized">
                              <span className="flex items-center gap-2">
                                Romanized <NewBadge />
                              </span>
                            </SelectItem>
                            {TRANSLATION_LANGUAGES.map((code) => (
                              <SelectItem key={code} value={code}>
                                {getLanguageLabel(code)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>


                    <SettingToggle
                      title="Music video background"
                      isNew
                      description="Plays the song's video, muted, behind the lyrics. Loads a second YouTube player, about 90 MB."
                      checked={musicVideoEnabled}
                      onCheckedChange={setMusicVideoEnabled}
                    />

                    {musicVideoEnabled && (
                      <>
                        <SettingToggle
                          title="Blur the video"
                          isNew
                          description="Softens it into a backdrop. Off shows it sharp."
                          checked={musicVideoBlur}
                          onCheckedChange={setMusicVideoBlur}
                        />

                        <SettingRow
                          title="Video sync"
                          isNew
                          description={`${musicVideoOffsetMs > 0 ? "+" : ""}${musicVideoOffsetMs} ms. Positive shows the video later than the sound.`}
                        >
                          {() => (
                            <RangeSlider
                              className="w-52 max-w-full"
                              value={musicVideoOffsetMs}
                              min={-MAX_VIDEO_OFFSET_MS}
                              max={MAX_VIDEO_OFFSET_MS}
                              step={50}
                              showTicks={false}
                              onValueChange={setMusicVideoOffsetMs}
                              aria-label="Video sync offset"
                            />
                          )}
                        </SettingRow>
                      </>
                    )}

                    <SettingRow
                      title="Lyrics text size"
                      description="Scales the lyrics screen. The size still adapts to the window on top of this."
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={String(lyricsFontScale)}
                          onValueChange={(value) => setLyricsFontScale(Number(value))}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {LYRICS_FONT_SCALES.map((option) => (
                              <SelectItem key={option.value} value={String(option.value)}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>


                    <SettingRow
                      title="Preferred lyrics source"
                      description="Tried first when a song opens. If it has nothing for that song, the others still run."
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={preferredLyricsSource}
                          onValueChange={setPreferredLyricsSourceId}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={AUTO_LYRICS_SOURCE}>Automatic</SelectItem>
                            {LYRICS_SOURCES.map((source) => (
                              <SelectItem key={source.id} value={source.id}>
                                {source.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="library-system-title">
                    <SettingsCardHeader
                      title="System"
                      titleId="library-system-title"
                      icon={<SettingsIcon size={18} aria-hidden="true" />}
                      description="How Zuno behaves outside the window."
                    />

                    <SettingToggle
                      title="Launch at startup"
                      description="Start Zuno when your computer starts."
                      checked={autostartEnabled}
                      disabled={autostartLoading}
                      onCheckedChange={(checked) => void handleAutostartChange(checked)}
                    />

                    {autostartError && <p className="text-sm text-destructive">{autostartError}</p>}

                    <SettingToggle
                      title="Remember window size and location"
                      description="Reopen the main window with its last size and screen position."
                      checked={mainWindowGeometryPersistenceEnabled}
                      onCheckedChange={setMainWindowGeometryPersistenceEnabled}
                    />


                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="library-trouble-title">
                    <SettingsCardHeader
                      title="Troubleshooting"
                      titleId="library-trouble-title"
                      icon={<BugIcon size={18} aria-hidden="true" />}
                      description="Diagnostics, and the irreversible reset."
                    />

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                        <strong>Application log</strong>
                        <span>Open the current log file for sharing or troubleshooting.</span>
                      </span>
                      <button
                        className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        type="button"
                        disabled={logOpening}
                        onClick={() => void handleOpenLog()}
                      >
                        <LogFileIcon size={18} />
                        {logOpening ? "Opening..." : "Open log"}
                      </button>
                    </div>

                    {logError && <p className="text-sm text-destructive">{logError}</p>}


                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                        <strong>Delete all app data</strong>
                        <span>Reset settings, cache, account, queue, tabs, onboarding, and local data.</span>
                      </span>
                      <button
                        className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        type="button"
                        disabled={resetSettingsBusy}
                        onClick={() => void handleClearAllSettings()}
                      >
                        <TrashIcon size={18} />
                        {resetSettingsBusy
                          ? "Deleting..."
                          : resetSettingsConfirming
                            ? "Press again to confirm"
                            : "Delete everything"}
                      </button>
                    </div>

                    {resetSettingsError && <p className="text-sm text-destructive">{resetSettingsError}</p>}
                  </section>
                </div>
              )}

              {activeTab === "shortcuts" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="Keyboard shortcut settings">
                  <section className={SETTINGS_CARD} aria-labelledby="keyboard-shortcuts-settings-title">
                    <h2
                      className="text-lg font-semibold text-foreground"
                      id="keyboard-shortcuts-settings-title"
                    >
                      Keyboard shortcuts
                    </h2>

                    <div className="flex flex-col gap-5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                          <strong>Reset shortcuts</strong>
                          <span>Restore every keyboard shortcut to its default.</span>
                        </span>
                        <button
                          className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          type="button"
                          onClick={resetKeyboardShortcuts}
                        >
                          <RefreshIcon size={18} />
                          Reset all
                        </button>
                      </div>

                      {KEYBOARD_SHORTCUT_ACTIONS.map((shortcutAction) => {
                        const shortcut = keyboardShortcuts[shortcutAction.id];
                        const isListening = listeningShortcut === shortcutAction.id;

                        return (
                          <div className="flex flex-wrap items-center justify-between gap-4 py-2" key={shortcutAction.id}>
                            <span className={cn(SETTING_LABEL, "min-w-0 flex-1")}>
                              <strong>{shortcutAction.label}</strong>
                              <span>{shortcutAction.description}</span>
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                className={cn("min-w-32 rounded-lg bg-background px-2.5 py-1.5 text-center text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", isListening && "text-primary")}
                                type="button"
                                aria-pressed={isListening}
                                onClick={() => setListeningShortcut(shortcutAction.id)}
                                onKeyDown={(event) => handleShortcutCapture(event, shortcutAction.id)}
                                onBlur={() => {
                                  if (isListening) setListeningShortcut(null);
                                }}
                              >
                                {isListening ? "Press shortcut..." : formatKeyboardShortcut(shortcut)}
                              </button>
                              <button
                                className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                type="button"
                                onClick={() => resetKeyboardShortcut(shortcutAction.id)}
                              >
                                Reset
                              </button>
                              <button
                                className="flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                                type="button"
                                disabled={!shortcut}
                                onClick={() => setKeyboardShortcut(shortcutAction.id, null)}
                              >
                                Clear
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </div>
              )}

              {activeTab === "window" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="Style settings">
                  <section className={SETTINGS_CARD} aria-labelledby="window-settings-title">
                    <SettingsCardHeader
                      title="Window controls"
                      titleId="window-settings-title"
                      icon={<QueuePanelIcon size={18} aria-hidden="true" />}
                      description="Choose the title bar buttons and compact player behavior."
                    />

                    <SettingToggle
                      title="Mini player"
                      description="Show compact playback controls when the main window is not focused. Turning this off closes its window and frees around 30 MB."
                      checked={miniPlayerEnabled}
                      onCheckedChange={setMiniPlayerEnabled}
                    />

                    <div className="flex flex-col gap-3">
                      <span id="mini-player-skin-label" className={SETTING_LABEL}>
                        <strong>Mini player skin</strong>
                        <span>How the mini player looks. It opens in the new skin the next time it appears.</span>
                      </span>
                      <MiniPlayerSkinPicker labelledBy="mini-player-skin-label" />
                    </div>

                    <SettingRow
                      title="Library sidebar"
                      description="How much room the playlist rail takes. Expand on hover keeps the collapsed width while still letting you read the list."
                    >
                      {() => (
                        <Select
                          className="w-52 max-w-full"
                          value={sidebarMode}
                          onValueChange={(value) => setSidebarMode(value as SidebarMode)}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {SIDEBAR_MODES.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                    {miniPlayerSkin === "classic" && (
                      <SettingRow
                        title="Mini player hover bar"
                        description="Choose what the expanded hover slider controls."
                      >
                        {() => (
                          <Select
                            className="w-44"
                            value={miniPlayerHoverAction}
                            onValueChange={(value) =>
                              setMiniPlayerHoverAction(value as MiniPlayerHoverAction)}
                          >
                            <SelectTrigger>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="seek">Song position</SelectItem>
                              <SelectItem value="volume">Volume</SelectItem>
                            </SelectContent>
                          </Select>
                        )}
                      </SettingRow>
                    )}

                    <div className="flex items-center justify-between gap-4 py-2">
                      <span className={SETTING_LABEL}>
                        <strong>Mini player position</strong>
                        <span>Move the mini player back to the bottom center of this screen.</span>
                      </span>
                      <button
                        className="flex shrink-0 items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-card disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        type="button"
                        disabled={miniPlayerResetting}
                        onClick={() => void handleResetMiniPlayerPosition()}
                      >
                        {miniPlayerResetting ? "Resetting..." : "Reset position"}
                      </button>
                    </div>

                    <SettingRow
                      title="Window controls"
                      description={isLinux
                        ? "How minimize, maximize and close are drawn. Switching OS native restarts the app."
                        : "How minimize, maximize and close are drawn."}
                    >
                      {(labelId) => (
                        <div role="group" aria-labelledby={labelId}>
                          <Tabs
                            value={windowControlStyle}
                            onValueChange={(value) =>
                              handleWindowControlStyleChange(value as WindowControlStyle)}
                            variant="segment"
                          >
                            <TabsList>
                              <TabsTrigger value="macos">macOS</TabsTrigger>
                              <TabsTrigger value="windows">Windows</TabsTrigger>
                              <TabsTrigger value="native">OS native</TabsTrigger>
                            </TabsList>
                          </Tabs>
                        </div>
                      )}
                    </SettingRow>

                    {/* Next to the window buttons, because it decides what the close button does. */}
                    <SettingToggle
                      title="Minimize to tray"
                      description="Closing the window hides Zuno to the system tray and keeps playing. When off, no tray icon is shown."
                      checked={minimizeToTray}
                      onCheckedChange={setMinimizeToTray}
                    />

                    {/* Only reachable when it does something: hidden once native chrome takes over,
                and off tiling compositors the buttons already show without this. */}
                    {isLinux && tilingWindowManager && windowControlStyle !== "native" && (
                      <SettingToggle
                        title="Show on this compositor"
                        description="Tiling compositors don't draw window buttons for apps, so they're hidden by default. Turn this on to show them anyway."
                        checked={forceWindowControls}
                        onCheckedChange={setForceWindowControls}
                      />
                    )}

                    {/* The OS frame replaces the outline, so the switch would do nothing there. */}
                    {windowControlStyle !== "native" && (
                      <SettingToggle
                        title="Window outline"
                        description="Draw a thin edge around the window so it stands apart from what's behind it."
                        checked={windowOutline}
                        onCheckedChange={setWindowOutline}
                      />
                    )}

                    {isLinux && (
                      <SettingToggle
                        title="Show in system media controls"
                        description="Expose playback to the desktop's media widget and media keys (MPRIS). Turning this off stops the now-playing notifications some desktops show."
                        checked={linuxMediaSession}
                        onCheckedChange={setLinuxMediaSession}
                      />
                    )}
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="behavior-settings-title">
                    <div className="flex items-center gap-2">
                      <h2 className="text-lg" id="behavior-settings-title">Behavior</h2>
                    </div>

                    <SettingToggle
                      title="Compact player bar"
                      description="Tuck the seek bar under the transport controls instead of spanning the full width."
                      checked={compactPlayerBar}
                      onCheckedChange={setCompactPlayerBar}
                    />

                    <SettingToggle
                      title="Always show extra controls"
                      description="Keep lyrics and queue visible instead of showing them only on hover."
                      checked={extraPlayerControlsAlwaysVisible}
                      onCheckedChange={setExtraPlayerControlsAlwaysVisible}
                    />
                  </section>
                </div>
              )}

              {activeTab === "playback" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="Playback settings">
                  <section className={SETTINGS_CARD} aria-labelledby="playback-engine-title">
                    <SettingsCardHeader
                      title="Audio engine"
                      titleId="playback-engine-title"
                      icon={<PlayIcon size={18} aria-hidden="true" />}
                      description="What actually plays the sound."
                    />

                    <SettingRow
                      title="Playback method"
                      description={AUDIO_ENGINE_MODES.find((option) => option.value === audioEngineMode)?.hint}
                    >
                      {() => (
                        <Select
                          className="w-52 max-w-full"
                          value={audioEngineMode}
                          onValueChange={(value) => setAudioEngineMode(value as AudioEngineMode)}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {AUDIO_ENGINE_MODES.map((option) => (
                              <SelectItem key={option.value} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>

                    <p className="px-1 text-xs text-muted-foreground">
                      Applies from the next track.
                    </p>

                    <OutputDeviceSetting engineMode={audioEngineMode} />

                    <SettingToggle
                      title="Add plays to YouTube Music history"
                      description="Reports plays to YouTube, feeding its recommendations."
                      checked={youtubeScrobbling}
                      onCheckedChange={setYouTubeScrobbling}
                    />
                  </section>

                  <EqualizerSettings engineMode={audioEngineMode} />

                  <section className={SETTINGS_CARD} aria-labelledby="playback-settings-title">
                    <SettingsCardHeader
                      title="Transitions"
                      titleId="playback-settings-title"
                      icon={<PlayIcon size={18} aria-hidden="true" />}
                      description="How one track becomes the next."
                    />

                    <SettingToggle
                      title="Normalize volume"
                      description={
                        audioEngineMode === "rust"
                          ? "Turns loud tracks down to YouTube's reference level, so a playlist plays at one volume."
                          : "Needs the Rust audio engine. The YouTube player already levels volume on its own."
                      }
                      checked={volumeNormalization}
                      onCheckedChange={setVolumeNormalization}
                      disabled={audioEngineMode !== "rust"}
                    />

                    <SettingToggle
                      title="Gapless playback"
                      description="Load the next track while the current one is still playing, so albums and live sets run without a pause between songs."
                      checked={gaplessEnabled}
                      onCheckedChange={setGaplessEnabled}
                    />

                    <SettingRow
                      title="Crossfade"
                      description={
                        crossfadeSec > 0
                          ? `Overlap each track with the next by ${crossfadeSec} second${
                            crossfadeSec === 1 ? "" : "s"
                          }.`
                          : "Off. Move the slider to overlap the end of each track with the start of the next."
                      }
                    >
                      {(labelId) => (
                        <span className="flex items-center gap-3">
                          <RangeSlider
                            className="w-44"
                            value={crossfadeSec}
                            min={0}
                            max={MAX_CROSSFADE_SEC}
                            step={1}
                            onValueChange={setCrossfadeSec}
                            aria-label="Crossfade length in seconds"
                          />
                          <span
                            id={labelId}
                            className="w-10 shrink-0 text-right text-sm tabular-nums text-muted-foreground"
                          >
                            {crossfadeSec > 0 ? `${crossfadeSec}s` : "Off"}
                          </span>
                        </span>
                      )}
                    </SettingRow>

                    {/*
                      Crossfading a downloaded track is not possible: offline files play through an
                      audio element rather than the deck pair the overlap needs. Saying so beats
                      leaving people to wonder why it only sometimes works.
                    */}
                    <p className="text-sm text-muted-foreground">
                      Both apply to streamed tracks. Downloaded and local files always play back to back.
                    </p>
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="session-settings-title">
                    <SettingsCardHeader
                      title="Session"
                      titleId="session-settings-title"
                      icon={<QueuePanelIcon size={18} aria-hidden="true" />}
                      description="What comes back when you reopen Zuno."
                    />

                    <SettingToggle
                      title="Restore tabs and queues"
                      description="Reopen your tabs, queues and playback position on launch. Playback always starts paused."
                      checked={sessionRestoreEnabled}
                      onCheckedChange={setSessionRestoreEnabled}
                    />
                  </section>
                </div>
              )}

              {activeTab === "appearance" && (
                <div className="flex flex-col gap-5" role="tabpanel" aria-label="Appearance settings">
                  <section className={SETTINGS_CARD} aria-labelledby="theme-settings-title">
                    <SettingsCardHeader
                      title="Theme"
                      titleId="theme-settings-title"
                      icon={<PaletteIcon size={18} aria-hidden="true" />}
                      description="Applies instantly across both windows."
                    />

                    <div
                      className="grid grid-cols-3 gap-2"
                      role="radiogroup"
                      aria-labelledby="theme-settings-title"
                    >
                      {THEME_OPTIONS.map((option) => {
                        const isActive = themePreference === option.value;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={isActive}
                            onClick={() => setThemePreference(option.value)}
                            className={cn(
                              "flex flex-col items-center gap-2 rounded-xl p-3 transition-colors",
                              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              isActive ? "bg-primary/15" : "bg-background/40 hover:bg-card",
                            )}
                          >
                            {/* Miniature window preview rather than a colour dot — it shows what
                        the choice actually does. */}
                            <span
                              className={cn(
                                "flex h-12 w-full flex-col justify-end overflow-hidden rounded-lg p-1 ring-1",
                                option.swatch,
                                isActive ? "ring-primary" : "ring-black/10",
                              )}
                              aria-hidden="true"
                            >
                              <span
                                className={cn(
                                  "h-2 w-full rounded-sm",
                                  option.value === "light" ? "bg-neutral-300" : "bg-neutral-700",
                                )}
                              />
                            </span>
                            <span className="text-sm font-medium text-foreground">{option.label}</span>
                            <span className="text-xs text-muted-foreground">{option.hint}</span>
                          </button>
                        );
                      })}
                    </div>

                    <SettingRow
                      title="App size"
                      description={`Zooms the whole app. ${isMacOS ? "⌘" : "Ctrl"} with + or − works too, and 0 resets it.`}
                    >
                      {(labelId) => (
                        <Select
                          className="w-52 max-w-full"
                          value={String(zoom)}
                          onValueChange={(value) => setZoom(Number(value))}
                        >
                          <SelectTrigger aria-labelledby={labelId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {ZOOM_LEVELS.map((level) => (
                              <SelectItem key={level} value={String(level)}>
                                {`${Math.round(level * 100)}%`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </SettingRow>
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="toolbar-settings-title">
                    <div className="min-w-0">
                      <h2 className="text-lg" id="toolbar-settings-title">Title bar</h2>
                      <p className="text-sm text-muted-foreground">
                        Which optional buttons sit next to the window controls.
                      </p>
                    </div>

                    {TOOLBAR_ITEMS.filter((item) => !(lastFmHidden && item.id === "lastfm")).map((item) => (
                      <ToolbarItemToggle key={item.id} item={item} />
                    ))}
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="home-settings-title">
                    <div className="min-w-0">
                      <h2 className="text-lg" id="home-settings-title">Home</h2>
                      <p className="text-sm text-muted-foreground">
                        Which sections the home page shows.
                      </p>
                    </div>

                    <SettingToggle
                      title="Made for you"
                      description="The recommendation carousel at the top. Hiding it leaves the surprise button and More recommendations working."
                      checked={madeForYouVisible}
                      onCheckedChange={setMadeForYouVisible}
                    />
                  </section>

                  <section className={SETTINGS_CARD} aria-labelledby="motion-settings-title">
                    <div className="min-w-0">
                      <h2 className="text-lg" id="motion-settings-title">Motion &amp; performance</h2>
                      <p className="text-sm text-muted-foreground">
                        Turn these off on low-powered machines.
                      </p>
                    </div>

                    <PotatoPcSettings />
                  </section>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
