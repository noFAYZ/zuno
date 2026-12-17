use serde::Deserialize;
use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, PlatformConfig, SeekDirection,
};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Listener, Manager, State};

const MEDIA_CONTROL_EVENT: &str = "linux-media-control";
/// Emitted by the main window on every volume or mute change; the mini player follows it too.
const VOLUME_SYNC_EVENT: &str = "player-volume-sync";
/// Fallback step when MPRIS/media keys send `Seek(direction)` without a magnitude.
const DEFAULT_SEEK_STEP_SEC: f64 = 10.0;

fn seek_offset_seconds(direction: SeekDirection, magnitude: Option<Duration>) -> f64 {
    let seconds = magnitude
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(DEFAULT_SEEK_STEP_SEC);
    match direction {
        SeekDirection::Forward => seconds,
        SeekDirection::Backward => -seconds,
    }
}

#[derive(Deserialize)]
struct VolumeSync {
    muted: bool,
    volume: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSessionUpdate {
    title: Option<String>,
    artist: Option<String>,
    artwork_url: Option<String>,
    status: String,
    duration_sec: Option<f64>,
    position_sec: Option<f64>,
    force_metadata: Option<bool>,
}

#[derive(PartialEq, Clone)]
struct CachedMetadata {
    title: Option<String>,
    artist: Option<String>,
    artwork_url: Option<String>,
    duration: Option<Duration>,
}

pub struct LinuxMediaSession {
    controls: Mutex<Option<MediaControls>>,
    metadata: Mutex<Option<CachedMetadata>>,
    volume: Mutex<Option<f64>>,
}

impl LinuxMediaSession {
    pub fn new() -> Self {
        Self {
            controls: Mutex::new(None),
            metadata: Mutex::new(None),
            volume: Mutex::new(None),
        }
    }

    /// Remembers the volume even before MPRIS is up, so the session starts with the right one.
    fn set_volume(&self, volume: f64) {
        if let Ok(mut stored) = self.volume.lock() {
            *stored = Some(volume);
        }
        if let Ok(mut controls) = self.controls.lock() {
            if let Some(controls) = controls.as_mut() {
                let _ = controls.set_volume(volume);
            }
        }
    }

    pub fn ensure_controls(&self, app: &AppHandle) -> Result<(), String> {
        let mut controls_guard = self.controls.lock().map_err(|e| e.to_string())?;
        if controls_guard.is_some() {
            return Ok(());
        }

        let config = PlatformConfig {
            dbus_name: "zuno",
            display_name: "Zuno",
            hwnd: None,
        };

        let mut controls = MediaControls::new(config).map_err(|e| e.to_string())?;

        let app_handle = app.clone();
        controls
            .attach(move |event| match event {
                MediaControlEvent::Play => {
                    let _ = app_handle.emit(MEDIA_CONTROL_EVENT, "play");
                }
                MediaControlEvent::Pause => {
                    let _ = app_handle.emit(MEDIA_CONTROL_EVENT, "pause");
                }
                MediaControlEvent::Toggle => {
                    let _ = app_handle.emit(MEDIA_CONTROL_EVENT, "playPause");
                }
                MediaControlEvent::Next => {
                    let _ = app_handle.emit(MEDIA_CONTROL_EVENT, "next");
                }
                MediaControlEvent::Previous => {
                    let _ = app_handle.emit(MEDIA_CONTROL_EVENT, "previous");
                }
                MediaControlEvent::SetPosition(souvlaki::MediaPosition(duration)) => {
                    let position_sec = duration.as_secs_f64().max(0.0);
                    let _ = app_handle.emit(
                        MEDIA_CONTROL_EVENT,
                        serde_json::json!({
                            "action": "seekTo",
                            "positionSec": position_sec
                        }),
                    );
                }
                MediaControlEvent::SeekBy(direction, duration) => {
                    let offset_sec = seek_offset_seconds(direction, Some(duration));
                    let _ = app_handle.emit(
                        MEDIA_CONTROL_EVENT,
                        serde_json::json!({
                            "action": "seekBy",
                            "offsetSec": offset_sec
                        }),
                    );
                }
                MediaControlEvent::Seek(direction) => {
                    let offset_sec = seek_offset_seconds(direction, None);
                    let _ = app_handle.emit(
                        MEDIA_CONTROL_EVENT,
                        serde_json::json!({
                            "action": "seekBy",
                            "offsetSec": offset_sec
                        }),
                    );
                }
                MediaControlEvent::SetVolume(volume) => {
                    let _ = app_handle.emit(
                        MEDIA_CONTROL_EVENT,
                        serde_json::json!({ "action": "setVolume", "volume": volume.clamp(0.0, 1.0) }),
                    );
                }
                _ => {}
            })
            .map_err(|e| e.to_string())?;

        if let Some(volume) = self.volume.lock().ok().and_then(|stored| *stored) {
            let _ = controls.set_volume(volume);
        }

        *controls_guard = Some(controls);
        Ok(())
    }

    pub fn update(&self, app: &AppHandle, update: MediaSessionUpdate) -> Result<(), String> {
        self.ensure_controls(app)?;

        let mut controls_guard = self.controls.lock().map_err(|e| e.to_string())?;
        let controls = match controls_guard.as_mut() {
            Some(c) => c,
            None => return Ok(()),
        };

        // Update playback status
        let position = update
            .position_sec
            .filter(|p| p.is_finite())
            .map(|p| souvlaki::MediaPosition(Duration::from_secs_f64(p.max(0.0))));
        let playback = match update.status.as_str() {
            "playing" | "loading" => MediaPlayback::Playing { progress: position },
            "paused" => MediaPlayback::Paused { progress: position },
            _ => MediaPlayback::Stopped,
        };

        controls
            .set_playback(playback)
            .map_err(|e| e.to_string())?;

        // Update metadata only when metadata changes or force_metadata is true
        let duration = update
            .duration_sec
            .filter(|d| d.is_finite() && *d > 0.0)
            .map(Duration::from_secs_f64);

        let next_metadata = CachedMetadata {
            title: update.title.clone(),
            artist: update.artist.clone(),
            artwork_url: update.artwork_url.clone(),
            duration,
        };

        let force_metadata = update.force_metadata.unwrap_or(false);
        let mut current_metadata = self.metadata.lock().map_err(|e| e.to_string())?;

        if force_metadata || current_metadata.as_ref() != Some(&next_metadata) {
            let metadata = MediaMetadata {
                title: update.title.as_deref(),
                artist: update.artist.as_deref(),
                album: None,
                cover_url: update.artwork_url.as_deref(),
                duration,
            };

            controls
                .set_metadata(metadata)
                .map_err(|e| e.to_string())?;

            *current_metadata = Some(next_metadata);
        }

        Ok(())
    }
}

#[tauri::command]
pub fn update_linux_media_session(
    app: AppHandle,
    state: State<'_, LinuxMediaSession>,
    update: MediaSessionUpdate,
) -> Result<(), String> {
    // MPRIS takes `file://` covers, which is how a downloaded song keeps its artwork offline.
    let mut update = update;
    if let Some(path) = update.artwork_url.as_deref().and_then(|url| crate::offline_artwork_file(&app, url)) {
        update.artwork_url = Some(format!("file://{}", path.display()));
    }
    state.update(&app, update)
}

/// Mirrors the app's volume to MPRIS, which is what lets the desktop's media widget show it and
/// change it (on KDE Plasma, the mouse wheel over the media player tray icon).
///
/// It follows the event the app already emits on every volume change, so the published level
/// always comes from the app itself: a change made from the desktop goes to the app first and
/// comes back through here, and an in-app change reaches the desktop the same way.
pub fn mirror_volume(app: &AppHandle) {
    let handle = app.clone();
    app.listen(VOLUME_SYNC_EVENT, move |event| {
        if let Ok(sync) = serde_json::from_str::<VolumeSync>(event.payload()) {
            let volume = if sync.muted { 0.0 } else { sync.volume };
            handle.state::<LinuxMediaSession>().set_volume(volume);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seek_offset_handles_explicit_magnitude_and_fallback() {
        assert_eq!(
            seek_offset_seconds(SeekDirection::Forward, Some(Duration::from_secs(15))),
            15.0
        );
        assert_eq!(
            seek_offset_seconds(SeekDirection::Backward, Some(Duration::from_millis(2500))),
            -2.5
        );
        assert_eq!(
            seek_offset_seconds(SeekDirection::Forward, None),
            DEFAULT_SEEK_STEP_SEC
        );
        assert_eq!(
            seek_offset_seconds(SeekDirection::Backward, None),
            -DEFAULT_SEEK_STEP_SEC
        );
    }
}
