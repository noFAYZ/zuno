import { useSyncExternalStore } from "react";
import {
  hydrateLocalBooleanSetting,
  hydrateLocalJsonSetting,
  readLocalBooleanSetting,
  readLocalJsonSetting,
  writeLocalBooleanSetting,
  writeLocalJsonSetting,
} from "../../internal/durableLocalSetting";

/**
 * The song's video behind the lyrics (#217). Off by default: it is a second YouTube frame,
 * ~90 MB and a video decode, for something you mostly glance at.
 */
const ENABLED_KEY = "music-video-background";
const BLUR_KEY = "music-video-blur";
const OFFSET_KEY = "music-video-offset-ms";
const CHANGE_EVENT = "music-video-change";
export const MAX_VIDEO_OFFSET_MS = 2000;

const isOffset = (value: unknown): value is number =>
  typeof value === "number" && Math.abs(value) <= MAX_VIDEO_OFFSET_MS;
const readEnabled = () => readLocalBooleanSetting(ENABLED_KEY, false);
const readBlur = () => readLocalBooleanSetting(BLUR_KEY, true);
/** Positive shows the video later than the audio. */
export const getMusicVideoOffsetMs = () => readLocalJsonSetting(OFFSET_KEY, isOffset) ?? 0;

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

export const setMusicVideoEnabled = (enabled: boolean) =>
  writeLocalBooleanSetting(ENABLED_KEY, enabled, CHANGE_EVENT);
export const setMusicVideoBlur = (blur: boolean) => writeLocalBooleanSetting(BLUR_KEY, blur, CHANGE_EVENT);

export function setMusicVideoOffsetMs(offsetMs: number): void {
  writeLocalJsonSetting(OFFSET_KEY, Math.max(-MAX_VIDEO_OFFSET_MS, Math.min(MAX_VIDEO_OFFSET_MS, offsetMs)));
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export async function hydrateMusicVideoSettings(): Promise<void> {
  await Promise.all([
    hydrateLocalBooleanSetting(ENABLED_KEY, false, CHANGE_EVENT),
    hydrateLocalBooleanSetting(BLUR_KEY, true, CHANGE_EVENT),
    hydrateLocalJsonSetting(OFFSET_KEY, isOffset),
  ]);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export const useMusicVideoEnabled = () => useSyncExternalStore(subscribe, readEnabled, () => false);
export const useMusicVideoBlur = () => useSyncExternalStore(subscribe, readBlur, () => true);
export const useMusicVideoOffsetMs = () => useSyncExternalStore(subscribe, getMusicVideoOffsetMs, () => 0);
