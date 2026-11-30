import { useSyncExternalStore } from "react";
import {
  hydrateLocalBooleanSetting,
  readLocalBooleanSetting,
  writeLocalBooleanSetting,
} from "../../internal/durableLocalSetting";

const STORAGE_KEY = "lastfm-scrobbling-enabled";
/** Hides every Last.fm button and setting, and stops scrobbling, for people who don't use it (#217). */
const HIDDEN_KEY = "lastfm-hidden";
const CHANGE_EVENT = "lastfm-settings-change";

const readLastFmHidden = () => readLocalBooleanSetting(HIDDEN_KEY, false);

function readLastFmScrobblingEnabled() {
  return readLocalBooleanSetting(STORAGE_KEY, true);
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);

  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

export function setLastFmScrobblingEnabled(enabled: boolean) {
  writeLocalBooleanSetting(STORAGE_KEY, enabled, CHANGE_EVENT);
}

export function setLastFmHidden(hidden: boolean) {
  writeLocalBooleanSetting(HIDDEN_KEY, hidden, CHANGE_EVENT);
}

export async function hydrateLastFmSettings() {
  await Promise.all([
    hydrateLocalBooleanSetting(STORAGE_KEY, true, CHANGE_EVENT),
    hydrateLocalBooleanSetting(HIDDEN_KEY, false, CHANGE_EVENT),
  ]);
}

export function useLastFmHidden() {
  return useSyncExternalStore(subscribe, readLastFmHidden, () => false);
}

export function useLastFmScrobblingEnabled() {
  return useSyncExternalStore(subscribe, readLastFmScrobblingEnabled, () => true);
}
