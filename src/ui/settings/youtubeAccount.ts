import { useSyncExternalStore } from "react";
import {
  hydrateLocalBooleanSetting,
  readLocalBooleanSetting,
  writeLocalBooleanSetting,
} from "../../internal/durableLocalSetting";

/**
 * What Zuno does with the signed-in YouTube account beyond reading the library.
 *
 * Defaults off: it writes to the account's listening history, so it is a decision the listener
 * makes rather than something that starts happening after an update.
 *
 * ponytail: "Resolve streams as your account" was removed; playback always resolves anonymously
 * like downloads do. Its stored key is left behind unread.
 */

const SCROBBLING_KEY = "youtube-scrobbling";
const CHANGE_EVENT = "youtube-account-settings-change";

// Cached: read on every progress tick, which doesn't want a synchronous localStorage hit.
let cachedScrobbling: boolean | null = null;

function readScrobbling(): boolean {
  if (cachedScrobbling === null) {
    cachedScrobbling = readLocalBooleanSetting(SCROBBLING_KEY, false);
  }
  return cachedScrobbling;
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

// The mini-player window writes the same keys, so a cross-window change drops the cache too.
if (typeof window !== "undefined") {
  window.addEventListener("storage", () => {
    cachedScrobbling = null;
  });
}

/** Whether finished plays are reported to YouTube Music's own listening history. */
export function usesYouTubeScrobbling(): boolean {
  return readScrobbling();
}

/** The pings go out through the authenticated music client, whatever resolved the stream. */
export function setYouTubeScrobbling(enabled: boolean): void {
  cachedScrobbling = enabled;
  writeLocalBooleanSetting(SCROBBLING_KEY, enabled, CHANGE_EVENT);
}

export async function hydrateYouTubeAccountSettings(): Promise<void> {
  await hydrateLocalBooleanSetting(SCROBBLING_KEY, false, CHANGE_EVENT);
  cachedScrobbling = null;
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useYouTubeScrobbling(): boolean {
  return useSyncExternalStore(subscribe, readScrobbling, () => false);
}
