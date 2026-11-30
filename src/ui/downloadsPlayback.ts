import { getOfflineState } from "../player/offlineStore";
import { playerController } from "../player/playerStore";
import { shuffleTracks } from "../player/shuffleTracks";

/** Plays every downloaded song, newest first or shuffled (#217). */
export async function playDownloads(shuffle: boolean): Promise<void> {
  const tracks = Object.values(getOfflineState().entries)
    .sort((left, right) => right.downloadedAt - left.downloadedAt)
    .map((entry) => entry.track);
  const first = shuffle ? shuffleTracks(tracks)[0] : tracks[0];
  if (!first) return;
  const started = await playerController.playTrackById(first.id, tracks, false, shuffle);
  if (started) playerController.setShuffleEnabled(shuffle);
}
