use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::{replace_file, CommandError};

const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;
/// Hard bound shared with `CacheIndex` so no entry written to disk can ever fail index decode.
pub const MAX_CACHE_KEY_BYTES: usize = 8192;
/// Hard bound per cache entry file on disk so malformed/corrupt multi-GB files never OOM reads.
pub const MAX_CACHE_ENTRY_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[cfg(unix)]
const OWNER_ONLY_DIR_MODE: u32 = 0o700;
#[cfg(unix)]
const OWNER_ONLY_FILE_MODE: u32 = 0o600;

#[cfg(unix)]
fn verify_unix_private_mode(
    current_mode: u32,
    chmod_result: io::Result<()>,
    path: &Path,
    expected_label: &str,
) -> Result<(), CommandError> {
    match chmod_result {
        Ok(()) => {
            if (current_mode & 0o077) != 0 {
                return Err(CommandError {
                    message: format!(
                        "Cache path permissions could not be restricted ({expected_label}); refusing to read or write shared cache at \"{}\".",
                        path.display()
                    ),
                });
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::Unsupported => {
            // Non-POSIX mounts (exFAT, FAT32, CIFS, some FUSE mounts) do not support chmod.
            Ok(())
        }
        Err(error) => {
            if (current_mode & 0o077) != 0 || error.kind() == ErrorKind::PermissionDenied {
                return Err(CommandError {
                    message: format_unwritable_cache_message(path, error.kind()),
                });
            }
            Ok(())
        }
    }
}

/// Ensures an existing directory is owner-only (`0o700` on Unix), failing closed on POSIX
/// filesystems when group/other bits cannot be cleared (e.g., a root-owned cache directory).
pub fn ensure_private_dir(dir: &Path) -> Result<(), CommandError> {
    if !dir.is_dir() {
        fs::create_dir_all(dir).map_err(|error| CommandError {
            message: format!("cache directory creation failed: {error}"),
        })?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::symlink_metadata(dir).map_err(|error| CommandError {
            message: format!("cache directory metadata unavailable: {error}"),
        })?;
        if meta.file_type().is_symlink() {
            return Err(CommandError {
                message: format!(
                    "Cache directory \"{}\" is a symlink and cannot be verified as private.",
                    dir.display()
                ),
            });
        }
        let chmod_res = fs::set_permissions(dir, fs::Permissions::from_mode(OWNER_ONLY_DIR_MODE));
        let post_mode = fs::symlink_metadata(dir)
            .map(|m| m.permissions().mode())
            .unwrap_or_else(|_| meta.permissions().mode());
        verify_unix_private_mode(post_mode, chmod_res, dir, "0700")?;
    }
    Ok(())
}

/// Ensures an existing cache file is owner-only (`0o600` on Unix), failing closed if readable
/// by group/other users on a POSIX filesystem and `chmod` is denied.
pub fn ensure_private_file(path: &Path) -> Result<(), CommandError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !path.exists() {
            return Ok(());
        }
        let meta = fs::symlink_metadata(path).map_err(|error| CommandError {
            message: format!("cache file metadata unavailable: {error}"),
        })?;
        if meta.file_type().is_symlink() {
            return Err(CommandError {
                message: format!(
                    "Cache file \"{}\" is a symlink and cannot be verified as private.",
                    path.display()
                ),
            });
        }
        let chmod_res = fs::set_permissions(path, fs::Permissions::from_mode(OWNER_ONLY_FILE_MODE));
        let post_mode = fs::symlink_metadata(path)
            .map(|m| m.permissions().mode())
            .unwrap_or_else(|_| meta.permissions().mode());
        verify_unix_private_mode(post_mode, chmod_res, path, "0600")?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

pub(crate) struct AtomicWriteError {
    pub command: CommandError,
    pub may_be_disk_full: bool,
    pub is_unwritable: bool,
    pub kind: ErrorKind,
}

fn is_unwritable_io_error(kind: ErrorKind) -> bool {
    matches!(kind, ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem)
}

fn is_storage_exhaustion_io_error(error: &io::Error) -> bool {
    if matches!(
        error.kind(),
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded
    ) {
        return true;
    }
    #[cfg(target_os = "macos")]
    if matches!(error.raw_os_error(), Some(28 | 69)) {
        // ENOSPC = 28, EDQUOT = 69 on macOS.
        return true;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    if matches!(error.raw_os_error(), Some(28 | 122)) {
        // ENOSPC = 28, EDQUOT = 122 on Linux.
        return true;
    }
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(39 | 112)) {
        // ERROR_HANDLE_DISK_FULL = 39, ERROR_DISK_FULL = 112 on Windows.
        return true;
    }
    false
}

/// Builds a clear, OS-specific message so users can fix cache folder permissions themselves.
pub(crate) fn format_unwritable_cache_message(root_dir: &Path, kind: ErrorKind) -> String {
    let display_path = root_dir.display();
    if kind == ErrorKind::ReadOnlyFilesystem {
        return format!(
            "Cache folder \"{display_path}\" is on a read-only drive, so Zuno is keeping cache in memory for this session. Remount it writable or move your cache folder to save data between restarts."
        );
    }
    #[cfg(target_os = "windows")]
    {
        format!(
            "Zuno cannot write to cache folder \"{display_path}\". Check folder permissions or allow Zuno in Windows Security (Controlled Folder Access) so cache can be saved across restarts."
        )
    }
    #[cfg(target_os = "macos")]
    {
        format!(
            "Zuno cannot write to cache folder \"{display_path}\". Check Read & Write permissions in Finder (Get Info -> Sharing & Permissions) so cache can be saved across restarts."
        )
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        format!(
            "Zuno cannot write to cache folder \"{display_path}\" (this often happens if it was previously run as root or restricted by sandbox rules). Fix ownership or permissions on that folder (for example: chown -R $USER:$USER \"{display_path}\") to save cache across restarts."
        )
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        format!(
            "Zuno cannot write to cache folder \"{display_path}\". Check folder permissions so cache can be saved across restarts."
        )
    }
}

/// Writes `bytes` atomically to `path` via an owner-only staging `.tmp` file + `replace_file`.
pub(crate) fn write_bytes_atomic_checked(
    path: &Path,
    bytes: &[u8],
    context: &str,
) -> Result<(), AtomicWriteError> {
    if let Some(parent) = path.parent() {
        if !parent.is_dir() {
            if let Err(error) = fs::create_dir_all(parent) {
                let kind = error.kind();
                return Err(AtomicWriteError {
                    command: CommandError {
                        message: format!("cache directory creation failed: {error}"),
                    },
                    may_be_disk_full: is_storage_exhaustion_io_error(&error),
                    is_unwritable: is_unwritable_io_error(kind),
                    kind,
                });
            }
            if let Err(command) = ensure_private_dir(parent) {
                return Err(AtomicWriteError {
                    command,
                    may_be_disk_full: false,
                    is_unwritable: true,
                    kind: ErrorKind::PermissionDenied,
                });
            }
        }
    }
    let temp_path = unique_temp_path(path);

    let write_result = (|| -> io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(OWNER_ONLY_FILE_MODE);
        }
        let mut file = options.open(&temp_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(OWNER_ONLY_FILE_MODE));
        }
        file.write_all(bytes)?;
        file.flush()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let kind = error.kind();
        let may_be_disk_full = is_storage_exhaustion_io_error(&error);
        let _ = fs::remove_file(&temp_path);
        return Err(AtomicWriteError {
            command: CommandError {
                message: format!("{context} write failed: {error}"),
            },
            may_be_disk_full,
            is_unwritable: is_unwritable_io_error(kind),
            kind,
        });
    }

    if let Err(error) = replace_file(&temp_path, path) {
        let kind = error.kind();
        let may_be_disk_full = is_storage_exhaustion_io_error(&error);
        let _ = fs::remove_file(&temp_path);
        return Err(AtomicWriteError {
            command: CommandError {
                message: format!("{context} finalize failed: {error}"),
            },
            may_be_disk_full,
            is_unwritable: is_unwritable_io_error(kind),
            kind,
        });
    }

    Ok(())
}

pub fn write_bytes_atomic(path: &Path, bytes: &[u8], context: &str) -> Result<(), CommandError> {
    write_bytes_atomic_checked(path, bytes, context).map_err(|err| err.command)
}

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
    if key.starts_with("youtube-music:playlist-description:") {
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
    if key.starts_with("translate:") {
        return "translation";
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
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Reads and normalizes a cache entry from disk up to `max_file_bytes`, rejecting symlinks,
/// empty or oversized files, malformed JSON/metadata, or mismatched content hashes.
pub fn read_entry_with_limit(path: &Path, max_file_bytes: u64) -> Option<CacheEntry> {
    if max_file_bytes == 0 {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return None;
    }
    let disk_len = metadata.len();
    if disk_len == 0 || disk_len > max_file_bytes {
        return None;
    }

    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::with_capacity(disk_len.min(64 * 1024) as usize);
    file.take(max_file_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > max_file_bytes {
        return None;
    }

    let entry: CacheEntry = serde_json::from_slice(&bytes).ok()?;
    if entry.key.is_empty()
        || entry.key.len() > MAX_CACHE_KEY_BYTES
        || entry.key.chars().any(char::is_control)
        || entry.category.len() > MAX_CACHE_KEY_BYTES
        || entry.category.chars().any(char::is_control)
    {
        return None;
    }
    if let Some(expected_hash) = entry.content_hash {
        if hash_bytes(entry.value.as_bytes()) != expected_hash {
            return None;
        }
    }
    let fallback_ms = metadata.modified().map(system_time_to_ms).unwrap_or(0);
    Some(entry.normalized(fallback_ms))
}

/// Reads and normalizes a cache entry from disk. Returns `None` if missing, invalid, or corrupt.
pub fn read_entry(path: &Path) -> Option<CacheEntry> {
    read_entry_with_limit(path, MAX_CACHE_ENTRY_FILE_BYTES)
}

pub(crate) fn write_entry_atomic_checked(
    path: &Path,
    entry: &CacheEntry,
) -> Result<u64, AtomicWriteError> {
    if entry.key.is_empty() || entry.key.len() > MAX_CACHE_KEY_BYTES {
        return Err(AtomicWriteError {
            command: CommandError {
                message: format!("cache key length out of bounds ({} bytes)", entry.key.len()),
            },
            may_be_disk_full: false,
            is_unwritable: false,
            kind: ErrorKind::InvalidInput,
        });
    }
    if entry.category.len() > MAX_CACHE_KEY_BYTES {
        return Err(AtomicWriteError {
            command: CommandError {
                message: format!(
                    "cache category length out of bounds ({} bytes)",
                    entry.category.len()
                ),
            },
            may_be_disk_full: false,
            is_unwritable: false,
            kind: ErrorKind::InvalidInput,
        });
    }
    let bytes = serde_json::to_vec(entry).map_err(|error| AtomicWriteError {
        command: CommandError {
            message: format!("cache serialization failed: {error}"),
        },
        may_be_disk_full: false,
        is_unwritable: false,
        kind: ErrorKind::InvalidInput,
    })?;
    let size = bytes.len() as u64;
    write_bytes_atomic_checked(path, &bytes, "cache")?;
    Ok(size)
}

/// Atomically writes `entry` to `path` via a unique `.tmp` + rename, cleaning up on failure.
/// Returns the exact byte size written on disk.
#[cfg(test)]
pub fn write_entry_atomic(path: &Path, entry: &CacheEntry) -> Result<u64, CommandError> {
    write_entry_atomic_checked(path, entry).map_err(|err| err.command)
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

        fs::write(&path, r#"{"key":"bad\nkey","value":"{}"}"#).unwrap();
        assert!(read_entry(&path).is_none());

        fs::write(
            &path,
            r#"{"key":"youtube-music:track:v1:abc","value":"{}","contentHash":12345}"#,
        )
        .unwrap();
        assert!(read_entry(&path).is_none());

        fs::write(&path, b"").unwrap();
        assert!(read_entry(&path).is_none());

        fs::write(
            &path,
            r#"{"key":"youtube-music:track:v1:abc","value":"{}"}"#,
        )
        .unwrap();
        assert!(read_entry_with_limit(&path, 8).is_none());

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
        assert_eq!(
            infer_category("translate:es:hello"),
            "translation"
        );
        assert_eq!(
            infer_category("acct:slot123:youtube-music:playlist-description:v1:PLabc"),
            "playlist"
        );
        assert_eq!(infer_category("acct:malformed-without-colon"), "other");
    }

    #[cfg(unix)]
    #[test]
    fn unix_cache_dirs_and_files_use_owner_only_permissions_and_fail_closed() {
        use std::os::unix::fs::PermissionsExt;

        let parent = temp_dir("perms-existing");
        let dir = parent.join("nested");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        ensure_private_dir(&dir).expect("owned dir tightens to 0o700");

        let path = entry_path(&dir, "youtube-music:track:v1:perm");
        let entry = CacheEntry::new(
            "youtube-music:track:v1:perm".to_string(),
            "{}".to_string(),
            None,
            1_000,
            None,
        );

        write_entry_atomic(&path, &entry).expect("write succeeds");

        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "cache directory must be owner-only 0o700");
        assert_eq!(file_mode, 0o600, "cache file must be owner-only 0o600");

        // Fail-closed verification: shared mode + failed chmod (e.g. root-owned) must return Err.
        assert!(verify_unix_private_mode(
            0o755,
            Err(io::Error::from(ErrorKind::PermissionDenied)),
            &dir,
            "0700"
        )
        .is_err());
        assert!(verify_unix_private_mode(0o755, Ok(()), &dir, "0700").is_err());
        // Non-POSIX mount returning Unsupported is tolerated.
        assert!(verify_unix_private_mode(
            0o755,
            Err(io::Error::from(ErrorKind::Unsupported)),
            &dir,
            "0700"
        )
        .is_ok());
        // Owned 0o700 succeeds.
        assert!(verify_unix_private_mode(0o700, Ok(()), &dir, "0700").is_ok());

        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn unrelated_io_errors_do_not_trigger_storage_exhaustion_eviction() {
        for kind in [
            ErrorKind::AlreadyExists,
            ErrorKind::Interrupted,
            ErrorKind::Unsupported,
            ErrorKind::PermissionDenied,
        ] {
            let err = io::Error::from(kind);
            assert!(
                !is_storage_exhaustion_io_error(&err),
                "{kind:?} must not trigger eviction"
            );
        }
        assert!(is_storage_exhaustion_io_error(&io::Error::from(
            ErrorKind::StorageFull
        )));
    }

    #[test]
    fn os_storage_exhaustion_codes_are_recognized_without_false_positives() {
        #[cfg(target_os = "windows")]
        {
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(39)));
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(112)));
            assert!(!is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(5)));
        }
        #[cfg(target_os = "macos")]
        {
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(28)));
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(69)));
            assert!(!is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(13)));
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(28)));
            assert!(is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(122)));
            assert!(!is_storage_exhaustion_io_error(&io::Error::from_raw_os_error(13)));
        }
    }

    #[test]
    fn format_unwritable_cache_message_includes_os_guidance_and_path() {
        let dir = temp_dir("msg-format");
        let ro_msg = format_unwritable_cache_message(&dir, ErrorKind::ReadOnlyFilesystem);
        assert!(ro_msg.contains(&dir.display().to_string()));
        assert!(ro_msg.contains("read-only drive"));

        let perm_msg = format_unwritable_cache_message(&dir, ErrorKind::PermissionDenied);
        assert!(perm_msg.contains(&dir.display().to_string()));
        #[cfg(target_os = "windows")]
        assert!(perm_msg.contains("Controlled Folder Access"));
        #[cfg(target_os = "macos")]
        assert!(perm_msg.contains("Finder"));
        #[cfg(all(unix, not(target_os = "macos")))]
        assert!(perm_msg.contains("chown"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_entry_atomic_overwrites_existing_entry_and_ensures_private_paths() {
        let dir = temp_dir("overwrite-cross-os");
        let nested = dir.join("entries");
        ensure_private_dir(&nested).expect("ensure_private_dir succeeds");

        let key = "youtube-music:track:v1:overwrite";
        let path = entry_path(&nested, key);
        let entry_v1 = CacheEntry::new(key.to_string(), r#"{"v":1}"#.to_string(), None, 1_000, None);
        let entry_v2 = CacheEntry::new(key.to_string(), r#"{"v":2}"#.to_string(), None, 2_000, None);

        write_entry_atomic(&path, &entry_v1).expect("initial write succeeds");
        ensure_private_file(&path).expect("ensure_private_file succeeds on existing file");
        write_entry_atomic(&path, &entry_v2).expect("overwrite succeeds across OSes");

        let loaded = read_entry(&path).expect("overwritten entry reads back");
        assert_eq!(loaded, entry_v2);
        let leftovers = fs::read_dir(&nested)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().and_then(|ext| ext.to_str()) == Some("tmp"))
            .count();
        assert_eq!(leftovers, 0, "no temporary staging files remain after overwrite");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[allow(clippy::permissions_set_readonly_false)]
    #[test]
    fn windows_readonly_target_fails_unwritable_without_claiming_disk_full() {
        let dir = temp_dir("win-ro-target");
        let path = entry_path(&dir, "youtube-music:track:v1:win-ro");
        let initial = CacheEntry::new(
            "youtube-music:track:v1:win-ro".to_string(),
            "{}".to_string(),
            None,
            1_000,
            None,
        );
        write_entry_atomic(&path, &initial).expect("initial write succeeds");

        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&path, perms).unwrap();

        let replacement = CacheEntry::new(
            "youtube-music:track:v1:win-ro".to_string(),
            r#"{"updated":true}"#.to_string(),
            None,
            2_000,
            None,
        );
        let err = write_entry_atomic_checked(&path, &replacement)
            .expect_err("overwriting read-only target on Windows must fail");
        assert!(err.is_unwritable, "read-only target must report is_unwritable");
        assert!(!err.may_be_disk_full, "read-only error must not claim disk full");

        let mut reset_perms = fs::metadata(&path).unwrap().permissions();
        reset_perms.set_readonly(false);
        let _ = fs::set_permissions(&path, reset_perms);
        let _ = fs::remove_dir_all(&dir);
    }
}
