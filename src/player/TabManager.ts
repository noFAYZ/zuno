import type { DataSource } from "../datasource/DataSource";
import type { PlayerSession, PlayerState, SeekRequestEvent } from "./PlayerController";
import { PlayerController } from "./PlayerController";
import type { PlaybackSettings } from "./playbackSettings";

export type MusicTabId = string;

export interface MusicTab {
  id: MusicTabId;
  player: PlayerController;
}

export interface TabManagerSession {
  activeId: MusicTabId | null;
  playbackOwnerId: MusicTabId | null;
  players: Record<MusicTabId, PlayerSession>;
}

type Listener = () => void;
type SeekListener = (event: SeekRequestEvent) => void;

const EMPTY_PLAYER_STATE: PlayerState = {
  status: "idle",
  currentTrack: null,
  history: [],
  error: null,
  playbackOrderMode: "in-order",
  shuffleEnabled: false,
  volume: 1,
  muted: false,
};

export class TabManager {
  private tabs = new Map<MusicTabId, MusicTab>();
  private activeId: MusicTabId | null = null;
  private playbackOwnerId: MusicTabId | null = null;
  private readonly playerUnsubscribes = new Map<MusicTabId, () => void>();
  private readonly playerSeekUnsubscribes = new Map<MusicTabId, () => void>();
  private readonly listeners = new Set<Listener>();
  private readonly seekListeners = new Set<SeekListener>();
  private activeSessionSnapshot: PlayerSession | null | undefined;

  get active(): MusicTab | null {
    return this.activeId ? this.tabs.get(this.activeId) ?? null : null;
  }

  constructor(private readonly dataSource: DataSource) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onSeek(listener: SeekListener): () => void {
    this.seekListeners.add(listener);
    return () => this.seekListeners.delete(listener);
  }

  getActiveId(): MusicTabId | null {
    return this.activeId;
  }

  /**
   * True when `id` is the last music tab left. Closing it would leave no player for
   * `getActivePlayer()` to return — callers use this to keep at least one tab open, the way a
   * browser refuses to close its last tab rather than closing the window.
   */
  isOnlyTab(id: MusicTabId): boolean {
    return this.tabs.size === 1 && this.tabs.has(id);
  }

  exportSession(): TabManagerSession {
    return {
      activeId: this.activeId,
      playbackOwnerId: this.playbackOwnerId,
      players: Object.fromEntries(
        [...this.tabs].map(([id, tab]) => [id, tab.player.exportSession()]),
      ),
    };
  }

  restoreSession(session: TabManagerSession): void {
    for (const [id, playerSession] of Object.entries(session.players)) {
      this.createTab(id).player.restoreSession(playerSession);
    }

    // A session saved while every music tab was closed (see `isOnlyTab`) has no players to
    // restore; without this the app would relaunch straight into "No active music tab."
    if (this.tabs.size === 0) {
      this.createTab(session.activeId ?? "1");
    }

    if (session.activeId && this.tabs.has(session.activeId)) {
      this.activeId = session.activeId;
    }
    if (session.playbackOwnerId && this.tabs.has(session.playbackOwnerId)) {
      this.playbackOwnerId = session.playbackOwnerId;
    } else {
      this.playbackOwnerId = this.activeId;
    }

    for (const [id, tab] of this.tabs) {
      if (id !== this.playbackOwnerId) tab.player.suspendForTabSwitch();
    }
    const playbackOwner = this.playbackOwnerId
      ? this.tabs.get(this.playbackOwnerId)
      : null;
    if (playbackOwner) void playbackOwner.player.resumeFromTabSwitch();
    this.emit();
  }

  applyPlaybackSettings(settings: PlaybackSettings): void {
    for (const tab of this.tabs.values()) {
      tab.player.applyPlaybackSettings(settings, false);
    }
    this.emit();
  }

  reset(initialId: MusicTabId): void {
    for (const tab of this.tabs.values()) {
      tab.player.dispose();
    }
    for (const unsubscribe of this.playerUnsubscribes.values()) {
      unsubscribe();
    }
    for (const unsubscribe of this.playerSeekUnsubscribes.values()) {
      unsubscribe();
    }
    this.tabs.clear();
    this.playerUnsubscribes.clear();
    this.playerSeekUnsubscribes.clear();
    this.activeId = null;
    this.playbackOwnerId = null;
    this.activeSessionSnapshot = undefined;
    this.createTab(initialId);
  }

  getActiveState(): PlayerState {
    return this.getEffectivePlayer()?.getState() ?? EMPTY_PLAYER_STATE;
  }

  getActiveSession(): PlayerSession | null {
    if (this.activeSessionSnapshot === undefined) {
      this.activeSessionSnapshot = this.getEffectivePlayer()?.exportSession() ?? null;
    }
    return this.activeSessionSnapshot;
  }

  getActivePlayerId(): MusicTabId | null {
    const focusedPlayer = this.active?.player;
    if (focusedPlayer?.getState().currentTrack) return this.activeId;
    return this.playbackOwnerId ?? this.activeId;
  }

  getPlaybackOwnerId(): MusicTabId | null {
    return this.playbackOwnerId;
  }

  getFocusedState(): PlayerState {
    return this.active?.player.getState() ?? EMPTY_PLAYER_STATE;
  }

  getActivePlayer(): PlayerController {
    const player = this.getEffectivePlayer();
    if (!player) throw new Error("No active music tab.");
    return player;
  }

  getFocusedPlayer(): PlayerController {
    const player = this.active?.player;
    if (!player) throw new Error("No focused music tab.");
    return player;
  }

  createTab(id: MusicTabId): MusicTab {
    const existing = this.tabs.get(id);
    if (existing) return existing;

    const tab: MusicTab = { id, player: new PlayerController(this.dataSource) };
    this.tabs.set(id, tab);
    this.playerUnsubscribes.set(id, tab.player.subscribe(() => this.emit()));
    this.playerSeekUnsubscribes.set(
      id,
      tab.player.onSeek((event) => {
        // Only the active/effective player owns the seek bar and OS media session.
        if (id !== this.getActivePlayerId()) return;
        for (const listener of this.seekListeners) {
          listener(event);
        }
      }),
    );
    if (!this.activeId) {
      this.activeId = tab.id;
      this.playbackOwnerId = tab.id;
      void tab.player.resumeFromTabSwitch();
      this.emit();
    }
    return tab;
  }

  async setActive(id: MusicTabId): Promise<void> {
    if (this.activeId === id) return;
    const next = this.tabs.get(id);
    if (!next) return;

    this.activeId = id;
    if (next.player.getState().currentTrack) {
      await this.setPlaybackOwner(id);
    } else {
      this.emit();
    }
  }

  async claimFocusedPlayer(): Promise<PlayerController> {
    const focused = this.active;
    if (!focused) throw new Error("No focused music tab.");
    await this.setPlaybackOwner(focused.id);
    return focused.player;
  }

  removeTab(id: MusicTabId): void {
    const tab = this.tabs.get(id);
    // Backstop: every caller is expected to check `isOnlyTab` first, but if one doesn't, refusing
    // here is what actually keeps `getActivePlayer()` from throwing "No active music tab."
    if (!tab || this.isOnlyTab(id)) return;

    tab.player.dispose();
    this.tabs.delete(id);
    this.playerUnsubscribes.get(id)?.();
    this.playerUnsubscribes.delete(id);
    this.playerSeekUnsubscribes.get(id)?.();
    this.playerSeekUnsubscribes.delete(id);

    if (this.activeId === id) {
      this.activeId = this.tabs.keys().next().value ?? null;
    }
    if (this.playbackOwnerId === id) {
      this.playbackOwnerId = this.activeId;
      const activePlayer = this.active?.player;
      if (activePlayer) void activePlayer.resumeFromTabSwitch();
    }
    this.emit();
  }

  private getEffectivePlayer(): PlayerController | null {
    const focusedPlayer = this.active?.player;
    if (focusedPlayer?.getState().currentTrack) return focusedPlayer;
    if (this.playbackOwnerId) {
      return this.tabs.get(this.playbackOwnerId)?.player ?? focusedPlayer ?? null;
    }
    return focusedPlayer ?? null;
  }

  private async setPlaybackOwner(id: MusicTabId): Promise<void> {
    if (this.playbackOwnerId === id) {
      this.emit();
      return;
    }

    if (this.playbackOwnerId) {
      this.tabs.get(this.playbackOwnerId)?.player.suspendForTabSwitch();
    }
    this.playbackOwnerId = id;
    const next = this.tabs.get(id);
    if (next) await next.player.resumeFromTabSwitch();
    this.emit();
  }

  private emit(): void {
    this.activeSessionSnapshot = undefined;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
