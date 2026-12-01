use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::{replace_file, CommandError};

const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;
/// Hard bound shared with `CacheIndex` so no entry written to disk can ever fail index decode.
pub const MAX_CACHE_KEY_BYTES: usize = 8192;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Generates a unique sibling `.tmp` path (`<name>.<pid>.<counter>.tmp`) so concurrent atomic
/// writes never clobber each other's staging file.
pub fn unique_temp_path(target: &Path) -> PathBuf {
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let stem = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("cache");
    target.with_file_name(format!("{stem}.{pid}.{seq}.tmp"))
}

/// On-disk JSON envelope for a single cache entry.
///
/// New metadata fields carry `#[serde(default)]` so entries written by earlier
/// versions (`{ key, value }`) deserialize cleanly and get normalized on load.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<u64>,
}

impl CacheEntry {
    /// Builds a normalized envelope with computed `content_hash` and category fallback.
    pub fn new(
        key: String,
        value: String,
        category: Option<String>,
        updated_at_ms: u64,
        ttl_ms: Option<u64>,
    ) -> Self {
        let resolved_category = category
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| infer_category(&key).to_string());
        let content_hash = Some(hash_bytes(value.as_bytes()));
        Self {
            key,
            value,
            category: resolved_category,
            updated_at_ms,
            ttl_ms,
            content_hash,
        }
    }

    /// Fills any missing metadata on a legacy `{ key, value }` entry.
    pub fn normalized(mut self, fallback_updated_at_ms: u64) -> Self {
        if self.category.trim().is_empty() {
            self.category = infer_category(&self.key).to_string();
        }
        if self.updated_at_ms == 0 {
            self.updated_at_ms = fallback_updated_at_ms;
        }
        if self.content_hash.is_none() {
            self.content_hash = Some(hash_bytes(self.value.as_bytes()));
        }
        self
    }

    pub fn resolved_content_hash(&self) -> u64 {
        self.content_hash
            .unwrap_or_else(|| hash_bytes(self.value.as_bytes()))
    }
}

/// FNV-1a 64-bit hash. Kept identical to the legacy key hash so existing
/// `<16hex>.json` entry filenames resolve without migration.
pub fn hash_bytes(bytes: &[u8]) -> u64 {
    let mut hash = FNV_OFFSET_BASIS;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

pub fn hash_key(key: &str) -> u64 {
    hash_bytes(key.as_bytes())
}

pub fn hash_content(value: &str) -> u64 {
    hash_bytes(value.as_bytes())
}

pub fn entry_path(entries_dir: &Path, key: &str) -> PathBuf {
    entries_dir.join(format!("{:016x}.json", hash_key(key)))
}

/// Strips an optional `acct:<fingerprint>:` namespace prefix before category matching.
fn strip_account_prefix(key: &str) -> &str {
    let Some(rest) = key.strip_prefix("acct:") else {
        return key;
    };
    let Some((_, unnamespaced)) = rest.split_once(':') else {
        return key;
    };
    unnamespaced
}

/// Infers a logical cache category from Zuno's versioned key prefixes.
pub fn infer_category(key: &str) -> &'static str {
    let key = strip_account_prefix(key);
    if key.starts_with("youtube-music:library:") {
        return "library";
    }
    if key.starts_with("youtube-music:playlist-tracks:") {
        if key.ends_with(":LM") {
            return "liked-songs";
        }
        return "playlist";
    }
    if key.starts_with("youtube-music:album-tracks:") {
        return "album";
    }
    if key.starts_with("youtube-music:artist:") {
        return "artist";
    }
    if key.starts_with("youtube-music:track:") {
        return "track";
    }
    if key.starts_with("lyrics:") {
        return "lyrics";
    }
    if key.starts_with("youtube-music:mixed-search:")
        || key.starts_with("youtube-music:search:")
        || key.starts_with("youtube-music:search-suggestions:")
    {
        return "search";
    }
    if key.starts_with("youtube-music:browse:") {
        return "browse";
    }
    if key.starts_with("youtube-music:recommendations:") {
        return "recommendations";
    }
    "other"
}

pub fn system_time_to_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// Reads and normalizes a cache entry from disk. Returns `None` if missing, invalid, or corrupt.
pub fn read_entry(path: &Path) -> Option<CacheEntry> {
    let metadata = fs::metadata(path).ok()?;
    let bytes = fs::read(path).ok()?;
    let entry: CacheEntry = serde_json::from_slice(&bytes).ok()?;
    if entry.key.is_empty()
        || entry.key.len() > MAX_CACHE_KEY_BYTES
        || entry.category.len() > MAX_CACHE_KEY_BYTES
    {
        return None;
    }
    let fallback_ms = metadata.modified().map(system_time_to_ms).unwrap_or(0);
    Some(entry.normalized(fallback_ms))
}

/// Atomically writes `entry` to `path` via a unique `.tmp` + rename, cleaning up on failure.
/// Returns the exact byte size written on disk.
pub fn write_entry_atomic(path: &Path, entry: &CacheEntry) -> Result<u64, CommandError> {
    if entry.key.is_empty() || entry.key.len() > MAX_CACHE_KEY_BYTES {
        return Err(CommandError {
            message: format!("cache key length out of bounds ({} bytes)", entry.key.len()),
        });
    }
    if entry.category.len() > MAX_CACHE_KEY_BYTES {
        return Err(CommandError {
            message: format!(
                "cache category length out of bounds ({} bytes)",
                entry.category.len()
            ),
        });
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| CommandError {
            message: format!("cache directory creation failed: {error}"),
        })?;
    }
    let bytes = serde_json::to_vec(entry).map_err(|error| CommandError {
        message: format!("cache serialization failed: {error}"),
    })?;
    let size = bytes.len() as u64;
    let temp_path = unique_temp_path(path);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = File::create(&temp_path)?;
        file.write_all(&bytes)?;
        file.flush()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(CommandError {
            message: format!("cache write failed: {error}"),
        });
    }

    if let Err(error) = replace_file(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CommandError {
            message: format!("cache finalize failed: {error}"),
        });
    }

    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zuno-cache-entry-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn legacy_entry_deserializes_and_normalizes_defaults() {
        let dir = temp_dir("legacy");
        let path = entry_path(&dir, "youtube-music:playlist-tracks:v6:LM");
        fs::write(
            &path,
            r#"{"key":"youtube-music:playlist-tracks:v6:LM","value":"[1,2,3]"}"#,
        )
        .unwrap();

        let loaded = read_entry(&path).expect("legacy entry loads");
        assert_eq!(loaded.key, "youtube-music:playlist-tracks:v6:LM");
        assert_eq!(loaded.value, "[1,2,3]");
        assert_eq!(loaded.category, "liked-songs");
        assert_eq!(loaded.resolved_content_hash(), hash_content("[1,2,3]"));
        assert!(loaded.updated_at_ms > 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_entry_returns_none_without_panicking() {
        let dir = temp_dir("corrupt");
        let path = entry_path(&dir, "youtube-music:track:v1:abc");
        fs::write(&path, b"{not valid json").unwrap();
        assert!(read_entry(&path).is_none());

        fs::write(&path, r#"{"key":"","value":"x"}"#).unwrap();
        assert!(read_entry(&path).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_entry_atomic_round_trips_all_metadata_fields() {
        let dir = temp_dir("roundtrip");
        let key = "youtube-music:album-tracks:v5:MPREb_123";
        let path = entry_path(&dir, key);
        let entry = CacheEntry::new(
            key.to_string(),
            r#"[{"id":"t1"}]"#.to_string(),
            None,
            1_700_000_000_000,
            Some(900_000),
        );

        let bytes_written = write_entry_atomic(&path, &entry).expect("write succeeds");
        assert!(bytes_written > 0);
        assert!(!path.with_extension("tmp").exists());

        let read_back = read_entry(&path).expect("read back succeeds");
        assert_eq!(read_back, entry);
        assert_eq!(read_back.category, "album");
        assert_eq!(read_back.ttl_ms, Some(900_000));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn infer_category_handles_account_namespaced_keys() {
        assert_eq!(
            infer_category("acct:slot123:youtube-music:library:v11"),
            "library"
        );
        assert_eq!(
            infer_category("acct:slot123:youtube-music:playlist-tracks:v6:LM"),
            "liked-songs"
        );
        assert_eq!(
            infer_category("acct:slot123:youtube-music:playlist-tracks:v6:PLabc"),
            "playlist"
        );
        assert_eq!(
            infer_category("acct:slot123:youtube-music:recommendations:v1:vid1"),
            "recommendations"
        );
        assert_eq!(infer_category("acct:malformed-without-colon"), "other");
    }
}
