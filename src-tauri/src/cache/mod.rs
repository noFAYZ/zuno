pub mod entry;
pub mod eviction;
pub mod index;

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::{replace_file, unix_millis, CommandError};

use self::entry::{
    entry_path, hash_content, hash_key, infer_category, read_entry, unique_temp_path,
    write_entry_atomic, CacheEntry, MAX_CACHE_KEY_BYTES,
};
use self::eviction::{apply_eviction_plan, delete_paths, plan_eviction};
use self::index::{CacheIndex, IndexRecord};

pub const DEFAULT_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const INDEX_FLUSH_DEBOUNCE: Duration = Duration::from_secs(30);
const STRIPE_COUNT: usize = 64;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSettings {
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub max_bytes: u64,
    pub used_bytes: u64,
    pub entry_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CategoryCacheStats {
    pub category: String,
    pub used_bytes: u64,
    pub entry_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheWriteResult {
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntryMeta {
    pub value: String,
    pub category: String,
    pub updated_at_ms: u64,
    pub ttl_ms: Option<u64>,
}

struct CacheInner {
    root_dir: PathBuf,
    entries_dir: PathBuf,
    max_bytes: u64,
    index: CacheIndex,
}

/// Process-wide cache coordinator.
///
/// `inner` protects only the in-memory `CacheIndex` and settings scalars — disk I/O
/// (`read_entry`, `write_entry_atomic`, `delete_paths`, `write_encoded_atomic`) always
/// happens after releasing `inner`. Per-key-hash `stripes` serialize concurrent operations
/// targeting the same `<hash>.json` file without blocking unrelated keys.
pub struct CacheState {
    inner: Mutex<Option<CacheInner>>,
    init_lock: Mutex<()>,
    flush_lock: Mutex<()>,
    stripes: Vec<Mutex<()>>,
    flush_scheduled: AtomicBool,
}

impl Default for CacheState {
    fn default() -> Self {
        let mut stripes = Vec::with_capacity(STRIPE_COUNT);
        for _ in 0..STRIPE_COUNT {
            stripes.push(Mutex::new(()));
        }
        Self {
            inner: Mutex::new(None),
            init_lock: Mutex::new(()),
            flush_lock: Mutex::new(()),
            stripes,
            flush_scheduled: AtomicBool::new(false),
        }
    }
}

fn cache_error(message: impl Into<String>) -> CommandError {
    CommandError {
        message: message.into(),
    }
}

fn cache_root(app: &AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("data-cache-v1"))
        .map_err(|error| cache_error(format!("cache directory unavailable: {error}")))
}

fn read_max_bytes_from_disk(settings_path: &Path) -> u64 {
    fs::read(settings_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CacheSettings>(&bytes).ok())
        .map_or(DEFAULT_CACHE_MAX_BYTES, |settings| settings.max_bytes)
}

fn write_settings_atomic(settings_path: &Path, max_bytes: u64) -> Result<(), CommandError> {
    if let Some(parent) = settings_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| cache_error(format!("directory creation failed: {error}")))?;
    }
    let bytes = serde_json::to_vec(&CacheSettings { max_bytes })
        .map_err(|error| cache_error(format!("serialization failed: {error}")))?;
    let temp_path = unique_temp_path(settings_path);
    if let Err(error) = fs::write(&temp_path, bytes) {
        let _ = fs::remove_file(&temp_path);
        return Err(cache_error(format!("cache settings write failed: {error}")));
    }
    if let Err(error) = replace_file(&temp_path, settings_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(cache_error(format!(
            "cache settings finalize failed: {error}"
        )));
    }
    Ok(())
}

impl CacheState {
    fn stripe_for(&self, key: &str) -> &Mutex<()> {
        let idx = (hash_key(key) as usize) % self.stripes.len();
        &self.stripes[idx]
    }

    fn ensure_initialized_for_root(&self, root_dir: PathBuf) -> Result<(PathBuf, PathBuf), CommandError> {
        {
            let guard = self
                .inner
                .lock()
                .map_err(|_| cache_error("cache lock unavailable"))?;
            if let Some(inner) = guard.as_ref() {
                return Ok((inner.root_dir.clone(), inner.entries_dir.clone()));
            }
        }

        // Load/rebuild outside `inner` lock; `init_lock` prevents duplicate cold-start rebuilds.
        let _init_guard = self
            .init_lock
            .lock()
            .map_err(|_| cache_error("cache init lock unavailable"))?;
        {
            let guard = self
                .inner
                .lock()
                .map_err(|_| cache_error("cache lock unavailable"))?;
            if let Some(inner) = guard.as_ref() {
                return Ok((inner.root_dir.clone(), inner.entries_dir.clone()));
            }
        }

        let entries_dir = root_dir.join("entries");
        let settings_path = root_dir.join("settings.json");
        let max_bytes = read_max_bytes_from_disk(&settings_path);
        let index = CacheIndex::load_or_rebuild(&root_dir, &entries_dir, unix_millis());

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let inner = guard.get_or_insert_with(|| CacheInner {
            root_dir,
            entries_dir,
            max_bytes,
            index,
        });
        Ok((inner.root_dir.clone(), inner.entries_dir.clone()))
    }

    fn with_inner<T>(
        &self,
        root_dir: PathBuf,
        f: impl FnOnce(&mut CacheInner) -> T,
    ) -> Result<T, CommandError> {
        self.ensure_initialized_for_root(root_dir)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let inner = guard
            .as_mut()
            .ok_or_else(|| cache_error("cache state missing after initialization"))?;
        Ok(f(inner))
    }

    fn schedule_debounced_flush(self: &Arc<Self>, root_dir: PathBuf) {
        if self
            .flush_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let state = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(INDEX_FLUSH_DEBOUNCE).await;
            state.flush_scheduled.store(false, Ordering::Release);
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = state.flush_index_to_disk(&root_dir);
            })
            .await;
        });
    }

    /// Flushes dirty `index.bin` metadata to disk without holding `inner` across file I/O.
    /// Serialized with `flush_lock` so concurrent debounced and explicit flushes cannot
    /// overwrite a newer `index.bin` with an older snapshot.
    pub fn flush_index_to_disk(&self, root_dir: &Path) -> Result<(), CommandError> {
        let _flush_guard = self
            .flush_lock
            .lock()
            .map_err(|_| cache_error("cache flush lock unavailable"))?;

        let snapshot = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| cache_error("cache lock unavailable"))?;
            let Some(inner) = guard.as_ref() else {
                return Ok(());
            };
            inner.index.snapshot_for_persist()
        };

        let Some((generation, bytes)) = snapshot else {
            return Ok(());
        };

        CacheIndex::write_encoded_atomic(root_dir, &bytes)?;

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        if let Some(inner) = guard.as_mut() {
            inner.index.mark_persisted(generation);
        }
        Ok(())
    }

    fn get_entry_meta_sync(
        &self,
        root_dir: &Path,
        key: &str,
        now_ms: u64,
    ) -> Result<Option<(CacheEntryMeta, bool)>, CommandError> {
        if key.is_empty() || key.len() > MAX_CACHE_KEY_BYTES {
            return Ok(None);
        }

        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let path = entry_path(&entries_dir, key);

        let _stripe = self
            .stripe_for(key)
            .lock()
            .map_err(|_| cache_error("cache key lock unavailable"))?;

        // Check index first when already warm, or read disk for self-healing.
        let disk_entry = read_entry(&path).filter(|entry| entry.key == key);
        let Some(entry) = disk_entry else {
            let _ = fs::remove_file(&path);
            let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                inner.index.remove(key).is_some()
            })?;
            return Ok(None);
        };

        let meta = self.with_inner(root_dir.to_path_buf(), |inner| {
            let record = inner.index.record_access(key, now_ms).cloned();
            let (updated_at_ms, ttl_ms, category) = match record {
                Some(r) => (r.updated_at_ms, r.ttl_ms, r.category),
                None => (entry.updated_at_ms, entry.ttl_ms, entry.category.clone()),
            };
            let dirty = inner.index.is_dirty();
            (
                CacheEntryMeta {
                    value: entry.value,
                    category,
                    updated_at_ms,
                    ttl_ms,
                },
                dirty,
            )
        })?;

        Ok(Some(meta))
    }

    fn set_entry_sync(
        &self,
        root_dir: &Path,
        key: String,
        value: String,
        category: Option<String>,
        ttl_ms: Option<u64>,
        now_ms: u64,
    ) -> Result<CacheWriteResult, CommandError> {
        if key.is_empty() || key.len() > MAX_CACHE_KEY_BYTES {
            return Err(cache_error(format!(
                "cache key length out of bounds ({} bytes)",
                key.len()
            )));
        }
        let resolved_category = category
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| infer_category(&key).to_string());
        if resolved_category.len() > MAX_CACHE_KEY_BYTES {
            return Err(cache_error(format!(
                "cache category length out of bounds ({} bytes)",
                resolved_category.len()
            )));
        }

        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let path = entry_path(&entries_dir, &key);
        let content_hash = hash_content(&value);

        let _stripe = self
            .stripe_for(&key)
            .lock()
            .map_err(|_| cache_error("cache key lock unavailable"))?;

        // Fast skip-write path: only skip if the backing `.json` file is actually present on disk.
        if path.is_file() {
            let skipped = self.with_inner(root_dir.to_path_buf(), |inner| {
                inner
                    .index
                    .try_skip_write(&key, &resolved_category, content_hash, ttl_ms, now_ms)
                    .is_some()
            })?;
            if skipped {
                return Ok(CacheWriteResult { changed: false });
            }
        }

        let entry = CacheEntry::new(key.clone(), value, Some(resolved_category), now_ms, ttl_ms);
        let size_bytes = match write_entry_atomic(&path, &entry) {
            Ok(size) => size,
            Err(first_error) => {
                // On disk-full / transient write failure, evict stale/cold entries once and retry.
                let reclaim_paths = self.with_inner(root_dir.to_path_buf(), |inner| {
                    let target = inner.max_bytes / 2;
                    let plan = plan_eviction(&inner.index, &inner.entries_dir, target, now_ms);
                    apply_eviction_plan(&mut inner.index, &plan);
                    plan.paths_to_delete
                })?;
                if reclaim_paths.is_empty() {
                    return Err(first_error);
                }
                delete_paths(&reclaim_paths);
                write_entry_atomic(&path, &entry)?
            }
        };

        let paths_to_delete = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner
                .index
                .upsert(IndexRecord::from_entry(&entry, size_bytes, now_ms))?;
            let plan = plan_eviction(&inner.index, &inner.entries_dir, inner.max_bytes, now_ms);
            apply_eviction_plan(&mut inner.index, &plan);
            Ok::<Vec<PathBuf>, CommandError>(plan.paths_to_delete)
        })??;

        delete_paths(&paths_to_delete);
        Ok(CacheWriteResult { changed: true })
    }

    fn remove_entry_sync(&self, root_dir: &Path, key: &str) -> Result<bool, CommandError> {
        if key.is_empty() || key.len() > MAX_CACHE_KEY_BYTES {
            return Ok(false);
        }
        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let path = entry_path(&entries_dir, key);

        let _stripe = self
            .stripe_for(key)
            .lock()
            .map_err(|_| cache_error("cache key lock unavailable"))?;

        let removed = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.index.remove(key).is_some()
        })?;
        let _ = fs::remove_file(&path);
        Ok(removed)
    }

    fn invalidate_prefix_sync(&self, root_dir: &Path, prefix: &str) -> Result<usize, CommandError> {
        if prefix.is_empty() {
            return Ok(0);
        }
        let paths = self.with_inner(root_dir.to_path_buf(), |inner| {
            let keys = inner.index.keys_with_prefix(prefix);
            let mut paths = Vec::with_capacity(keys.len());
            for key in keys {
                if inner.index.remove(&key).is_some() {
                    paths.push(entry_path(&inner.entries_dir, &key));
                }
            }
            paths
        })?;
        let count = paths.len();
        delete_paths(&paths);
        Ok(count)
    }

    fn clear_category_sync(
        &self,
        root_dir: &Path,
        category: &str,
    ) -> Result<CacheStats, CommandError> {
        let (paths, stats) = self.with_inner(root_dir.to_path_buf(), |inner| {
            let keys = inner.index.keys_in_category(category);
            let mut paths = Vec::with_capacity(keys.len());
            for key in keys {
                if inner.index.remove(&key).is_some() {
                    paths.push(entry_path(&inner.entries_dir, &key));
                }
            }
            let stats = CacheStats {
                max_bytes: inner.max_bytes,
                used_bytes: inner.index.total_bytes(),
                entry_count: inner.index.len(),
            };
            (paths, stats)
        })?;
        delete_paths(&paths);
        let _ = self.flush_index_to_disk(root_dir);
        Ok(stats)
    }

    fn stats_sync(&self, root_dir: &Path) -> Result<CacheStats, CommandError> {
        self.with_inner(root_dir.to_path_buf(), |inner| CacheStats {
            max_bytes: inner.max_bytes,
            used_bytes: inner.index.total_bytes(),
            entry_count: inner.index.len(),
        })
    }

    fn category_stats_sync(&self, root_dir: &Path) -> Result<Vec<CategoryCacheStats>, CommandError> {
        self.with_inner(root_dir.to_path_buf(), |inner| {
            inner
                .index
                .category_totals()
                .into_iter()
                .map(|(category, used_bytes, entry_count)| CategoryCacheStats {
                    category,
                    used_bytes,
                    entry_count,
                })
                .collect()
        })
    }

    fn set_max_bytes_sync(
        &self,
        root_dir: &Path,
        max_bytes: u64,
        now_ms: u64,
    ) -> Result<CacheStats, CommandError> {
        let (_, _) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let settings_path = root_dir.join("settings.json");
        write_settings_atomic(&settings_path, max_bytes)?;

        let (paths_to_delete, stats) = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.max_bytes = max_bytes;
            let plan = plan_eviction(&inner.index, &inner.entries_dir, max_bytes, now_ms);
            apply_eviction_plan(&mut inner.index, &plan);
            let stats = CacheStats {
                max_bytes: inner.max_bytes,
                used_bytes: inner.index.total_bytes(),
                entry_count: inner.index.len(),
            };
            (plan.paths_to_delete, stats)
        })?;

        delete_paths(&paths_to_delete);
        let _ = self.flush_index_to_disk(root_dir);
        Ok(stats)
    }

    fn clear_all_sync(&self, root_dir: &Path) -> Result<CacheStats, CommandError> {
        let (entries_dir, stats) = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.index.clear();
            let stats = CacheStats {
                max_bytes: inner.max_bytes,
                used_bytes: 0,
                entry_count: 0,
            };
            (inner.entries_dir.clone(), stats)
        })?;

        if entries_dir.exists() {
            fs::remove_dir_all(&entries_dir)
                .map_err(|error| cache_error(format!("cache clear failed: {error}")))?;
        }
        fs::create_dir_all(&entries_dir)
            .map_err(|error| cache_error(format!("cache directory creation failed: {error}")))?;
        let _ = self.flush_index_to_disk(root_dir);
        Ok(stats)
    }

    fn trim_memory_sync(&self, root_dir: &Path) -> Result<(), CommandError> {
        self.flush_index_to_disk(root_dir)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        if let Some(inner) = guard.as_mut() {
            inner.index.shrink_to_fit();
        }
        Ok(())
    }
}

/// Persists dirty cache index metadata and trims excess allocations synchronously on app exit.
pub fn trim_and_flush(app: &AppHandle) {
    let Ok(root_dir) = cache_root(app) else {
        return;
    };
    let state = Arc::clone(&*app.state::<Arc<CacheState>>());
    let _ = state.trim_memory_sync(&root_dir);
}

/// Schedules cache index flush and memory trim off the window event thread on minimize/hide.
pub fn trim_and_flush_async(app: &AppHandle) {
    let Ok(root_dir) = cache_root(app) else {
        return;
    };
    let state = Arc::clone(&*app.state::<Arc<CacheState>>());
    tauri::async_runtime::spawn_blocking(move || {
        let _ = state.trim_memory_sync(&root_dir);
    });
}

#[tauri::command]
pub async fn cache_get(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    key: String,
) -> Result<Option<String>, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.get_entry_meta_sync(&root_dir, &key, unix_millis())
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))??;

    if let Some((meta, dirty)) = result {
        if dirty {
            Arc::clone(&state).schedule_debounced_flush(root_for_flush);
        }
        return Ok(Some(meta.value));
    }
    Ok(None)
}

#[tauri::command]
pub async fn cache_get_meta(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    key: String,
) -> Result<Option<CacheEntryMeta>, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.get_entry_meta_sync(&root_dir, &key, unix_millis())
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))??;

    if let Some((meta, dirty)) = result {
        if dirty {
            Arc::clone(&state).schedule_debounced_flush(root_for_flush);
        }
        return Ok(Some(meta));
    }
    Ok(None)
}

#[tauri::command]
pub async fn cache_set(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    key: String,
    value: String,
    category: Option<String>,
    ttl_ms: Option<u64>,
) -> Result<CacheWriteResult, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.set_entry_sync(&root_dir, key, value, category, ttl_ms, unix_millis())
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))??;

    Arc::clone(&state).schedule_debounced_flush(root_for_flush);
    Ok(result)
}

#[tauri::command]
pub async fn cache_remove(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    key: String,
) -> Result<bool, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let removed = tauri::async_runtime::spawn_blocking(move || {
        store.remove_entry_sync(&root_dir, &key)
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))??;

    if removed {
        Arc::clone(&state).schedule_debounced_flush(root_for_flush);
    }
    Ok(removed)
}

#[tauri::command]
pub async fn cache_invalidate_prefix(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    prefix: String,
) -> Result<usize, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let count = tauri::async_runtime::spawn_blocking(move || {
        store.invalidate_prefix_sync(&root_dir, &prefix)
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))??;

    if count > 0 {
        Arc::clone(&state).schedule_debounced_flush(root_for_flush);
    }
    Ok(count)
}

#[tauri::command]
pub async fn cache_stats(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<CacheStats, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.stats_sync(&root_dir))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_category_stats(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<Vec<CategoryCacheStats>, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.category_stats_sync(&root_dir))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_clear_category(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    category: String,
) -> Result<CacheStats, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.clear_category_sync(&root_dir, &category))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_set_max_bytes(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    max_bytes: u64,
) -> Result<CacheStats, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        store.set_max_bytes_sync(&root_dir, max_bytes, unix_millis())
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_trim_memory(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<(), CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.trim_memory_sync(&root_dir))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_clear(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<CacheStats, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.clear_all_sync(&root_dir))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::time::SystemTime;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zuno-cache-mod-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn get_never_writes_file_mtime_and_self_heals_missing_or_corrupt_entries() {
        let root = temp_root("get-no-touch");
        let store = CacheState::default();
        let key = "youtube-music:track:v1:abc";

        let res = store
            .set_entry_sync(&root, key.into(), r#"{"id":"abc"}"#.into(), None, Some(60_000), 1_000)
            .unwrap();
        assert!(res.changed);

        let path = entry_path(&root.join("entries"), key);
        let old_mtime = SystemTime::now() - Duration::from_secs(600);
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        let mtime_before = fs::metadata(&path).unwrap().modified().unwrap();

        let (meta, dirty) = store
            .get_entry_meta_sync(&root, key, 2_000)
            .unwrap()
            .expect("hit");
        assert_eq!(meta.value, r#"{"id":"abc"}"#);
        assert_eq!(meta.updated_at_ms, 1_000);
        assert!(dirty);
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            mtime_before,
            "cache_get must not touch disk mtime"
        );

        // Corrupt the entry on disk -> read misses, deletes the corrupt file, and self-heals index count to 0.
        fs::write(&path, b"{corrupt").unwrap();
        assert!(store.get_entry_meta_sync(&root, key, 3_000).unwrap().is_none());
        assert!(!path.exists(), "corrupt entry file must be deleted on read");
        assert_eq!(store.stats_sync(&root).unwrap().entry_count, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn external_file_deletion_prevents_skip_write_and_rewrites_entry() {
        let root = temp_root("external-delete");
        let store = CacheState::default();
        let key = "youtube-music:library:v11";
        let payload = r#"{"albums":[]}"#;

        store
            .set_entry_sync(&root, key.into(), payload.into(), None, None, 1_000)
            .unwrap();
        let path = entry_path(&root.join("entries"), key);
        assert!(path.is_file());

        // Same content with file intact -> skips disk write, bumps updated_at_ms.
        let skipped = store
            .set_entry_sync(&root, key.into(), payload.into(), None, None, 2_000)
            .unwrap();
        assert!(!skipped.changed);
        let (meta, _) = store.get_entry_meta_sync(&root, key, 2_500).unwrap().unwrap();
        assert_eq!(meta.updated_at_ms, 2_000);

        // Delete the entry externally -> must NOT skip write; must restore file on disk.
        fs::remove_file(&path).unwrap();
        let restored = store
            .set_entry_sync(&root, key.into(), payload.into(), None, None, 3_000)
            .unwrap();
        assert!(restored.changed);
        assert!(path.is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prefix_invalidation_and_category_clear_update_index_and_disk() {
        let root = temp_root("invalidate");
        let store = CacheState::default();

        store
            .set_entry_sync(&root, "acct:a:youtube-music:playlist-tracks:v6:PL1".into(), "[]".into(), None, None, 100)
            .unwrap();
        store
            .set_entry_sync(&root, "acct:a:youtube-music:playlist-tracks:v6:PL2".into(), "[]".into(), None, None, 100)
            .unwrap();
        store
            .set_entry_sync(&root, "lyrics:synced:v3:auto:vid1".into(), "{}".into(), None, None, 100)
            .unwrap();

        let cats = store.category_stats_sync(&root).unwrap();
        assert_eq!(cats.len(), 2);

        let removed = store
            .invalidate_prefix_sync(&root, "acct:a:youtube-music:playlist-tracks:")
            .unwrap();
        assert_eq!(removed, 2);
        assert_eq!(store.stats_sync(&root).unwrap().entry_count, 1);

        let stats = store.clear_category_sync(&root, "lyrics").unwrap();
        assert_eq!(stats.entry_count, 0);
        assert_eq!(stats.used_bytes, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trim_memory_flushes_dirty_index_and_preserves_custom_max_bytes() {
        let root = temp_root("trim-flush");
        let store = CacheState::default();
        assert_eq!(store.stats_sync(&root).unwrap().max_bytes, DEFAULT_CACHE_MAX_BYTES);

        store
            .set_max_bytes_sync(&root, 128 * 1024 * 1024, 100)
            .unwrap();
        store
            .set_entry_sync(&root, "youtube-music:track:v1:t1".into(), "{}".into(), None, None, 200)
            .unwrap();

        store.trim_memory_sync(&root).unwrap();
        assert!(CacheIndex::index_path(&root).is_file());

        // Re-open in a fresh CacheState -> loads custom max_bytes and entry count from index.bin.
        let store2 = CacheState::default();
        let stats = store2.stats_sync(&root).unwrap();
        assert_eq!(stats.max_bytes, 128 * 1024 * 1024);
        assert_eq!(stats.entry_count, 1);

        let _ = fs::remove_dir_all(&root);
    }
}
