use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::CommandError;

use super::entry::{
    hash_bytes, hash_key, read_entry, system_time_to_ms, write_bytes_atomic, CacheEntry,
    MAX_CACHE_KEY_BYTES,
};

const INDEX_FILE_NAME: &str = "index.bin";
const INDEX_MAGIC: &[u8; 4] = b"ZCI1";
const INDEX_VERSION: u32 = 1;
/// Hard bound on deserialized key/category lengths so a corrupt file can never trigger huge allocations.
const MAX_INDEX_KEY_BYTES: usize = MAX_CACHE_KEY_BYTES;
const MAX_INDEX_RECORD_COUNT: usize = 500_000;
/// Maximum size of `index.bin` read at startup. Larger files are rebuilt from cache entries.
/// If the rebuilt index is still larger than this limit, it may be saved above the limit and rebuilt again next startup.
/// The limit is set high enough, but shouldn't be exceeded unless by an unreasonable number of entries or very large keys/categories. The limit is enforced before reading the entire file into memory.
const MAX_INDEX_FILE_BYTES: u64 = 128 * 1024 * 1024;

/// In-memory metadata for a cached entry on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexRecord {
    pub key_hash: u64,
    pub key: String,
    pub category: String,
    pub size_bytes: u64,
    pub updated_at_ms: u64,
    pub last_accessed_ms: u64,
    pub ttl_ms: Option<u64>,
    pub content_hash: u64,
    /// In-memory monotonic write sequence used to detect concurrent rewrites during eviction.
    pub write_seq: u64,
}

impl IndexRecord {
    pub fn from_entry(entry: &CacheEntry, size_bytes: u64, last_accessed_ms: u64) -> Self {
        Self {
            key_hash: hash_key(&entry.key),
            key: entry.key.clone(),
            category: entry.category.clone(),
            size_bytes,
            updated_at_ms: entry.updated_at_ms,
            last_accessed_ms,
            ttl_ms: entry.ttl_ms,
            content_hash: entry.resolved_content_hash(),
            write_seq: 0,
        }
    }

    pub fn is_expired(&self, now_ms: u64) -> bool {
        self.ttl_ms
            .is_some_and(|ttl| ttl > 0 && now_ms.saturating_sub(self.updated_at_ms) >= ttl)
    }
}

/// Index of all cached entries on disk, persisted in `index.bin` to eliminate cold-start `read_dir` scans.
#[derive(Debug, Default)]
pub struct CacheIndex {
    records: HashMap<String, IndexRecord>,
    /// Maps each 64-bit disk filename hash to its owning key for O(1) collision eviction.
    hash_to_key: HashMap<u64, String>,
    total_bytes: u64,
    dirty: bool,
    generation: u64,
    next_write_seq: u64,
}

impl CacheIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            records: HashMap::with_capacity(capacity),
            hash_to_key: HashMap::with_capacity(capacity),
            ..Self::default()
        }
    }

    pub fn index_path(root_dir: &Path) -> PathBuf {
        root_dir.join(INDEX_FILE_NAME)
    }

    /// Loads `index.bin` directly if valid; otherwise scans `entries_dir`, drops corrupt files,
    /// and marks the rebuilt index dirty for persistence.
    pub fn load_or_rebuild(root_dir: &Path, entries_dir: &Path, now_ms: u64) -> Self {
        let index_path = Self::index_path(root_dir);
        let index_bytes = match fs::File::open(&index_path) {
            Ok(file) => match file.metadata() {
                Ok(metadata) if metadata.len() > MAX_INDEX_FILE_BYTES => {
                    eprintln!(
                        "[internal][tauri][error] cache index exceeds size limit bytes={} limit={MAX_INDEX_FILE_BYTES}",
                        metadata.len()
                    );
                    None
                }
                Ok(_) => {
                    let mut bytes = Vec::new();
                    match file.take(MAX_INDEX_FILE_BYTES + 1).read_to_end(&mut bytes) {
                        Ok(_) if bytes.len() as u64 <= MAX_INDEX_FILE_BYTES => Some(bytes),
                        Ok(_) => {
                            eprintln!(
                                "[internal][tauri][error] cache index grew beyond size limit. limit={MAX_INDEX_FILE_BYTES}"
                            );
                            None
                        }
                        Err(error) => {
                            eprintln!("[internal][tauri][error] cache index read failed: {error}");
                            None
                        }
                    }
                }
                Err(error) => {
                    eprintln!("[internal][tauri][error] cache index metadata failed: {error}");
                    None
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                eprintln!("[internal][tauri][error] cache index open failed: {error}");
                None
            }
        };

        if let Some(bytes) = index_bytes {
            match Self::decode(&bytes) {
                Ok(index) => return index,
                Err(error) => eprintln!(
                    "[internal][tauri][error] cache index decode failed: {}",
                    error.message
                ),
            }
        }

        let mut rebuilt = Self::rebuild_from_dir(entries_dir, now_ms);
        // Persist immediately if there are entries or if a corrupt index file existed.
        if !rebuilt.records.is_empty() || index_path.exists() {
            if let Err(error) = rebuilt.save_atomic(root_dir) {
                eprintln!(
                    "[internal][tauri][error] rebuilt cache index save failed: {}",
                    error.message
                );
            }
        }
        rebuilt
    }

    /// Reconstructs the index by walking `entries_dir`, deleting any corrupt `.json` or leftover `.tmp` files.
    pub fn rebuild_from_dir(entries_dir: &Path, now_ms: u64) -> Self {
        let mut index = Self::new();
        let entries = match fs::read_dir(entries_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return index,
            Err(error) => {
                eprintln!("[internal][tauri][error] cache entry directory scan failed: {error}");
                return index;
            }
        };

        for dir_entry in entries {
            let dir_entry = match dir_entry {
                Ok(entry) => entry,
                Err(error) => {
                    eprintln!(
                        "[internal][tauri][error] cache entry directory iteration failed: {error}"
                    );
                    continue;
                }
            };
            let path = dir_entry.path();
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            if ext == "tmp" {
                if let Err(error) = fs::remove_file(&path) {
                    eprintln!(
                        "[internal][tauri][warn] stale cache temp-file cleanup failed: {error}"
                    );
                }
                continue;
            }
            if ext != "json" {
                continue;
            }

            let metadata = match dir_entry.metadata() {
                Ok(metadata) => metadata,
                Err(error) => {
                    eprintln!("[internal][tauri][error] cache entry metadata failed: {error}");
                    if let Err(remove_error) = fs::remove_file(&path) {
                        eprintln!("[internal][tauri][error] unreadable cache entry cleanup failed: {remove_error}");
                    }
                    continue;
                }
            };
            let Some(entry) = read_entry(&path) else {
                eprintln!("[internal][tauri][error] corrupt cache entry discarded");
                if let Err(error) = fs::remove_file(&path) {
                    eprintln!(
                        "[internal][tauri][error] corrupt cache entry cleanup failed: {error}"
                    );
                }
                continue;
            };
            let accessed_ms = metadata
                .modified()
                .map(system_time_to_ms)
                .unwrap_or(now_ms);
            let record = IndexRecord::from_entry(&entry, metadata.len(), accessed_ms);
            if let Err(error) = index.upsert(record) {
                eprintln!(
                    "[internal][tauri][error] cache index rebuild record rejected: {}",
                    error.message
                );
            }
        }

        index.dirty = true;
        index
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn get(&self, key: &str) -> Option<&IndexRecord> {
        self.records.get(key)
    }

    fn alloc_write_seq(&mut self) -> u64 {
        self.next_write_seq = self.next_write_seq.wrapping_add(1);
        if self.next_write_seq == 0 {
            self.next_write_seq = 1;
        }
        self.next_write_seq
    }

    pub fn iter(&self) -> impl Iterator<Item = &IndexRecord> {
        self.records.values()
    }

    /// Updates `last_accessed_ms` in RAM only (zero disk writes on cache read).
    pub fn record_access(&mut self, key: &str, now_ms: u64) -> Option<&IndexRecord> {
        let record = self.records.get_mut(key)?;
        if record.last_accessed_ms != now_ms {
            record.last_accessed_ms = now_ms;
            self.dirty = true;
            self.generation = self.generation.wrapping_add(1);
        }
        self.records.get(key)
    }

    /// If `key` already exists with identical `content_hash` and `category`, bumps `updated_at_ms`,
    /// `last_accessed_ms`, and `ttl_ms` in the index without rewriting the entry file on disk.
    pub fn try_skip_write(
        &mut self,
        key: &str,
        category: &str,
        content_hash: u64,
        ttl_ms: Option<u64>,
        now_ms: u64,
    ) -> Option<IndexRecord> {
        let should_skip = self
            .records
            .get(key)
            .is_some_and(|r| r.content_hash == content_hash && r.category == category);
        if !should_skip {
            return None;
        }
        let write_seq = self.alloc_write_seq();
        let record = self.records.get_mut(key)?;
        record.updated_at_ms = now_ms;
        record.last_accessed_ms = now_ms;
        record.ttl_ms = ttl_ms;
        record.write_seq = write_seq;
        self.dirty = true;
        self.generation = self.generation.wrapping_add(1);
        Some(record.clone())
    }

    pub fn upsert(&mut self, mut record: IndexRecord) -> Result<(), CommandError> {
        if record.key.is_empty() || record.key.len() > MAX_INDEX_KEY_BYTES {
            return Err(CommandError {
                message: format!("cache key length out of bounds ({} bytes)", record.key.len()),
            });
        }
        if record.category.len() > MAX_INDEX_KEY_BYTES {
            return Err(CommandError {
                message: format!(
                    "cache category length out of bounds ({} bytes)",
                    record.category.len()
                ),
            });
        }
        record.write_seq = self.alloc_write_seq();
        // If another key collided on the same 64-bit disk filename hash, drop the displaced
        // record in O(1) so `total_bytes` matches the single `<hash>.json` file on disk.
        let colliding_key = self
            .hash_to_key
            .get(&record.key_hash)
            .filter(|existing_key| existing_key.as_str() != record.key)
            .cloned();
        if let Some(old_key) = colliding_key {
            if let Some(displaced) = self.records.remove(&old_key) {
                self.total_bytes = self.total_bytes.saturating_sub(displaced.size_bytes);
            }
        }
        self.hash_to_key
            .insert(record.key_hash, record.key.clone());
        if let Some(previous) = self.records.insert(record.key.clone(), record.clone()) {
            self.total_bytes = self.total_bytes.saturating_sub(previous.size_bytes);
        }
        self.total_bytes = self.total_bytes.saturating_add(record.size_bytes);
        self.dirty = true;
        self.generation = self.generation.wrapping_add(1);
        Ok(())
    }

    pub fn remove(&mut self, key: &str) -> Option<IndexRecord> {
        let removed = self.records.remove(key)?;
        if self
            .hash_to_key
            .get(&removed.key_hash)
            .is_some_and(|owner| owner == key)
        {
            self.hash_to_key.remove(&removed.key_hash);
        }
        self.total_bytes = self.total_bytes.saturating_sub(removed.size_bytes);
        self.dirty = true;
        self.generation = self.generation.wrapping_add(1);
        Some(removed)
    }

    pub fn targets_with_prefix(&self, prefix: &str) -> Vec<(String, u64)> {
        self.records
            .values()
            .filter(|record| record.key.starts_with(prefix))
            .map(|record| (record.key.clone(), record.write_seq))
            .collect()
    }

    pub fn targets_in_category(&self, category: &str) -> Vec<(String, u64)> {
        self.records
            .values()
            .filter(|record| record.category == category)
            .map(|record| (record.key.clone(), record.write_seq))
            .collect()
    }

    pub fn category_totals(&self) -> Vec<(String, u64, usize)> {
        let mut by_category: HashMap<String, (u64, usize)> = HashMap::new();
        for record in self.records.values() {
            let entry = by_category.entry(record.category.clone()).or_insert((0, 0));
            entry.0 = entry.0.saturating_add(record.size_bytes);
            entry.1 += 1;
        }
        let mut items: Vec<(String, u64, usize)> = by_category
            .into_iter()
            .map(|(category, (bytes, count))| (category, bytes, count))
            .collect();
        items.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
        items
    }

    pub fn shrink_to_fit(&mut self) {
        self.records.shrink_to_fit();
        self.hash_to_key.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        self.records.clear();
        self.records.shrink_to_fit();
        self.hash_to_key.clear();
        self.hash_to_key.shrink_to_fit();
        self.total_bytes = 0;
        self.dirty = true;
        self.generation = self.generation.wrapping_add(1);
    }

    /// Snapshots `(generation, encoded_bytes)` if dirty so callers can release locks before writing disk.
    pub fn snapshot_for_persist(&self) -> Option<(u64, Vec<u8>)> {
        if !self.dirty {
            return None;
        }
        Some((self.generation, self.encode()))
    }

    /// Marks the index clean only if no concurrent mutation advanced `generation` while flushing.
    pub fn mark_persisted(&mut self, generation: u64) {
        if self.generation == generation {
            self.dirty = false;
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let persistable: Vec<&IndexRecord> = self
            .records
            .values()
            .filter(|record| {
                !record.key.is_empty()
                    && record.key.len() <= MAX_INDEX_KEY_BYTES
                    && record.category.len() <= MAX_INDEX_KEY_BYTES
            })
            .collect();
        let mut buf = Vec::with_capacity(16 + persistable.len() * 96);
        buf.extend_from_slice(INDEX_MAGIC);
        buf.extend_from_slice(&INDEX_VERSION.to_le_bytes());
        buf.extend_from_slice(&(persistable.len() as u64).to_le_bytes());

        for record in persistable {
            buf.extend_from_slice(&record.key_hash.to_le_bytes());
            write_str(&mut buf, &record.key);
            write_str(&mut buf, &record.category);
            buf.extend_from_slice(&record.size_bytes.to_le_bytes());
            buf.extend_from_slice(&record.updated_at_ms.to_le_bytes());
            buf.extend_from_slice(&record.last_accessed_ms.to_le_bytes());
            match record.ttl_ms {
                Some(ttl) => {
                    buf.push(1);
                    buf.extend_from_slice(&ttl.to_le_bytes());
                }
                None => buf.push(0),
            }
            buf.extend_from_slice(&record.content_hash.to_le_bytes());
        }

        let checksum = hash_bytes(&buf);
        buf.extend_from_slice(&checksum.to_le_bytes());
        buf
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, CommandError> {
        if bytes.len() < 4 + 4 + 8 + 8 {
            return Err(CommandError {
                message: "cache index too short".to_string(),
            });
        }
        let payload_len = bytes.len() - 8;
        let expected_checksum = u64::from_le_bytes(
            bytes[payload_len..]
                .try_into()
                .map_err(|_| CommandError {
                    message: "cache index checksum missing".to_string(),
                })?,
        );
        if hash_bytes(&bytes[..payload_len]) != expected_checksum {
            return Err(CommandError {
                message: "cache index checksum mismatch".to_string(),
            });
        }

        let mut cursor = Cursor::new(&bytes[..payload_len]);
        let magic = cursor.read_exact(4)?;
        if magic != INDEX_MAGIC {
            return Err(CommandError {
                message: "cache index invalid magic".to_string(),
            });
        }
        let version = cursor.read_u32()?;
        if version != INDEX_VERSION {
            return Err(CommandError {
                message: format!("unsupported cache index version {version}"),
            });
        }
        let count_u64 = cursor.read_u64()?;
        if count_u64 > MAX_INDEX_RECORD_COUNT as u64 {
            return Err(CommandError {
                message: "cache index record count exceeds bound".to_string(),
            });
        }
        let count = usize::try_from(count_u64).map_err(|_| CommandError {
            message: "cache index record count exceeds bound".to_string(),
        })?;

        let mut index = Self::with_capacity(count);
        for _ in 0..count {
            let key_hash = cursor.read_u64()?;
            let key = cursor.read_str()?;
            let category = cursor.read_str()?;
            let size_bytes = cursor.read_u64()?;
            let updated_at_ms = cursor.read_u64()?;
            let last_accessed_ms = cursor.read_u64()?;
            let has_ttl = cursor.read_u8()?;
            let ttl_ms = match has_ttl {
                0 => None,
                1 => Some(cursor.read_u64()?),
                _ => {
                    return Err(CommandError {
                        message: "cache index invalid ttl tag".to_string(),
                    });
                }
            };
            let content_hash = cursor.read_u64()?;

            index.upsert(IndexRecord {
                key_hash,
                key,
                category,
                size_bytes,
                updated_at_ms,
                last_accessed_ms,
                ttl_ms,
                content_hash,
                write_seq: 0,
            })?;
        }

        if cursor.remaining() != 0 {
            return Err(CommandError {
                message: "cache index trailing bytes".to_string(),
            });
        }

        index.dirty = false;
        Ok(index)
    }

    /// Writes pre-encoded index bytes to `index.bin` using an owner-only temp file so callers can
    /// encode under a lock, release the lock, and perform disk I/O lock-free.
    pub fn write_encoded_atomic(root_dir: &Path, bytes: &[u8]) -> Result<(), CommandError> {
        let path = Self::index_path(root_dir);
        write_bytes_atomic(&path, bytes, "cache index")
    }

    pub fn save_atomic(&mut self, root_dir: &Path) -> Result<(), CommandError> {
        let bytes = self.encode();
        let generation = self.generation;
        Self::write_encoded_atomic(root_dir, &bytes)?;
        self.mark_persisted(generation);
        Ok(())
    }
}

fn write_str(buf: &mut Vec<u8>, value: &str) {
    let bytes = value.as_bytes();
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(bytes);
}

struct Cursor<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Cursor<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.offset)
    }

    fn read_exact(&mut self, len: usize) -> Result<&'a [u8], CommandError> {
        let end = self
            .offset
            .checked_add(len)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| CommandError {
                message: "unexpected EOF reading cache index".to_string(),
            })?;
        let slice = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(slice)
    }

    fn read_u8(&mut self) -> Result<u8, CommandError> {
        Ok(self.read_exact(1)?[0])
    }

    fn read_u32(&mut self) -> Result<u32, CommandError> {
        let slice: [u8; 4] = self.read_exact(4)?.try_into().map_err(|_| CommandError {
            message: "cache index u32 read failed".to_string(),
        })?;
        Ok(u32::from_le_bytes(slice))
    }

    fn read_u64(&mut self) -> Result<u64, CommandError> {
        let slice: [u8; 8] = self.read_exact(8)?.try_into().map_err(|_| CommandError {
            message: "cache index u64 read failed".to_string(),
        })?;
        Ok(u64::from_le_bytes(slice))
    }

    fn read_str(&mut self) -> Result<String, CommandError> {
        let len_u32 = self.read_u32()?;
        if len_u32 > MAX_INDEX_KEY_BYTES as u32 {
            return Err(CommandError {
                message: "cache index string exceeds bound".to_string(),
            });
        }
        let len = usize::try_from(len_u32).map_err(|_| CommandError {
            message: "cache index string exceeds bound".to_string(),
        })?;
        let raw = self.read_exact(len)?;
        std::str::from_utf8(raw)
            .map(|s| s.to_string())
            .map_err(|_| CommandError {
                message: "cache index contains invalid UTF-8".to_string(),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::entry::{entry_path, hash_content, write_entry_atomic};
    use std::time::{Duration, SystemTime};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zuno-cache-index-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn binary_index_round_trips_and_loads_without_directory_scan() {
        let root = temp_dir("roundtrip");
        let entries = root.join("entries");
        fs::create_dir_all(&entries).unwrap();

        let mut index = CacheIndex::new();
        let entry = CacheEntry::new(
            "youtube-music:library:v11".to_string(),
            r#"{"albums":[]}"#.to_string(),
            Some("library".to_string()),
            1_700_000_000_000,
            Some(300_000),
        );
        let size = write_entry_atomic(&entry_path(&entries, &entry.key), &entry).unwrap();
        index.upsert(IndexRecord::from_entry(&entry, size, 1_700_000_005_000)).unwrap();
        assert!(index.is_dirty());

        index.save_atomic(&root).unwrap();
        assert!(!index.is_dirty());

        // Delete the entry file on disk to prove `load_or_rebuild` trusts valid `index.bin`
        // rather than performing a cold-start `read_dir` scan.
        fs::remove_file(entry_path(&entries, &entry.key)).unwrap();

        let loaded = CacheIndex::load_or_rebuild(&root, &entries, 1_700_000_010_000);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded.total_bytes(), size);
        let record = loaded.get("youtube-music:library:v11").unwrap();
        assert_eq!(record.category, "library");
        assert_eq!(record.updated_at_ms, 1_700_000_000_000);
        assert_eq!(record.last_accessed_ms, 1_700_000_005_000);
        assert_eq!(record.ttl_ms, Some(300_000));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_index_falls_back_to_directory_rebuild_and_drops_corrupt_entries() {
        let root = temp_dir("corrupt-fallback");
        let entries = root.join("entries");
        fs::create_dir_all(&entries).unwrap();

        let good_key = "youtube-music:track:v1:good";
        let good = CacheEntry::new(
            good_key.to_string(),
            r#"{"id":"good"}"#.to_string(),
            None,
            1_700_000_000_000,
            None,
        );
        let good_size = write_entry_atomic(&entry_path(&entries, good_key), &good).unwrap();

        let corrupt_path = entry_path(&entries, "youtube-music:track:v1:bad");
        fs::write(&corrupt_path, b"corrupted json").unwrap();
        let leftover_tmp = entries.join("leftover.tmp");
        fs::write(&leftover_tmp, b"partial").unwrap();

        // Corrupt index.bin
        fs::write(CacheIndex::index_path(&root), b"ZCI1\x01\x00\x00\x00bad").unwrap();

        let rebuilt = CacheIndex::load_or_rebuild(&root, &entries, 1_700_000_050_000);
        assert_eq!(rebuilt.len(), 1);
        assert_eq!(rebuilt.total_bytes(), good_size);
        assert!(rebuilt.get(good_key).is_some());
        assert!(!corrupt_path.exists(), "corrupt json entry must be pruned");
        assert!(!leftover_tmp.exists(), "stale tmp file must be pruned");

        // The rebuilt index was persisted cleanly and reloads intact.
        let reloaded = CacheIndex::load_or_rebuild(&root, &entries, 1_700_000_060_000);
        assert_eq!(reloaded.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn oversized_index_is_rejected_before_full_read_and_rebuilt() {
        let root = temp_dir("oversized-index");
        let entries = root.join("entries");
        fs::create_dir_all(&entries).unwrap();

        let key = "youtube-music:track:v1:survives";
        let entry = CacheEntry::new(
            key.to_string(),
            r#"{"id":"survives"}"#.to_string(),
            None,
            1_700_000_000_000,
            None,
        );
        write_entry_atomic(&entry_path(&entries, key), &entry).unwrap();

        let index_path = CacheIndex::index_path(&root);
        let oversized = fs::File::create(&index_path).unwrap();
        oversized.set_len(MAX_INDEX_FILE_BYTES + 1).unwrap();
        drop(oversized);

        let rebuilt = CacheIndex::load_or_rebuild(&root, &entries, 1_700_000_050_000);
        assert_eq!(rebuilt.len(), 1);
        assert!(rebuilt.get(key).is_some());
        assert!(
            fs::metadata(&index_path).unwrap().len() <= MAX_INDEX_FILE_BYTES,
            "rebuilt index should replace oversized file"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn record_access_updates_memory_without_touching_file_mtime() {
        let root = temp_dir("no-touch");
        let entries = root.join("entries");
        fs::create_dir_all(&entries).unwrap();

        let key = "youtube-music:artist:v10:UC123";
        let path = entry_path(&entries, key);
        let entry = CacheEntry::new(
            key.to_string(),
            r#"{"name":"Artist"}"#.to_string(),
            None,
            1_700_000_000_000,
            Some(900_000),
        );
        let size = write_entry_atomic(&path, &entry).unwrap();
        let old_mtime = SystemTime::now() - Duration::from_secs(3600);
        fs::File::options().write(true).open(&path).unwrap().set_modified(old_mtime).unwrap();
        let expected_mtime = fs::metadata(&path).unwrap().modified().unwrap();

        let mut index = CacheIndex::new();
        index.upsert(IndexRecord::from_entry(&entry, size, 1_700_000_000_000)).unwrap();
        let updated = index.record_access(key, 1_700_000_999_000).unwrap();
        assert_eq!(updated.last_accessed_ms, 1_700_000_999_000);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), expected_mtime);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn content_hash_skip_write_bumps_updated_at_ms() {
        let mut index = CacheIndex::new();
        let key = "youtube-music:playlist-tracks:v6:PL1";
        let payload = r#"[{"id":"track1"}]"#;
        let hash = hash_content(payload);
        let entry = CacheEntry::new(
            key.to_string(),
            payload.to_string(),
            Some("playlist".to_string()),
            1_000,
            Some(5_000),
        );
        index.upsert(IndexRecord::from_entry(&entry, 128, 1_000)).unwrap();

        // Expired at t=6000
        assert!(index.get(key).unwrap().is_expired(6_000));

        // Same payload written again -> skips disk write, bumps updated_at_ms & ttl_ms.
        let skipped = index
            .try_skip_write(key, "playlist", hash, Some(5_000), 10_000)
            .expect("unchanged content skips disk write");
        assert_eq!(skipped.updated_at_ms, 10_000);
        assert_eq!(skipped.last_accessed_ms, 10_000);
        assert!(!index.get(key).unwrap().is_expired(12_000));

        // Different payload -> cannot skip write.
        assert!(index
            .try_skip_write(key, "playlist", hash_content(r#"[{"id":"track2"}]"#), Some(5_000), 15_000)
            .is_none());
    }

    #[test]
    fn oversized_keys_are_rejected_before_entering_index() {
        let mut index = CacheIndex::new();
        let huge_key = "k".repeat(MAX_INDEX_KEY_BYTES + 1);
        let err = index
            .upsert(IndexRecord {
                key_hash: hash_key(&huge_key),
                key: huge_key,
                category: "other".to_string(),
                size_bytes: 10,
                updated_at_ms: 1,
                last_accessed_ms: 1,
                ttl_ms: None,
                content_hash: 1,
                write_seq: 0,
            })
            .unwrap_err();
        assert!(err.message.contains("out of bounds"));
        assert_eq!(index.len(), 0);
    }

    #[test]
    fn snapshot_persist_keeps_dirty_if_mutated_while_flushing() {
        let root = temp_dir("snapshot-gen");
        let mut index = CacheIndex::new();
        let first = CacheEntry::new("k1".into(), "v1".into(), None, 100, None);
        index.upsert(IndexRecord::from_entry(&first, 10, 100)).unwrap();

        let (gen1, bytes) = index.snapshot_for_persist().expect("dirty snapshot");
        // Concurrent mutation happens after snapshot (while lock is released for disk I/O).
        let second = CacheEntry::new("k2".into(), "v2".into(), None, 200, None);
        index.upsert(IndexRecord::from_entry(&second, 12, 200)).unwrap();

        CacheIndex::write_encoded_atomic(&root, &bytes).unwrap();
        index.mark_persisted(gen1);
        assert!(
            index.is_dirty(),
            "dirty flag must stay set when a newer mutation occurred during flush"
        );

        let (gen2, bytes2) = index.snapshot_for_persist().expect("second snapshot");
        CacheIndex::write_encoded_atomic(&root, &bytes2).unwrap();
        index.mark_persisted(gen2);
        assert!(!index.is_dirty());

        let reloaded = CacheIndex::load_or_rebuild(&root, &root.join("entries"), 300);
        assert_eq!(reloaded.len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn upsert_displaces_hash_collision_in_o1_and_remove_clears_hash_map() {
        let mut index = CacheIndex::new();
        let shared_hash = 0x1234_5678_9abc_def0;

        index
            .upsert(IndexRecord {
                key_hash: shared_hash,
                key: "key-a".to_string(),
                category: "track".to_string(),
                size_bytes: 100,
                updated_at_ms: 1,
                last_accessed_ms: 1,
                ttl_ms: None,
                content_hash: 1,
                write_seq: 0,
            })
            .unwrap();
        assert_eq!(index.total_bytes(), 100);

        // Colliding hash replaces key-a cleanly and updates total_bytes.
        index
            .upsert(IndexRecord {
                key_hash: shared_hash,
                key: "key-b".to_string(),
                category: "track".to_string(),
                size_bytes: 40,
                updated_at_ms: 2,
                last_accessed_ms: 2,
                ttl_ms: None,
                content_hash: 2,
                write_seq: 0,
            })
            .unwrap();
        assert!(index.get("key-a").is_none());
        assert!(index.get("key-b").is_some());
        assert_eq!(index.len(), 1);
        assert_eq!(index.total_bytes(), 40);
        assert_eq!(
            index.hash_to_key.get(&shared_hash).map(String::as_str),
            Some("key-b")
        );

        assert!(index.remove("key-b").is_some());
        assert!(!index.hash_to_key.contains_key(&shared_hash));
        assert_eq!(index.total_bytes(), 0);
    }

    #[test]
    fn decode_rejects_record_counts_with_upper_32_bits_set() {
        let mut buf = Vec::new();
        buf.extend_from_slice(INDEX_MAGIC);
        buf.extend_from_slice(&INDEX_VERSION.to_le_bytes());
        // 0x0000_0001_0000_0000 would truncate to 0 on 32-bit targets if cast with `as usize` first.
        buf.extend_from_slice(&0x0000_0001_0000_0000u64.to_le_bytes());
        let checksum = hash_bytes(&buf);
        buf.extend_from_slice(&checksum.to_le_bytes());

        let err = CacheIndex::decode(&buf).unwrap_err();
        assert!(err.message.contains("exceeds bound"));
    }
}
