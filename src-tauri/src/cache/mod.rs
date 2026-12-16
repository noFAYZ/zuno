pub mod entry;
pub mod eviction;
pub mod index;

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::{unix_millis, CommandError};

use self::entry::{
    ensure_private_dir, ensure_private_file, entry_path, format_unwritable_cache_message,
    hash_content, hash_key, infer_category, read_entry, read_entry_with_limit, write_bytes_atomic,
    write_entry_atomic_checked, CacheEntry, MAX_CACHE_ENTRY_FILE_BYTES, MAX_CACHE_KEY_BYTES,
};
use self::eviction::{plan_eviction, try_delete_path_under_stripe};
use self::index::{CacheIndex, IndexRecord};

pub const DEFAULT_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const INDEX_FLUSH_DEBOUNCE: Duration = Duration::from_secs(30);
const STRIPE_COUNT: usize = 64;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSettings {
    pub max_bytes: u64,
    #[serde(default)]
    pub disabled_categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub max_bytes: u64,
    pub used_bytes: u64,
    pub entry_count: usize,
    pub writable: bool,
    pub write_error: Option<String>,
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
    pub writable: bool,
    pub write_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntryMeta {
    pub value: String,
    pub category: String,
    pub updated_at_ms: u64,
    pub ttl_ms: Option<u64>,
    pub retention_expired: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyCacheStatus {
    pub exists: bool,
    pub used_bytes: u64,
    pub entry_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyCacheMigrateResult {
    pub imported_count: usize,
    pub skipped_count: usize,
}

enum EntryCommitOutcome {
    Committed,
    SkippedStaleOrDisabled,
    Unwritable(Option<String>),
}

struct CacheInner {
    root_dir: PathBuf,
    entries_dir: PathBuf,
    max_bytes: u64,
    disabled_categories: HashSet<String>,
    write_generation: u64,
    category_generations: HashMap<String, u64>,
    read_only_fallback: bool,
    write_error: Option<String>,
    pending_retries: HashMap<String, u64>,
    next_retry_id: u64,
    index: CacheIndex,
}

impl CacheInner {
    fn category_generation(&self, category: &str) -> u64 {
        self.category_generations.get(category).copied().unwrap_or(0)
    }

    fn bump_category_generation(&mut self, category: &str) {
        let next = self.category_generation(category).wrapping_add(1);
        self.category_generations.insert(category.to_string(), next);
    }

    fn bump_write_generation(&mut self) {
        self.write_generation = self.write_generation.wrapping_add(1);
    }

    fn register_pending_retry(&mut self, key: &str) -> u64 {
        self.next_retry_id = self.next_retry_id.wrapping_add(1);
        if self.next_retry_id == 0 {
            self.next_retry_id = 1;
        }
        let id = self.next_retry_id;
        self.pending_retries.insert(key.to_string(), id);
        id
    }

    fn clear_pending_retry(&mut self, key: &str, retry_id: u64) {
        if self.pending_retries.get(key) == Some(&retry_id) {
            self.pending_retries.remove(key);
        }
    }

    fn take_pending_retry(&mut self, key: &str, retry_id: u64) -> bool {
        if self.pending_retries.get(key) == Some(&retry_id) {
            self.pending_retries.remove(key);
            true
        } else {
            false
        }
    }

    fn index_upsert(&mut self, record: IndexRecord) -> Result<(), CommandError> {
        self.pending_retries.remove(&record.key);
        self.index.upsert(record)
    }

    fn index_try_skip_write(
        &mut self,
        key: &str,
        category: &str,
        content_hash: u64,
        ttl_ms: Option<u64>,
        now_ms: u64,
    ) -> Option<IndexRecord> {
        let result = self
            .index
            .try_skip_write(key, category, content_hash, ttl_ms, now_ms);
        if result.is_some() {
            self.pending_retries.remove(key);
        }
        result
    }

    fn index_remove(&mut self, key: &str) -> Option<IndexRecord> {
        let removed = self.index.remove(key);
        if removed.is_some() {
            self.pending_retries.remove(key);
        }
        removed
    }

    fn index_clear(&mut self) {
        self.pending_retries.clear();
        self.index.clear();
    }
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
    settings_lock: Mutex<()>,
    legacy_lock: Mutex<()>,
    stripes: Vec<Mutex<()>>,
    flush_scheduled: AtomicBool,
    shutdown_requested: AtomicBool,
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
            settings_lock: Mutex::new(()),
            legacy_lock: Mutex::new(()),
            stripes,
            flush_scheduled: AtomicBool::new(false),
            shutdown_requested: AtomicBool::new(false),
        }
    }
}

fn cache_error(message: impl Into<String>) -> CommandError {
    CommandError {
        message: message.into(),
    }
}

fn log_cache_command_error(action: &str, error: &CommandError) {
    eprintln!("[internal][tauri][error] {action}: {}", error.message);
}

fn cache_root(app: &AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("data-cache-v2"))
        .map_err(|error| cache_error(format!("cache directory unavailable: {error}")))
}

fn legacy_cache_root(app: &AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("data-cache-v1"))
        .map_err(|error| cache_error(format!("cache directory unavailable: {error}")))
}

fn is_reusable_public_legacy_key(key: &str) -> bool {
    key.starts_with("lyrics:")
        || key.starts_with("translate:")
        || key.starts_with("youtube-music:track:")
}

fn read_settings_from_disk(settings_path: &Path) -> (u64, HashSet<String>) {
    let parsed = fs::read(settings_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<CacheSettings>(&bytes).ok());
    match parsed {
        Some(settings) => {
            let disabled = settings
                .disabled_categories
                .into_iter()
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect();
            (settings.max_bytes, disabled)
        }
        None => (DEFAULT_CACHE_MAX_BYTES, HashSet::new()),
    }
}

fn write_settings_atomic(
    settings_path: &Path,
    max_bytes: u64,
    disabled_categories: &HashSet<String>,
) -> Result<(), CommandError> {
    let sorted_disabled: Vec<String> = disabled_categories
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let bytes = serde_json::to_vec(&CacheSettings {
        max_bytes,
        disabled_categories: sorted_disabled,
    })
    .map_err(|error| cache_error(format!("serialization failed: {error}")))?;
    write_bytes_atomic(settings_path, &bytes, "cache settings")
}

fn cleanup_stale_temp_files(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() || !ft.is_file() {
            continue;
        }
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("tmp") {
            let _ = fs::remove_file(path);
        }
    }
}

fn is_ttl_expired(updated_at_ms: u64, ttl_ms: Option<u64>, now_ms: u64) -> bool {
    ttl_ms.is_some_and(|ttl| ttl > 0 && now_ms.saturating_sub(updated_at_ms) >= ttl)
}

impl CacheState {
    fn stripe_index_for(&self, key: &str) -> usize {
        (hash_key(key) % (self.stripes.len() as u64)) as usize
    }

    fn stripe_for(&self, key: &str) -> &Mutex<()> {
        &self.stripes[self.stripe_index_for(key)]
    }

    /// Removes and deletes `(key, expected_write_seq)` targets one stripe at a time in ascending
    /// stripe order. Files are deleted on disk BEFORE removing records from `CacheIndex`, and any
    /// key whose `write_seq` changed (rewritten concurrently) is skipped so newly written entry
    /// files are never deleted behind the index's back.
    fn remove_targets_sync(
        &self,
        root_dir: &Path,
        entries_dir: &Path,
        targets: impl IntoIterator<Item = (String, u64)>,
    ) -> Result<(usize, bool), CommandError> {
        let mut by_stripe: BTreeMap<usize, Vec<(String, u64)>> = BTreeMap::new();
        for (key, write_seq) in targets {
            by_stripe
                .entry(self.stripe_index_for(&key))
                .or_default()
                .push((key, write_seq));
        }

        let mut removed_count = 0usize;
        let mut skipped_rewritten = false;
        let mut first_delete_error: Option<std::io::Error> = None;

        for (stripe_idx, bucket) in by_stripe {
            let _stripe = self.stripes[stripe_idx]
                .lock()
                .map_err(|_| cache_error("cache key lock unavailable"))?;

            let to_delete = self.with_inner(root_dir.to_path_buf(), |inner| {
                let mut candidates = Vec::new();
                for (key, expected_seq) in bucket {
                    match inner.index.get(&key) {
                        Some(record) if record.write_seq == expected_seq => {
                            let path = entry_path(entries_dir, &key);
                            candidates.push((key, expected_seq, path));
                        }
                        Some(_) => {
                            skipped_rewritten = true;
                        }
                        None => {}
                    }
                }
                candidates
            })?;

            let mut deleted_keys = Vec::with_capacity(to_delete.len());
            for (key, expected_seq, path) in to_delete {
                match try_delete_path_under_stripe(&path) {
                    Ok(()) => deleted_keys.push((key, expected_seq)),
                    Err(error) => {
                        if first_delete_error.is_none() {
                            first_delete_error = Some(error);
                        }
                    }
                }
            }

            if !deleted_keys.is_empty() {
                self.with_inner(root_dir.to_path_buf(), |inner| {
                    for (key, expected_seq) in deleted_keys {
                        if inner
                            .index
                            .get(&key)
                            .is_some_and(|record| record.write_seq == expected_seq)
                            && inner.index_remove(&key).is_some()
                        {
                            removed_count += 1;
                        }
                    }
                })?;
            }
        }

        if let Some(error) = first_delete_error {
            return Err(cache_error(format!("cache delete failed: {error}")));
        }

        Ok((removed_count, skipped_rewritten))
    }

    fn evict_to_budget_sync(
        &self,
        root_dir: &Path,
        entries_dir: &Path,
        budget_override: Option<u64>,
        now_ms: u64,
    ) -> Result<usize, CommandError> {
        let mut total_removed = 0usize;
        for _ in 0..3 {
            let targets = self.with_inner(root_dir.to_path_buf(), |inner| {
                let budget = budget_override.unwrap_or(inner.max_bytes);
                plan_eviction(&inner.index, budget, now_ms)
            })?;
            if targets.is_empty() {
                break;
            }
            let (removed, skipped_rewritten) = self.remove_targets_sync(
                root_dir,
                entries_dir,
                targets.into_iter().map(|target| (target.key, target.write_seq)),
            )?;
            total_removed += removed;
            if !skipped_rewritten || removed == 0 {
                break;
            }
        }
        Ok(total_removed)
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
        ensure_private_dir(&root_dir)?;
        ensure_private_dir(&entries_dir)?;
        ensure_private_file(&settings_path)?;
        ensure_private_file(&CacheIndex::index_path(&root_dir))?;
        cleanup_stale_temp_files(&root_dir);
        cleanup_stale_temp_files(&entries_dir);
        let (max_bytes, disabled_categories) = read_settings_from_disk(&settings_path);
        let index = CacheIndex::load_or_rebuild(&root_dir, &entries_dir, unix_millis());

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let inner = guard.get_or_insert_with(|| CacheInner {
            root_dir,
            entries_dir,
            max_bytes,
            disabled_categories,
            write_generation: 0,
            category_generations: HashMap::new(),
            read_only_fallback: false,
            write_error: None,
            pending_retries: HashMap::new(),
            next_retry_id: 0,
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
            let flush_state = Arc::clone(&state);
            match tauri::async_runtime::spawn_blocking(move || {
                flush_state.flush_index_to_disk(&root_dir)
            })
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    log_cache_command_error("cache background index flush failed", &error)
                }
                Err(error) => eprintln!(
                    "[internal][tauri][error] cache background flush task failed: {error}"
                ),
            }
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
        allow_expired: bool,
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

        enum FastCheck {
            Miss,
            Expired,
            Proceed,
        }

        let fast_check = self.with_inner(root_dir.to_path_buf(), |inner| {
            let Some(record) = inner.index.get(key) else {
                return FastCheck::Miss;
            };
            if inner.disabled_categories.contains(&record.category) {
                return FastCheck::Miss;
            }
            if !allow_expired && record.is_expired(now_ms) {
                return FastCheck::Expired;
            }
            FastCheck::Proceed
        })?;

        match fast_check {
            FastCheck::Miss => return Ok(None),
            FastCheck::Expired => {
                if try_delete_path_under_stripe(&path).is_ok() {
                    let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                        inner.index_remove(key).is_some()
                    })?;
                }
                return Ok(None);
            }
            FastCheck::Proceed => {}
        }

        // Check disk for payload and self-heal if the file is missing or corrupt.
        let disk_entry = read_entry(&path).filter(|entry| entry.key == key);
        let Some(entry) = disk_entry else {
            if try_delete_path_under_stripe(&path).is_ok() {
                let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                    inner.index_remove(key).is_some()
                })?;
            }
            return Ok(None);
        };

        enum ReadOutcome {
            Miss,
            Expired,
            Hit(CacheEntryMeta, bool),
        }

        let outcome = self.with_inner(root_dir.to_path_buf(), |inner| {
            let Some((authoritative_updated_at_ms, authoritative_ttl_ms, indexed_category)) =
                inner
                    .index
                    .get(key)
                    .map(|r| (r.updated_at_ms, r.ttl_ms, r.category.clone()))
            else {
                return ReadOutcome::Miss;
            };
            if inner.disabled_categories.contains(&indexed_category)
                || inner.disabled_categories.contains(&entry.category)
            {
                return ReadOutcome::Miss;
            }
            let retention_expired =
                is_ttl_expired(authoritative_updated_at_ms, authoritative_ttl_ms, now_ms);
            if retention_expired && !allow_expired {
                return ReadOutcome::Expired;
            }

            let record = inner.index.record_access(key, now_ms).cloned();
            let (updated_at_ms, ttl_ms, category) = match record {
                Some(r) => (r.updated_at_ms, r.ttl_ms, r.category),
                None => (
                    authoritative_updated_at_ms,
                    authoritative_ttl_ms,
                    indexed_category,
                ),
            };
            let dirty = inner.index.is_dirty();
            ReadOutcome::Hit(
                CacheEntryMeta {
                    value: entry.value,
                    category,
                    updated_at_ms,
                    ttl_ms,
                    retention_expired,
                },
                dirty,
            )
        })?;

        match outcome {
            ReadOutcome::Miss => Ok(None),
            ReadOutcome::Expired => {
                if try_delete_path_under_stripe(&path).is_ok() {
                    let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                        inner.index_remove(key).is_some()
                    })?;
                }
                Ok(None)
            }
            ReadOutcome::Hit(meta, dirty) => Ok(Some((meta, dirty))),
        }
    }

    fn commit_written_entry(
        &self,
        root_dir: &Path,
        path: &Path,
        entry: &CacheEntry,
        size_bytes: u64,
        generations: (u64, u64),
        now_ms: u64,
    ) -> Result<bool, CommandError> {
        let (expected_write_gen, expected_cat_gen) = generations;
        let committed = self.with_inner(root_dir.to_path_buf(), |inner| {
            if inner.disabled_categories.contains(&entry.category)
                || inner.write_generation != expected_write_gen
                || inner.category_generation(&entry.category) != expected_cat_gen
            {
                return Ok(false);
            }
            inner
                .index_upsert(IndexRecord::from_entry(entry, size_bytes, now_ms))
                .map(|()| true)
        })??;

        if !committed {
            let _ = fs::remove_file(path);
        }
        Ok(committed)
    }

    fn mark_unwritable(&self, root_dir: &Path, kind: std::io::ErrorKind) -> Option<String> {
        let message = format_unwritable_cache_message(root_dir, kind);
        let first_notice = self
            .with_inner(root_dir.to_path_buf(), |inner| {
                let was_writable = !inner.read_only_fallback;
                inner.read_only_fallback = true;
                inner.write_error = Some(message.clone());
                was_writable
            })
            .unwrap_or(false);
        if first_notice {
            // Omit full filesystem path from diagnostic logs so local usernames are not leaked.
            eprintln!(
                "[internal][tauri][warn] cache folder is unwritable ({kind:?}); keeping session cache in memory"
            );
        }
        Some(message)
    }

    fn write_and_commit_entry_under_stripe<'a>(
        &'a self,
        root_dir: &Path,
        entries_dir: &Path,
        stripe_guard: std::sync::MutexGuard<'a, ()>,
        entry: &CacheEntry,
        generations: (u64, u64),
        now_ms: u64,
    ) -> Result<EntryCommitOutcome, CommandError> {
        let path = entry_path(entries_dir, &entry.key);
        let (write_gen, cat_gen) = generations;
        match write_entry_atomic_checked(&path, entry) {
            Ok(size_bytes) => {
                let committed =
                    self.commit_written_entry(root_dir, &path, entry, size_bytes, generations, now_ms)?;
                Ok(if committed {
                    EntryCommitOutcome::Committed
                } else {
                    EntryCommitOutcome::SkippedStaleOrDisabled
                })
            }
            Err(first_error) => {
                if first_error.is_unwritable {
                    return Ok(EntryCommitOutcome::Unwritable(
                        self.mark_unwritable(root_dir, first_error.kind),
                    ));
                }
                if !first_error.may_be_disk_full {
                    return Err(first_error.command);
                }
                // Register a per-key retry token before releasing this key's stripe so any
                // concurrent write, skip-write, or delete for `entry.key` aborts this stale retry.
                let (retry_id, half_budget) = self.with_inner(root_dir.to_path_buf(), |inner| {
                    (inner.register_pending_retry(&entry.key), inner.max_bytes / 2)
                })?;
                drop(stripe_guard);

                let reclaimed = match self.evict_to_budget_sync(
                    root_dir,
                    entries_dir,
                    Some(half_budget),
                    now_ms,
                ) {
                    Ok(reclaimed) if reclaimed > 0 => reclaimed,
                    Ok(_) => {
                        let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                            inner.clear_pending_retry(&entry.key, retry_id);
                        });
                        return Err(first_error.command);
                    }
                    Err(err) => {
                        let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                            inner.clear_pending_retry(&entry.key, retry_id);
                        });
                        return Err(err);
                    }
                };
                let _ = reclaimed;

                let _retry_stripe = match self.stripe_for(&entry.key).lock() {
                    Ok(guard) => guard,
                    Err(_) => {
                        let _ = self.with_inner(root_dir.to_path_buf(), |inner| {
                            inner.clear_pending_retry(&entry.key, retry_id);
                        });
                        return Err(cache_error("cache key lock unavailable"));
                    }
                };
                // Re-check per-key retry token and global/category gates before spending disk I/O.
                let still_allowed = self.with_inner(root_dir.to_path_buf(), |inner| {
                    inner.take_pending_retry(&entry.key, retry_id)
                        && !inner.read_only_fallback
                        && !inner.disabled_categories.contains(&entry.category)
                        && inner.write_generation == write_gen
                        && inner.category_generation(&entry.category) == cat_gen
                })?;
                if !still_allowed {
                    return Ok(EntryCommitOutcome::SkippedStaleOrDisabled);
                }
                let size_bytes = match write_entry_atomic_checked(&path, entry) {
                    Ok(size) => size,
                    Err(retry_err) if retry_err.is_unwritable => {
                        return Ok(EntryCommitOutcome::Unwritable(
                            self.mark_unwritable(root_dir, retry_err.kind),
                        ));
                    }
                    Err(retry_err) => return Err(retry_err.command),
                };
                let committed =
                    self.commit_written_entry(root_dir, &path, entry, size_bytes, generations, now_ms)?;
                Ok(if committed {
                    EntryCommitOutcome::Committed
                } else {
                    EntryCommitOutcome::SkippedStaleOrDisabled
                })
            }
        }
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

        enum PreWriteCheck {
            BlockedOrSkipped { writable: bool, write_error: Option<String> },
            Proceed { write_gen: u64, cat_gen: u64 },
        }

        let committed = {
            let stripe_guard = self
                .stripe_for(&key)
                .lock()
                .map_err(|_| cache_error("cache key lock unavailable"))?;

            let check = self.with_inner(root_dir.to_path_buf(), |inner| {
                if inner.read_only_fallback {
                    return PreWriteCheck::BlockedOrSkipped {
                        writable: false,
                        write_error: inner.write_error.clone(),
                    };
                }
                if inner.disabled_categories.contains(&resolved_category) {
                    return PreWriteCheck::BlockedOrSkipped {
                        writable: true,
                        write_error: None,
                    };
                }
                if path.is_file()
                    && inner
                        .index_try_skip_write(&key, &resolved_category, content_hash, ttl_ms, now_ms)
                        .is_some()
                {
                    return PreWriteCheck::BlockedOrSkipped {
                        writable: true,
                        write_error: None,
                    };
                }
                PreWriteCheck::Proceed {
                    write_gen: inner.write_generation,
                    cat_gen: inner.category_generation(&resolved_category),
                }
            })?;

            let PreWriteCheck::Proceed { write_gen, cat_gen } = check else {
                if let PreWriteCheck::BlockedOrSkipped { writable, write_error } = check {
                    return Ok(CacheWriteResult {
                        changed: false,
                        writable,
                        write_error,
                    });
                }
                unreachable!();
            };

            let entry = CacheEntry::new(key.clone(), value, Some(resolved_category), now_ms, ttl_ms);
            match self.write_and_commit_entry_under_stripe(
                root_dir,
                &entries_dir,
                stripe_guard,
                &entry,
                (write_gen, cat_gen),
                now_ms,
            )? {
                EntryCommitOutcome::Committed => true,
                EntryCommitOutcome::SkippedStaleOrDisabled => false,
                EntryCommitOutcome::Unwritable(message) => {
                    return Ok(CacheWriteResult {
                        changed: false,
                        writable: false,
                        write_error: message,
                    });
                }
            }
        };

        if !committed {
            return Ok(CacheWriteResult {
                changed: false,
                writable: true,
                write_error: None,
            });
        }

        self.evict_to_budget_sync(root_dir, &entries_dir, None, now_ms)?;
        Ok(CacheWriteResult {
            changed: true,
            writable: true,
            write_error: None,
        })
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

        let owns_disk_file = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.index.get(key).is_some()
        })?;
        let should_delete_disk =
            owns_disk_file || read_entry(&path).is_some_and(|entry| entry.key == key);
        if should_delete_disk {
            try_delete_path_under_stripe(&path)
                .map_err(|error| cache_error(format!("cache remove failed: {error}")))?;
        }
        self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.index_remove(key).is_some()
        })
    }

    fn invalidate_prefix_sync(&self, root_dir: &Path, prefix: &str) -> Result<usize, CommandError> {
        if prefix.is_empty() {
            return Ok(0);
        }
        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let targets = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.index.targets_with_prefix(prefix)
        })?;
        let (removed, _) = self.remove_targets_sync(root_dir, &entries_dir, targets)?;
        Ok(removed)
    }

    fn clear_category_sync(
        &self,
        root_dir: &Path,
        category: &str,
    ) -> Result<CacheStats, CommandError> {
        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let targets = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.bump_category_generation(category);
            inner.index.targets_in_category(category)
        })?;
        let _ = self.remove_targets_sync(root_dir, &entries_dir, targets)?;
        let stats = self.stats_sync(root_dir)?;
        if let Err(error) = self.flush_index_to_disk(root_dir) {
            log_cache_command_error("cache category index flush failed", &error);
        }
        Ok(stats)
    }

    fn set_disabled_categories_sync(
        &self,
        root_dir: &Path,
        categories: Vec<String>,
    ) -> Result<CacheStats, CommandError> {
        let normalized: HashSet<String> = categories
            .into_iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();

        let (to_clear, committed_stats) = {
            self.ensure_initialized_for_root(root_dir.to_path_buf())?;
            let _settings_guard = self
                .settings_lock
                .lock()
                .map_err(|_| cache_error("cache settings lock unavailable"))?;
            let mut inner_guard = self
                .inner
                .lock()
                .map_err(|_| cache_error("cache lock unavailable"))?;
            let inner = inner_guard
                .as_mut()
                .ok_or_else(|| cache_error("cache state missing after initialization"))?;
            let settings_path = root_dir.join("settings.json");
            // Persist before publishing in-memory changes so failed disk writes never diverge.
            write_settings_atomic(&settings_path, inner.max_bytes, &normalized)?;

            let mut changed_disabled = Vec::new();
            for category in &normalized {
                inner.bump_category_generation(category);
                changed_disabled.push(category.clone());
            }
            inner.disabled_categories = normalized.clone();
            let committed_stats = CacheStats {
                max_bytes: inner.max_bytes,
                used_bytes: inner.index.total_bytes(),
                entry_count: inner.index.len(),
                writable: !inner.read_only_fallback,
                write_error: inner.write_error.clone(),
            };
            (changed_disabled, committed_stats)
        };

        for category in to_clear {
            if let Err(error) = self.clear_category_sync(root_dir, &category) {
                eprintln!(
                    "[internal][tauri][error] cache disabled-category cleanup failed category={category} error={}",
                    error.message
                );
            }
        }

        match self.stats_sync(root_dir) {
            Ok(stats) => Ok(stats),
            Err(error) => {
                log_cache_command_error("cache stats refresh after privacy update failed", &error);
                Ok(committed_stats)
            }
        }
    }

    fn stats_sync(&self, root_dir: &Path) -> Result<CacheStats, CommandError> {
        self.with_inner(root_dir.to_path_buf(), |inner| CacheStats {
            max_bytes: inner.max_bytes,
            used_bytes: inner.index.total_bytes(),
            entry_count: inner.index.len(),
            writable: !inner.read_only_fallback,
            write_error: inner.write_error.clone(),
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
        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        {
            let _settings_guard = self
                .settings_lock
                .lock()
                .map_err(|_| cache_error("cache settings lock unavailable"))?;
            let disabled_categories = self.with_inner(root_dir.to_path_buf(), |inner| {
                inner.disabled_categories.clone()
            })?;
            let settings_path = root_dir.join("settings.json");
            // Persist before mutating `inner.max_bytes` so failed writes leave runtime state intact.
            write_settings_atomic(&settings_path, max_bytes, &disabled_categories)?;
            self.with_inner(root_dir.to_path_buf(), |inner| {
                inner.max_bytes = max_bytes;
                inner.read_only_fallback = false;
                inner.write_error = None;
            })?;
        }
        let _ = self.evict_to_budget_sync(root_dir, &entries_dir, Some(max_bytes), now_ms)?;
        let stats = self.stats_sync(root_dir)?;
        if let Err(error) = self.flush_index_to_disk(root_dir) {
            log_cache_command_error("cache max-size index flush failed", &error);
        }
        Ok(stats)
    }

    fn clear_all_sync(&self, root_dir: &Path) -> Result<CacheStats, CommandError> {
        let (_, _) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let mut stripe_guards = Vec::with_capacity(self.stripes.len());
        for stripe in &self.stripes {
            stripe_guards.push(
                stripe
                    .lock()
                    .map_err(|_| cache_error("cache key lock unavailable"))?,
            );
        }

        let entries_dir = self.with_inner(root_dir.to_path_buf(), |inner| inner.entries_dir.clone())?;

        if entries_dir.exists() {
            fs::remove_dir_all(&entries_dir)
                .map_err(|error| cache_error(format!("cache clear failed: {error}")))?;
        }
        ensure_private_dir(&entries_dir)?;

        let stats = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.bump_write_generation();
            inner.index_clear();
            inner.read_only_fallback = false;
            inner.write_error = None;
            CacheStats {
                max_bytes: inner.max_bytes,
                used_bytes: 0,
                entry_count: 0,
                writable: true,
                write_error: None,
            }
        })?;
        drop(stripe_guards);

        if let Err(error) = self.flush_index_to_disk(root_dir) {
            let kind = if error.message.contains("Permission denied") {
                std::io::ErrorKind::PermissionDenied
            } else {
                std::io::ErrorKind::Other
            };
            let msg = self.mark_unwritable(root_dir, kind);
            return Ok(CacheStats {
                writable: false,
                write_error: msg,
                ..stats
            });
        }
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

    fn legacy_status_sync(&self, legacy_root: &Path) -> Result<LegacyCacheStatus, CommandError> {
        let _legacy_guard = self
            .legacy_lock
            .lock()
            .map_err(|_| cache_error("legacy cache lock unavailable"))?;
        let Ok(root_meta) = fs::symlink_metadata(legacy_root) else {
            return Ok(LegacyCacheStatus {
                exists: false,
                used_bytes: 0,
                entry_count: 0,
            });
        };
        if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
            return Ok(LegacyCacheStatus {
                exists: false,
                used_bytes: 0,
                entry_count: 0,
            });
        }

        let entries_dir = legacy_root.join("entries");
        let Ok(entries_meta) = fs::symlink_metadata(&entries_dir) else {
            return Ok(LegacyCacheStatus {
                exists: true,
                used_bytes: 0,
                entry_count: 0,
            });
        };
        if entries_meta.file_type().is_symlink() || !entries_meta.is_dir() {
            return Ok(LegacyCacheStatus {
                exists: true,
                used_bytes: 0,
                entry_count: 0,
            });
        }

        let mut used_bytes = 0u64;
        let mut entry_count = 0usize;
        let Ok(dir_entries) = fs::read_dir(&entries_dir) else {
            return Ok(LegacyCacheStatus {
                exists: true,
                used_bytes: 0,
                entry_count: 0,
            });
        };
        for item in dir_entries.flatten() {
            let Ok(ft) = item.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_file() {
                continue;
            }
            let path = item.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            if let Ok(meta) = fs::symlink_metadata(&path) {
                if !meta.file_type().is_symlink() && meta.is_file() {
                    used_bytes = used_bytes.saturating_add(meta.len());
                    entry_count += 1;
                }
            }
        }

        Ok(LegacyCacheStatus {
            exists: true,
            used_bytes,
            entry_count,
        })
    }

    fn migrate_legacy_sync(
        &self,
        root_dir: &Path,
        legacy_root: &Path,
        now_ms: u64,
    ) -> Result<LegacyCacheMigrateResult, CommandError> {
        let _legacy_guard = self
            .legacy_lock
            .lock()
            .map_err(|_| cache_error("legacy cache lock unavailable"))?;
        let Ok(root_meta) = fs::symlink_metadata(legacy_root) else {
            return Ok(LegacyCacheMigrateResult {
                imported_count: 0,
                skipped_count: 0,
            });
        };
        if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
            return Ok(LegacyCacheMigrateResult {
                imported_count: 0,
                skipped_count: 0,
            });
        }

        let legacy_entries_dir = legacy_root.join("entries");
        let Ok(entries_meta) = fs::symlink_metadata(&legacy_entries_dir) else {
            return Ok(LegacyCacheMigrateResult {
                imported_count: 0,
                skipped_count: 0,
            });
        };
        if entries_meta.file_type().is_symlink() || !entries_meta.is_dir() {
            return Ok(LegacyCacheMigrateResult {
                imported_count: 0,
                skipped_count: 0,
            });
        }

        let (_, entries_dir) = self.ensure_initialized_for_root(root_dir.to_path_buf())?;
        let (start_write_gen, start_max_bytes, start_cat_gens) =
            self.with_inner(root_dir.to_path_buf(), |inner| {
                let mut cats = HashMap::new();
                for cat in ["lyrics", "translation", "track"] {
                    cats.insert(cat.to_string(), inner.category_generation(cat));
                }
                (inner.write_generation, inner.max_bytes, cats)
            })?;
        let entry_byte_cap = if start_max_bytes > 0 {
            MAX_CACHE_ENTRY_FILE_BYTES.min(start_max_bytes)
        } else {
            MAX_CACHE_ENTRY_FILE_BYTES
        };

        let dir_entries = fs::read_dir(&legacy_entries_dir)
            .map_err(|error| cache_error(format!("legacy cache read failed: {error}")))?;

        let mut imported_count = 0usize;
        let mut skipped_count = 0usize;

        for item in dir_entries {
            if self.shutdown_requested.load(Ordering::Acquire) {
                break;
            }
            let Ok(item) = item else {
                skipped_count += 1;
                continue;
            };
            let Ok(ft) = item.file_type() else {
                skipped_count += 1;
                continue;
            };
            if ft.is_symlink() || !ft.is_file() {
                continue;
            }
            let src_path = item.path();
            if src_path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }

            let Some(mut entry) = read_entry_with_limit(&src_path, entry_byte_cap) else {
                skipped_count += 1;
                continue;
            };
            if entry.updated_at_ms == 0 {
                entry.updated_at_ms = now_ms;
            }
            if !is_reusable_public_legacy_key(&entry.key) {
                skipped_count += 1;
                continue;
            }
            if serde_json::from_str::<serde::de::IgnoredAny>(&entry.value).is_err() {
                skipped_count += 1;
                continue;
            }
            let canonical_category = infer_category(&entry.key);
            if canonical_category == "other" {
                skipped_count += 1;
                continue;
            }
            entry.category = canonical_category.to_string();
            entry.content_hash = Some(hash_content(&entry.value));
            let expected_cat_gen = start_cat_gens.get(&entry.category).copied().unwrap_or(0);

            let dest_path = entry_path(&entries_dir, &entry.key);
            let outcome = {
                let stripe_guard = self
                    .stripe_for(&entry.key)
                    .lock()
                    .map_err(|_| cache_error("cache key lock unavailable"))?;

                enum PreMigrateCheck {
                    Unwritable(String),
                    ClearedDuringMigration,
                    Skip,
                    CheckExisting,
                    Proceed,
                }

                let check = self.with_inner(root_dir.to_path_buf(), |inner| {
                    if inner.write_generation != start_write_gen
                        || inner.category_generation(&entry.category) != expected_cat_gen
                    {
                        return PreMigrateCheck::ClearedDuringMigration;
                    }
                    if inner.read_only_fallback {
                        return PreMigrateCheck::Unwritable(
                            inner
                                .write_error
                                .clone()
                                .unwrap_or_else(|| "cache folder is unwritable".to_string()),
                        );
                    }
                    if inner.disabled_categories.contains(&entry.category) {
                        return PreMigrateCheck::Skip;
                    }
                    if inner.index.get(&entry.key).is_some() && dest_path.is_file() {
                        return PreMigrateCheck::CheckExisting;
                    }
                    PreMigrateCheck::Proceed
                })?;

                match check {
                    PreMigrateCheck::Unwritable(msg) => return Err(cache_error(msg)),
                    PreMigrateCheck::ClearedDuringMigration => {
                        return Err(cache_error(
                            "Cache was cleared while migration was in progress; legacy cache was kept intact.",
                        ));
                    }
                    PreMigrateCheck::Skip => {
                        skipped_count += 1;
                        continue;
                    }
                    PreMigrateCheck::CheckExisting => {
                        // Only skip if the existing v2 file on disk actually parses for `entry.key`;
                        // a corrupt v2 entry is recovered from the valid v1 copy.
                        let existing_valid = read_entry(&dest_path)
                            .is_some_and(|existing| existing.key == entry.key);
                        if existing_valid {
                            skipped_count += 1;
                            continue;
                        }
                        let recheck = self.with_inner(root_dir.to_path_buf(), |inner| {
                            if inner.write_generation != start_write_gen
                                || inner.category_generation(&entry.category) != expected_cat_gen
                            {
                                return Err(cache_error(
                                    "Cache was cleared while migration was in progress; legacy cache was kept intact.",
                                ));
                            }
                            if inner.read_only_fallback {
                                return Err(cache_error(
                                    inner
                                        .write_error
                                        .clone()
                                        .unwrap_or_else(|| "cache folder is unwritable".to_string()),
                                ));
                            }
                            Ok(!inner.disabled_categories.contains(&entry.category))
                        })??;
                        if !recheck {
                            skipped_count += 1;
                            continue;
                        }
                        self.write_and_commit_entry_under_stripe(
                            root_dir,
                            &entries_dir,
                            stripe_guard,
                            &entry,
                            (start_write_gen, expected_cat_gen),
                            now_ms,
                        )?
                    }
                    PreMigrateCheck::Proceed => self
                        .write_and_commit_entry_under_stripe(
                            root_dir,
                            &entries_dir,
                            stripe_guard,
                            &entry,
                            (start_write_gen, expected_cat_gen),
                            now_ms,
                        )?,
                }
            };

            match outcome {
                EntryCommitOutcome::Committed => {
                    imported_count += 1;
                    if imported_count.is_multiple_of(128) {
                        let over_budget = self.with_inner(root_dir.to_path_buf(), |inner| {
                            inner.max_bytes > 0 && inner.index.total_bytes() > inner.max_bytes
                        })?;
                        if over_budget {
                            let _ =
                                self.evict_to_budget_sync(root_dir, &entries_dir, None, now_ms)?;
                        }
                        let _ = self.flush_index_to_disk(root_dir);
                    }
                }
                EntryCommitOutcome::SkippedStaleOrDisabled => {
                    let cleared_concurrently = self.with_inner(root_dir.to_path_buf(), |inner| {
                        inner.write_generation != start_write_gen
                            || inner.category_generation(&entry.category) != expected_cat_gen
                    })?;
                    if cleared_concurrently {
                        return Err(cache_error(
                            "Cache was cleared while migration was in progress; legacy cache was kept intact.",
                        ));
                    }
                    skipped_count += 1;
                }
                EntryCommitOutcome::Unwritable(message) => {
                    return Err(cache_error(
                        message.unwrap_or_else(|| "cache folder is unwritable".to_string()),
                    ));
                }
            }
        }

        let cleared_during_run = self.with_inner(root_dir.to_path_buf(), |inner| {
            inner.write_generation != start_write_gen
                || start_cat_gens.iter().any(|(cat, gen)| {
                    !inner.disabled_categories.contains(cat) && inner.category_generation(cat) != *gen
                })
        })?;
        if cleared_during_run {
            return Err(cache_error(
                "Cache was cleared while migration was in progress; legacy cache was kept intact.",
            ));
        }

        if imported_count > 0 {
            let _ = self.evict_to_budget_sync(root_dir, &entries_dir, None, now_ms)?;
            let _ = self.flush_index_to_disk(root_dir);
        }

        Ok(LegacyCacheMigrateResult {
            imported_count,
            skipped_count,
        })
    }

    fn delete_legacy_sync(&self, legacy_root: &Path) -> Result<bool, CommandError> {
        let _legacy_guard = self
            .legacy_lock
            .lock()
            .map_err(|_| cache_error("legacy cache lock unavailable"))?;
        let meta = match fs::symlink_metadata(legacy_root) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                return Err(cache_error(format!(
                    "legacy cache inspection failed: {error}"
                )));
            }
        };
        if meta.file_type().is_symlink() {
            return Err(cache_error(
                "legacy cache directory is a symlink and cannot be removed safely",
            ));
        }
        if !meta.is_dir() {
            return Err(cache_error("legacy cache path is not a directory"));
        }
        fs::remove_dir_all(legacy_root)
            .map_err(|error| cache_error(format!("legacy cache delete failed: {error}")))?;
        Ok(true)
    }
}

/// Signals shutdown to any active cooperative migration, waits for legacy disk work to exit its
/// current atomic step, and flushes dirty cache index metadata synchronously on app exit.
pub fn trim_and_flush(app: &AppHandle) {
    let Ok(root_dir) = cache_root(app) else {
        return;
    };
    let state = Arc::clone(&*app.state::<Arc<CacheState>>());
    state.shutdown_requested.store(true, Ordering::Release);
    // Drain any in-flight migrate (which stops on the next item) or delete before flushing exit state.
    if let Ok(legacy_guard) = state.legacy_lock.lock() {
        drop(legacy_guard);
    }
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
        store.get_entry_meta_sync(&root_dir, &key, unix_millis(), false)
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
    allow_expired: Option<bool>,
) -> Result<Option<CacheEntryMeta>, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    let root_for_flush = root_dir.clone();
    let allow_expired = allow_expired.unwrap_or(false);
    let result = tauri::async_runtime::spawn_blocking(move || {
        store.get_entry_meta_sync(&root_dir, &key, unix_millis(), allow_expired)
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
pub async fn cache_set_disabled_categories(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
    categories: Vec<String>,
) -> Result<CacheStats, CommandError> {
    let root_dir = cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        store.set_disabled_categories_sync(&root_dir, categories)
    })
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

#[tauri::command]
pub async fn cache_legacy_status(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<LegacyCacheStatus, CommandError> {
    let legacy_root = legacy_cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.legacy_status_sync(&legacy_root))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_migrate_legacy(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<LegacyCacheMigrateResult, CommandError> {
    let root_dir = cache_root(&app)?;
    let legacy_root = legacy_cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        store.migrate_legacy_sync(&root_dir, &legacy_root, unix_millis())
    })
    .await
    .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[tauri::command]
pub async fn cache_delete_legacy(
    app: AppHandle,
    state: tauri::State<'_, Arc<CacheState>>,
) -> Result<bool, CommandError> {
    let legacy_root = legacy_cache_root(&app)?;
    let store = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || store.delete_legacy_sync(&legacy_root))
        .await
        .map_err(|error| cache_error(format!("cache task failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::entry::write_entry_atomic;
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
            .get_entry_meta_sync(&root, key, 2_000, false)
            .unwrap()
            .expect("hit");
        assert_eq!(meta.value, r#"{"id":"abc"}"#);
        assert_eq!(meta.updated_at_ms, 1_000);
        assert!(!meta.retention_expired);
        assert!(dirty);
        assert_eq!(
            fs::metadata(&path).unwrap().modified().unwrap(),
            mtime_before,
            "cache_get must not touch disk mtime"
        );

        // Corrupt the entry on disk -> read misses, deletes the corrupt file, and self-heals index count to 0.
        fs::write(&path, b"{corrupt").unwrap();
        assert!(store.get_entry_meta_sync(&root, key, 3_000, false).unwrap().is_none());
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
        let (meta, _) = store.get_entry_meta_sync(&root, key, 2_500, false).unwrap().unwrap();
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

    #[test]
    fn get_misses_and_removes_expired_entries_while_honoring_skip_write_refresh() {
        let root = temp_root("ttl-expiry-read");
        let store = CacheState::default();
        let key = "youtube-music:track:v1:ttl";
        let payload = r#"{"id":"ttl"}"#;

        store
            .set_entry_sync(&root, key.into(), payload.into(), None, Some(5_000), 1_000)
            .unwrap();
        let path = entry_path(&root.join("entries"), key);
        assert!(path.is_file());

        // Still valid right before TTL deadline.
        assert!(store.get_entry_meta_sync(&root, key, 5_999, false).unwrap().is_some());

        // Skip-write bumps updated_at_ms to 2_000 in RAM without rewriting disk `.json`.
        let skipped = store
            .set_entry_sync(&root, key.into(), payload.into(), None, Some(5_000), 2_000)
            .unwrap();
        assert!(!skipped.changed);

        // At 6_000 (disk timestamp 1_000 + 5_000 would be expired, RAM 2_000 + 5_000 is valid).
        assert!(store.get_entry_meta_sync(&root, key, 6_000, false).unwrap().is_some());

        // At 7_000 with allow_expired=true -> returns retained entry flagged `retention_expired: true` without deleting.
        let (retained, _) = store
            .get_entry_meta_sync(&root, key, 7_000, true)
            .unwrap()
            .expect("allow_expired must return retained payload");
        assert!(retained.retention_expired);
        assert!(path.is_file(), "non-destructive read must keep file for offline fallback");

        // At 7_000 with allow_expired=false -> must miss and remove both index record and file.
        assert!(store.get_entry_meta_sync(&root, key, 7_000, false).unwrap().is_none());
        assert!(!path.exists(), "expired entry file must be deleted on destructive read");
        assert_eq!(store.stats_sync(&root).unwrap().entry_count, 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn disabled_categories_block_new_and_mid_flight_writes_and_persist() {
        let root = temp_root("disabled-categories");
        let store = CacheState::default();
        let search_key = "acct:a:youtube-music:search:v1:lofi";
        let lib_key = "acct:a:youtube-music:library:v11";

        store
            .set_entry_sync(&root, search_key.into(), r#"["hit"]"#.into(), Some("search".into()), None, 100)
            .unwrap();
        store
            .set_entry_sync(&root, lib_key.into(), r#"{"ok":true}"#.into(), Some("library".into()), None, 100)
            .unwrap();
        assert_eq!(store.stats_sync(&root).unwrap().entry_count, 2);

        // Disable search & browse: clears existing search entry, keeps library entry.
        let stats = store
            .set_disabled_categories_sync(&root, vec!["search".into(), "browse".into()])
            .unwrap();
        assert_eq!(stats.entry_count, 1);
        assert!(!entry_path(&root.join("entries"), search_key).exists());

        // New write to disabled category is blocked at the gate.
        let blocked = store
            .set_entry_sync(&root, search_key.into(), r#"["blocked"]"#.into(), Some("search".into()), None, 200)
            .unwrap();
        assert!(!blocked.changed);
        assert!(!entry_path(&root.join("entries"), search_key).exists());

        // Simulate a mid-flight write whose disk write occurred before a clear/disable bumped category_gen.
        let path = entry_path(&root.join("entries"), lib_key);
        let stale_gen = store
            .with_inner(root.clone(), |inner| {
                let g = inner.category_generation("library");
                inner.bump_category_generation("library");
                g
            })
            .unwrap();
        let write_gen = store
            .with_inner(root.clone(), |inner| inner.write_generation)
            .unwrap();
        let entry = CacheEntry::new(lib_key.into(), r#"{"stale":true}"#.into(), Some("library".into()), 300, None);
        let size = write_entry_atomic(&path, &entry).unwrap();
        let committed = store
            .commit_written_entry(&root, &path, &entry, size, (write_gen, stale_gen), 300)
            .unwrap();
        assert!(!committed, "stale generation write must abort commit");
        assert!(!path.exists(), "aborted mid-flight write must delete staged file");

        // Fresh CacheState loads disabled_categories from settings.json automatically.
        let reopened = CacheState::default();
        let still_blocked = reopened
            .set_entry_sync(&root, "acct:a:youtube-music:browse:v1:home".into(), "{}".into(), Some("browse".into()), None, 400)
            .unwrap();
        assert!(!still_blocked.changed);

        // Concurrent max_bytes and disabled_categories updates must never drop either persisted setting.
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for i in 0..25u64 {
                    reopened
                        .set_max_bytes_sync(&root, (128 + i) * 1024 * 1024, 500 + i)
                        .unwrap();
                }
            });
            scope.spawn(|| {
                for i in 0..25 {
                    let cats = if i % 2 == 0 {
                        vec!["search".into(), "browse".into()]
                    } else {
                        vec!["search".into()]
                    };
                    reopened.set_disabled_categories_sync(&root, cats).unwrap();
                }
            });
        });

        let expected_disabled = reopened
            .with_inner(root.clone(), |inner| inner.disabled_categories.clone())
            .unwrap();
        let expected_max = reopened.stats_sync(&root).unwrap().max_bytes;
        let (disk_max, disk_disabled) = read_settings_from_disk(&root.join("settings.json"));
        assert_eq!(disk_max, expected_max);
        assert_eq!(disk_disabled, expected_disabled);

        // If persisting settings.json fails, runtime max_bytes and disabled_categories must stay unchanged.
        let settings_path = root.join("settings.json");
        fs::remove_file(&settings_path).unwrap();
        fs::create_dir_all(&settings_path).unwrap();
        assert!(reopened.set_max_bytes_sync(&root, 64 * 1024 * 1024, 900).is_err());
        assert_eq!(reopened.stats_sync(&root).unwrap().max_bytes, expected_max);
        assert!(reopened.set_disabled_categories_sync(&root, vec![]).is_err());
        let actual_disabled = reopened
            .with_inner(root.clone(), |inner| inner.disabled_categories.clone())
            .unwrap();
        assert_eq!(actual_disabled, expected_disabled);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn disabled_categories_succeeds_and_persists_when_cleanup_fails() {
        let root = temp_root("disable-cleanup-fail");
        let store = CacheState::default();
        let search_key = "acct:a:youtube-music:search:v1:stuck";

        store
            .set_entry_sync(
                &root,
                search_key.into(),
                r#"["hit"]"#.into(),
                Some("search".into()),
                None,
                100,
            )
            .unwrap();

        // Replace the entry file with a directory so `clear_category_sync` fails to unlink it.
        let search_path = entry_path(&root.join("entries"), search_key);
        fs::remove_file(&search_path).unwrap();
        fs::create_dir_all(&search_path).unwrap();

        // Persisting the privacy setting still succeeds so frontend and backend stay aligned.
        store
            .set_disabled_categories_sync(&root, vec!["search".into()])
            .unwrap();

        let (_, disk_disabled) = read_settings_from_disk(&root.join("settings.json"));
        assert!(disk_disabled.contains("search"));
        let mem_disabled = store
            .with_inner(root.clone(), |inner| inner.disabled_categories.clone())
            .unwrap();
        assert!(mem_disabled.contains("search"));
        assert!(store
            .get_entry_meta_sync(&root, search_key, 200, false)
            .unwrap()
            .is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn eviction_does_not_delete_concurrently_rewritten_entries() {
        let root = temp_root("concurrent-evict");
        let store = CacheState::default();
        let key = "youtube-music:playlist-tracks:v6:PLhot";
        let entries_dir = root.join("entries");

        store
            .set_entry_sync(&root, key.into(), r#"["old"]"#.into(), None, None, 1_000)
            .unwrap();
        let old_seq = store
            .with_inner(root.clone(), |inner| inner.index.get(key).unwrap().write_seq)
            .unwrap();

        // Simulate a concurrent cache_set advancing `write_seq` after planning eviction.
        store
            .set_entry_sync(&root, key.into(), r#"["new"]"#.into(), None, None, 2_000)
            .unwrap();

        let (removed, skipped) = store
            .remove_targets_sync(&root, &entries_dir, vec![(key.to_string(), old_seq)])
            .unwrap();
        assert_eq!(removed, 0);
        assert!(skipped);

        let path = entry_path(&entries_dir, key);
        assert!(path.is_file(), "rewritten entry file must not be deleted");
        let (meta, _) = store
            .get_entry_meta_sync(&root, key, 3_000, false)
            .unwrap()
            .expect("rewritten entry must remain readable");
        assert_eq!(meta.value, r#"["new"]"#);

        // Concurrent tight-budget writes vs rewrites must keep index and disk 100% consistent.
        store.set_max_bytes_sync(&root, 400, 3_500).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for i in 0..40 {
                    let payload = format!(r#"{{"rev":{i},"pad":"{}"}}"#, "a".repeat(80));
                    store
                        .set_entry_sync(&root, key.into(), payload, None, None, 4_000 + i)
                        .unwrap();
                }
            });
            scope.spawn(|| {
                for i in 0..40 {
                    let cold_key = format!("youtube-music:search:v3:{i}");
                    let payload = format!(r#"{{"idx":{i},"pad":"{}"}}"#, "b".repeat(80));
                    store
                        .set_entry_sync(&root, cold_key, payload, None, None, 4_000 + i)
                        .unwrap();
                }
            });
        });

        let keys_in_index: Vec<String> = store
            .with_inner(root.clone(), |inner| {
                inner.index.iter().map(|r| r.key.clone()).collect()
            })
            .unwrap();
        for indexed_key in keys_in_index {
            assert!(
                entry_path(&entries_dir, &indexed_key).is_file(),
                "every indexed key ({indexed_key}) must still exist on disk"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn permission_denied_write_does_not_evict_existing_entries() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_root("perm-denied-no-evict");
        let store = CacheState::default();
        let entries_dir = root.join("entries");
        store
            .set_entry_sync(&root, "youtube-music:track:v1:keep".into(), "{}".into(), None, None, 100)
            .unwrap();
        assert_eq!(store.stats_sync(&root).unwrap().entry_count, 1);

        // Make entries_dir read-only; if running as root in a container, skip assertion cleanly.
        fs::set_permissions(&entries_dir, fs::Permissions::from_mode(0o500)).unwrap();
        let probe_blocked = fs::write(entries_dir.join("probe.tmp"), b"x").is_err();
        if probe_blocked {
            let res = store
                .set_entry_sync(
                    &root,
                    "youtube-music:track:v1:fail".into(),
                    "{}".into(),
                    None,
                    None,
                    200,
                )
                .unwrap();
            assert!(!res.changed);
            assert!(!res.writable);
            let msg = res.write_error.expect("user-readable error message must be present");
            assert!(
                msg.contains(&root.display().to_string()),
                "error message must name the cache folder path: {msg}"
            );
            let stats = store.stats_sync(&root).unwrap();
            assert!(!stats.writable);
            assert!(stats.write_error.is_some());
            assert_eq!(
                stats.entry_count,
                1,
                "permission error must not trigger cache eviction"
            );
        }

        fs::set_permissions(&entries_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn failed_clear_preserves_unwritable_state_and_init_fails_closed_on_blocked_root() {
        use std::os::unix::fs::PermissionsExt;

        // 1. Failing clear_all_sync must NOT clear read_only_fallback / write_error.
        let root = temp_root("failed-clear-keeps-ro");
        let store = CacheState::default();
        let entries_dir = root.join("entries");
        store
            .set_entry_sync(&root, "youtube-music:track:v1:c1".into(), "{}".into(), None, None, 100)
            .unwrap();

        fs::set_permissions(&root, fs::Permissions::from_mode(0o500)).unwrap();
        let probe_blocked = fs::write(root.join("probe.tmp"), b"x").is_err();
        if probe_blocked {
            let _ = store.mark_unwritable(&root, std::io::ErrorKind::PermissionDenied);
            let clear_res = store.clear_all_sync(&root);
            assert!(clear_res.is_err(), "clear must fail when root_dir is unwritable");
            let stats = store.stats_sync(&root).unwrap();
            assert!(!stats.writable, "failed clear must keep writable=false");
            assert!(stats.write_error.is_some(), "failed clear must preserve write_error");
        }
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&root);

        // 2. Cold start inside an unwritable parent must fail closed rather than ignoring dir errors.
        let parent = temp_root("blocked-init");
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o500)).unwrap();
        let init_blocked = fs::write(parent.join("probe.tmp"), b"x").is_err();
        if init_blocked {
            let fresh_store = CacheState::default();
            let err = fresh_store.stats_sync(&parent.join("data-cache-v2"));
            assert!(err.is_err(), "init must fail closed when cache dir cannot be created");
        }
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&parent);
        let _ = entries_dir;
    }

    #[test]
    fn unwritable_root_and_blocked_path_preserve_existing_cache_and_fail_closed() {
        let root = temp_root("unwritable-cross-os");
        let store = CacheState::default();
        store
            .set_entry_sync(&root, "youtube-music:track:v1:keep".into(), "{}".into(), None, None, 100)
            .unwrap();

        let _ = store.mark_unwritable(&root, std::io::ErrorKind::PermissionDenied);
        let res = store
            .set_entry_sync(&root, "youtube-music:track:v1:skip".into(), "{}".into(), None, None, 200)
            .unwrap();
        assert!(!res.changed);
        assert!(!res.writable);
        let msg = res.write_error.expect("unwritable state surfaces OS-specific guidance");
        assert!(msg.contains(&root.display().to_string()));
        let stats = store.stats_sync(&root).unwrap();
        assert!(!stats.writable);
        assert_eq!(stats.entry_count, 1, "read-only fallback must preserve existing entries");
        let _ = fs::remove_dir_all(&root);

        // A regular file blocking the cache directory path must fail closed on every OS.
        let parent = temp_root("blocked-file-root");
        let blocked_root = parent.join("data-cache-v2");
        fs::write(&blocked_root, b"not-a-directory").unwrap();
        let fresh_store = CacheState::default();
        assert!(fresh_store.stats_sync(&blocked_root).is_err());
        assert!(fresh_store
            .set_entry_sync(&blocked_root, "youtube-music:track:v1:x".into(), "{}".into(), None, None, 100)
            .is_err());
        let _ = fs::remove_dir_all(&parent);
    }

    #[cfg(windows)]
    #[allow(clippy::permissions_set_readonly_false)]
    #[test]
    fn windows_readonly_entry_write_switches_to_ro_without_evicting_existing_entries() {
        let root = temp_root("win-ro-no-evict");
        let store = CacheState::default();
        let entries_dir = root.join("entries");

        store
            .set_entry_sync(&root, "youtube-music:track:v1:keep".into(), "{}".into(), None, None, 100)
            .unwrap();
        let ro_key = "youtube-music:track:v1:ro-target";
        store
            .set_entry_sync(&root, ro_key.into(), "{}".into(), None, None, 110)
            .unwrap();

        let ro_path = entry_path(&entries_dir, ro_key);
        let mut perms = fs::metadata(&ro_path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_path, perms).unwrap();

        let res = store
            .set_entry_sync(&root, ro_key.into(), r#"{"v":2}"#.into(), None, None, 200)
            .unwrap();
        assert!(!res.changed);
        assert!(!res.writable);
        let msg = res.write_error.expect("Windows write_error must be populated");
        assert!(msg.contains("Controlled Folder Access"), "unexpected message: {msg}");

        let stats = store.stats_sync(&root).unwrap();
        assert!(!stats.writable);
        assert_eq!(stats.entry_count, 2, "unwritable target must not evict cached entries");

        let mut reset_perms = fs::metadata(&ro_path).unwrap().permissions();
        reset_perms.set_readonly(false);
        let _ = fs::set_permissions(&ro_path, reset_perms);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_status_is_read_only_and_reports_entries() {
        let base = temp_root("legacy-status");
        let legacy_root = base.join("data-cache-v1");
        let store = CacheState::default();
        let missing = store.legacy_status_sync(&legacy_root).unwrap();
        assert_eq!(
            missing,
            LegacyCacheStatus {
                exists: false,
                used_bytes: 0,
                entry_count: 0,
            }
        );
        assert!(
            !legacy_root.exists(),
            "legacy_status_sync must not create data-cache-v1 when missing"
        );

        let legacy_entries = legacy_root.join("entries");
        fs::create_dir_all(&legacy_entries).unwrap();
        let entry_file = entry_path(&legacy_entries, "lyrics:synced:v3:abc");
        let entry_bytes = br#"{"key":"lyrics:synced:v3:abc","value":"{}"}"#;
        fs::write(&entry_file, entry_bytes).unwrap();
        fs::write(legacy_entries.join("ignore.tmp"), b"leftover").unwrap();

        let status = store.legacy_status_sync(&legacy_root).unwrap();
        assert_eq!(
            status,
            LegacyCacheStatus {
                exists: true,
                used_bytes: entry_bytes.len() as u64,
                entry_count: 1,
            }
        );
        assert!(
            legacy_entries.join("ignore.tmp").exists(),
            "legacy_status_sync must never delete or modify files in data-cache-v1"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_migrate_imports_only_public_entries_non_destructively_and_delete_is_isolated() {
        let base = temp_root("legacy-migrate");
        let v1_root = base.join("data-cache-v1");
        let v1_entries = v1_root.join("entries");
        let v2_root = base.join("data-cache-v2");
        fs::create_dir_all(&v1_entries).unwrap();

        let write_v1 = |key: &str, value: &str| {
            let path = entry_path(&v1_entries, key);
            let payload = serde_json::json!({ "key": key, "value": value }).to_string();
            fs::write(path, payload).unwrap();
        };

        // Reusable public entries
        write_v1("lyrics:synced:v3:song1", r#"{"lines":["hi"]}"#);
        write_v1("translate:en:song1", r#"{"lines":["hello"]}"#);
        write_v1("youtube-music:track:v1:song1", r#"{"id":"song1"}"#);
        write_v1("youtube-music:track:v1:existing", r#"{"id":"old"}"#);
        // Unscoped private/account entries that must be skipped
        write_v1("youtube-music:library:v11", r#"{"playlists":[]}"#);
        write_v1("youtube-music:playlist-tracks:v6:LM", r#"[]"#);
        write_v1("youtube-music:search:v1:secret", r#"[]"#);
        write_v1("youtube-music:browse:v1:home", r#"[]"#);
        // Corrupt JSON entry
        fs::write(v1_entries.join("corrupt.json"), b"{bad-json").unwrap();

        let store = CacheState::default();
        // Pre-populate v2 with a newer track entry and disable "translation" category.
        store
            .set_entry_sync(
                &v2_root,
                "youtube-music:track:v1:existing".into(),
                r#"{"id":"newer-v2"}"#.into(),
                None,
                None,
                5_000,
            )
            .unwrap();
        store
            .set_disabled_categories_sync(&v2_root, vec!["translation".into()])
            .unwrap();

        let result = store.migrate_legacy_sync(&v2_root, &v1_root, 10_000).unwrap();
        assert_eq!(result.imported_count, 2, "only lyrics and new track imported");
        assert_eq!(
            result.skipped_count, 7,
            "disabled translation + existing v2 + 4 unscoped + 1 corrupt skipped"
        );

        // Public entries present in v2, newer v2 entry preserved, unscoped entries absent.
        let (lyrics_meta, _) = store
            .get_entry_meta_sync(&v2_root, "lyrics:synced:v3:song1", 10_100, false)
            .unwrap()
            .expect("lyrics imported");
        assert_eq!(lyrics_meta.category, "lyrics");
        assert_eq!(lyrics_meta.value, r#"{"lines":["hi"]}"#);

        let (existing_meta, _) = store
            .get_entry_meta_sync(&v2_root, "youtube-music:track:v1:existing", 10_100, false)
            .unwrap()
            .expect("existing v2 preserved");
        assert_eq!(existing_meta.value, r#"{"id":"newer-v2"}"#);

        assert!(store
            .get_entry_meta_sync(&v2_root, "youtube-music:library:v11", 10_100, false)
            .unwrap()
            .is_none());
        assert!(store
            .get_entry_meta_sync(&v2_root, "translate:en:song1", 10_100, false)
            .unwrap()
            .is_none());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let imported_path = entry_path(&v2_root.join("entries"), "lyrics:synced:v3:song1");
            let mode = fs::metadata(&imported_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "migrated entry must enforce 0o600 on Unix");
        }

        // Migration is non-destructive and idempotent on repeat runs.
        assert_eq!(store.legacy_status_sync(&v1_root).unwrap().entry_count, 9);
        let repeat = store.migrate_legacy_sync(&v2_root, &v1_root, 10_200).unwrap();
        assert_eq!(repeat.imported_count, 0);
        assert_eq!(repeat.skipped_count, 9);

        // Independent delete removes data-cache-v1 while keeping data-cache-v2 intact.
        assert!(store.delete_legacy_sync(&v1_root).unwrap());
        assert!(!v1_root.exists());
        assert!(!store.delete_legacy_sync(&v1_root).unwrap());
        assert_eq!(store.stats_sync(&v2_root).unwrap().entry_count, 3);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_migrate_recovers_corrupt_v2_entry_when_v1_copy_is_valid() {
        let base = temp_root("legacy-recover-corrupt-v2");
        let v1_root = base.join("data-cache-v1");
        let v1_entries = v1_root.join("entries");
        let v2_root = base.join("data-cache-v2");
        fs::create_dir_all(&v1_entries).unwrap();

        let key = "youtube-music:track:v1:recover";
        let valid_payload = r#"{"id":"recover","title":"Recovered"}"#;
        fs::write(
            entry_path(&v1_entries, key),
            serde_json::json!({ "key": key, "value": valid_payload }).to_string(),
        )
        .unwrap();

        let store = CacheState::default();
        store
            .set_entry_sync(&v2_root, key.into(), r#"{"id":"old"}"#.into(), None, None, 1_000)
            .unwrap();
        // Corrupt the v2 entry file on disk while it remains indexed.
        fs::write(entry_path(&v2_root.join("entries"), key), b"{corrupt-v2").unwrap();

        let result = store.migrate_legacy_sync(&v2_root, &v1_root, 2_000).unwrap();
        assert_eq!(result.imported_count, 1, "corrupt v2 file must be recovered from v1");
        assert_eq!(result.skipped_count, 0);

        let (meta, _) = store
            .get_entry_meta_sync(&v2_root, key, 2_100, false)
            .unwrap()
            .expect("recovered v2 entry must be readable");
        assert_eq!(meta.value, valid_payload);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn legacy_migrate_skips_oversized_and_malformed_payloads_safely() {
        let base = temp_root("legacy-malformed-oversized");
        let v1_root = base.join("data-cache-v1");
        let v1_entries = v1_root.join("entries");
        let v2_root = base.join("data-cache-v2");
        fs::create_dir_all(&v1_entries).unwrap();

        // Malformed JSON payload inside valid envelope + spoofed category.
        fs::write(
            entry_path(&v1_entries, "lyrics:synced:v3:malformed"),
            serde_json::json!({
                "key": "lyrics:synced:v3:malformed",
                "value": "{not-valid-json",
                "category": "track"
            })
            .to_string(),
        )
        .unwrap();

        // Valid entry larger than `max_bytes` should be skipped without OOM/error.
        let store = CacheState::default();
        store.set_max_bytes_sync(&v2_root, 1024, 500).unwrap();
        let big_payload = format!(r#"{{"pad":"{}"}}"#, "x".repeat(2048));
        fs::write(
            entry_path(&v1_entries, "youtube-music:track:v1:oversized"),
            serde_json::json!({
                "key": "youtube-music:track:v1:oversized",
                "value": big_payload
            })
            .to_string(),
        )
        .unwrap();

        // Small valid entry with mismatched/spoofed category is canonicalized cleanly.
        fs::write(
            entry_path(&v1_entries, "translate:ja:small"),
            serde_json::json!({
                "key": "translate:ja:small",
                "value": r#"{"lines":["こんにちは"]}"#,
                "category": "wrong-category"
            })
            .to_string(),
        )
        .unwrap();

        let result = store.migrate_legacy_sync(&v2_root, &v1_root, 1_000).unwrap();
        assert_eq!(result.imported_count, 1);
        assert_eq!(result.skipped_count, 2);

        let (meta, _) = store
            .get_entry_meta_sync(&v2_root, "translate:ja:small", 1_100, false)
            .unwrap()
            .expect("small valid translation migrated");
        assert_eq!(meta.category, "translation");
        assert!(store
            .get_entry_meta_sync(&v2_root, "lyrics:synced:v3:malformed", 1_100, false)
            .unwrap()
            .is_none());
        assert!(store
            .get_entry_meta_sync(&v2_root, "youtube-music:track:v1:oversized", 1_100, false)
            .unwrap()
            .is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn concurrent_clear_generation_aborts_legacy_commit_cleanly() {
        let base = temp_root("legacy-concurrent-clear");
        let v1_root = base.join("data-cache-v1");
        let v1_entries = v1_root.join("entries");
        let v2_root = base.join("data-cache-v2");
        fs::create_dir_all(&v1_entries).unwrap();

        let store = CacheState::default();
        let (_, v2_entries) = store.ensure_initialized_for_root(v2_root.clone()).unwrap();
        let initial_gens = store
            .with_inner(v2_root.clone(), |inner| {
                (inner.write_generation, inner.category_generation("track"))
            })
            .unwrap();

        // Simulate `clear_all_sync` bumping write_generation after migration pinned generations.
        store.clear_all_sync(&v2_root).unwrap();

        let key = "youtube-music:track:v1:after-clear";
        let entry = CacheEntry::new(key.to_string(), r#"{"id":"after-clear"}"#.to_string(), None, 1_000, None);
        let outcome = {
            let stripe_guard = store.stripe_for(key).lock().unwrap();
            store
                .write_and_commit_entry_under_stripe(
                    &v2_root,
                    &v2_entries,
                    stripe_guard,
                    &entry,
                    initial_gens,
                    1_000,
                )
                .unwrap()
        };
        assert!(matches!(outcome, EntryCommitOutcome::SkippedStaleOrDisabled));
        assert_eq!(store.stats_sync(&v2_root).unwrap().entry_count, 0);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn shutdown_signal_stops_migration_cleanly_and_cleans_stale_tmp_files() {
        let base = temp_root("legacy-shutdown");
        let v1_root = base.join("data-cache-v1");
        let v1_entries = v1_root.join("entries");
        let v2_root = base.join("data-cache-v2");
        let v2_entries = v2_root.join("entries");
        fs::create_dir_all(&v1_entries).unwrap();
        fs::create_dir_all(&v2_entries).unwrap();

        fs::write(
            entry_path(&v1_entries, "lyrics:synced:v3:s1"),
            serde_json::json!({ "key": "lyrics:synced:v3:s1", "value": r#"{"lines":[]}"# }).to_string(),
        )
        .unwrap();
        fs::write(v2_root.join("index.bin.99.1.tmp"), b"orphan").unwrap();
        fs::write(v2_entries.join("entry.99.2.tmp"), b"orphan").unwrap();

        let store = CacheState::default();
        store.shutdown_requested.store(true, Ordering::Release);
        let result = store.migrate_legacy_sync(&v2_root, &v1_root, 1_000).unwrap();
        assert_eq!(result.imported_count, 0, "shutdown signal halts migration cleanly");
        assert!(v1_root.exists(), "v1 remains untouched on shutdown stop");
        assert!(!v2_root.join("index.bin.99.1.tmp").exists(), "cold init cleans stale root .tmp files");
        assert!(!v2_entries.join("entry.99.2.tmp").exists(), "cold init cleans stale entry .tmp files");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn pending_retry_token_aborts_stale_retry_after_concurrent_key_mutation() {
        let root = temp_root("retry-fence");
        let store = CacheState::default();
        let key = "youtube-music:track:v1:race";

        // 1. Concurrent write for the same key invalidates the pending retry token.
        let retry_write = store
            .with_inner(root.clone(), |inner| inner.register_pending_retry(key))
            .unwrap();
        store
            .set_entry_sync(&root, key.into(), r#"{"v":2}"#.into(), None, None, 200)
            .unwrap();
        let still_valid_after_write = store
            .with_inner(root.clone(), |inner| inner.take_pending_retry(key, retry_write))
            .unwrap();
        assert!(
            !still_valid_after_write,
            "concurrent write to same key must fence disk-full retry"
        );

        // 2. Concurrent write + remove (None -> Some -> None) also invalidates the retry token.
        let retry_remove = store
            .with_inner(root.clone(), |inner| inner.register_pending_retry(key))
            .unwrap();
        assert!(store.remove_entry_sync(&root, key).unwrap());
        let still_valid_after_remove = store
            .with_inner(root.clone(), |inner| inner.take_pending_retry(key, retry_remove))
            .unwrap();
        assert!(
            !still_valid_after_remove,
            "concurrent delete of same key must fence disk-full retry"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn failed_delete_keeps_index_consistent_and_unindexed_files_are_not_readable() {
        use std::os::unix::fs::PermissionsExt;

        let root = temp_root("failed-delete");
        let store = CacheState::default();
        let entries_dir = root.join("entries");
        let k1 = "acct:a:youtube-music:search:v1:one";
        let k2 = "acct:a:youtube-music:search:v1:two";

        store
            .set_entry_sync(&root, k1.into(), r#"["one"]"#.into(), None, None, 100)
            .unwrap();
        store
            .set_entry_sync(&root, k2.into(), r#"["two"]"#.into(), None, None, 100)
            .unwrap();

        // An unindexed orphan file on disk must never be served by get_entry_meta_sync.
        let orphan_key = "youtube-music:track:v1:orphan";
        let orphan_entry = CacheEntry::new(orphan_key.into(), "{}".into(), None, 100, None);
        write_entry_atomic(&entry_path(&entries_dir, orphan_key), &orphan_entry).unwrap();
        assert!(
            store
                .get_entry_meta_sync(&root, orphan_key, 200, false)
                .unwrap()
                .is_none(),
            "unindexed entry files must not be served"
        );
        let _ = fs::remove_file(entry_path(&entries_dir, orphan_key));

        fs::set_permissions(&entries_dir, fs::Permissions::from_mode(0o500)).unwrap();
        let delete_blocked = fs::remove_file(entry_path(&entries_dir, k1)).is_err();
        if delete_blocked {
            assert!(store.remove_entry_sync(&root, k1).is_err());
            assert_eq!(
                store.stats_sync(&root).unwrap().entry_count,
                2,
                "failed remove_entry_sync must keep record in index"
            );
            assert!(store
                .invalidate_prefix_sync(&root, "acct:a:youtube-music:search:")
                .is_err());
            assert_eq!(
                store.stats_sync(&root).unwrap().entry_count,
                2,
                "failed invalidate_prefix_sync must keep undeleted records in index"
            );
            assert!(store.clear_category_sync(&root, "search").is_err());
            assert_eq!(
                store.stats_sync(&root).unwrap().entry_count,
                2,
                "failed clear_category_sync must keep undeleted records in index"
            );
        }

        fs::set_permissions(&entries_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&root);
    }
}
