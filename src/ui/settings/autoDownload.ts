import { useSyncExternalStore } from "react";
import {
  hydrateLocalBooleanSetting,
  readLocalBooleanSetting,
  writeLocalBooleanSetting,
} from "../../internal/durableLocalSetting";

/** Saves a song for offline once it has been played this often (#217). Off by default: it uses disk on its own. */
export const AUTO_DOWNLOAD_PLAYS = 5;
const STORAGE_KEY = "auto-download-enabled";
const CHANGE_EVENT = "auto-download-change";

export const usesAutoDownload = () => readLocalBooleanSetting(STORAGE_KEY, false);

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

export function setAutoDownload(enabled: boolean): void {
  writeLocalBooleanSetting(STORAGE_KEY, enabled, CHANGE_EVENT);
}

export async function hydrateAutoDownload(): Promise<void> {
  await hydrateLocalBooleanSetting(STORAGE_KEY, false, CHANGE_EVENT);
}

export function useAutoDownload(): boolean {
  return useSyncExternalStore(subscribe, usesAutoDownload, () => false);
}
