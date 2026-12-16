use std::collections::HashSet;
use std::fs;

use super::index::{CacheIndex, IndexRecord};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvictionTarget {
    pub key: String,
    pub write_seq: u64,
}

/// Plans TTL-expired and LRU eviction from the in-memory `CacheIndex` without scanning disk.
///
/// 1. Expired entries (`ttl_ms` elapsed) are selected first.
/// 2. If `total_bytes` still exceeds `max_bytes`, least-recently-accessed entries are selected
///    down to 90% of `max_bytes` so a full cache does not thrash on every subsequent write.
///
/// Callers must revalidate `write_seq` and remove entries under each key's stripe lock before
/// deleting files so a concurrent `cache_set` cannot lose its newly written entry file.
pub fn plan_eviction(index: &CacheIndex, max_bytes: u64, now_ms: u64) -> Vec<EvictionTarget> {
    let mut targets = Vec::new();
    let mut removed_keys = HashSet::new();
    let mut remaining_bytes = index.total_bytes();

    for record in index.iter() {
        if record.is_expired(now_ms) {
            removed_keys.insert(record.key.as_str());
            remaining_bytes = remaining_bytes.saturating_sub(record.size_bytes);
            targets.push(EvictionTarget {
                key: record.key.clone(),
                write_seq: record.write_seq,
            });
        }
    }

    if remaining_bytes <= max_bytes {
        return targets;
    }

    let target_bytes = (max_bytes / 10).saturating_mul(9);
    let mut candidates: Vec<&IndexRecord> = index
        .iter()
        .filter(|record| !removed_keys.contains(record.key.as_str()))
        .collect();

    // Coldest `last_accessed_ms` first, breaking ties deterministically.
    candidates.sort_unstable_by(|left, right| {
        left.last_accessed_ms
            .cmp(&right.last_accessed_ms)
            .then_with(|| left.updated_at_ms.cmp(&right.updated_at_ms))
            .then_with(|| left.write_seq.cmp(&right.write_seq))
            .then_with(|| left.key.cmp(&right.key))
    });

    for record in candidates {
        if remaining_bytes <= target_bytes {
            break;
        }
        remaining_bytes = remaining_bytes.saturating_sub(record.size_bytes);
        targets.push(EvictionTarget {
            key: record.key.clone(),
            write_seq: record.write_seq,
        });
    }

    targets
}

/// Removes a single entry file on disk, treating `NotFound` as already deleted.
/// Callers MUST hold the target key's stripe lock and only drop the `CacheIndex` record
/// after this succeeds so failed deletes never leave readable/re-indexable files behind.
pub fn try_delete_path_under_stripe(path: &std::path::Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use crate::cache::entry::{entry_path, write_entry_atomic, CacheEntry};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zuno-cache-evict-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn insert_entry(
        index: &mut CacheIndex,
        entries_dir: &Path,
        key: &str,
        payload_len: usize,
        updated_at_ms: u64,
        last_accessed_ms: u64,
        ttl_ms: Option<u64>,
    ) -> u64 {
        let entry = CacheEntry::new(
            key.to_string(),
            "x".repeat(payload_len),
            None,
            updated_at_ms,
            ttl_ms,
        );
        let size = write_entry_atomic(&entry_path(entries_dir, key), &entry).unwrap();
        index
            .upsert(IndexRecord::from_entry(&entry, size, last_accessed_ms))
            .unwrap();
        size
    }

    fn apply_for_test(index: &mut CacheIndex, entries_dir: &Path, targets: &[EvictionTarget]) {
        let mut paths = Vec::with_capacity(targets.len());
        for target in targets {
            if index
                .get(&target.key)
                .is_some_and(|record| record.write_seq == target.write_seq)
            {
                index.remove(&target.key);
                paths.push(entry_path(entries_dir, &target.key));
            }
        }
        for path in &paths {
            let _ = try_delete_path_under_stripe(path);
        }
    }

    #[test]
    fn eviction_drops_expired_entries_before_unexpired_lru_entries() {
        let dir = temp_dir("ttl-first");
        let entries = dir.join("entries");
        let mut index = CacheIndex::new();

        // Expired entry even though recently accessed.
        let s_expired = insert_entry(&mut index, &entries, "expired-recent", 40, 100, 9_900, Some(500));
        // Unexpired entry accessed earlier.
        let s_valid = insert_entry(&mut index, &entries, "valid-older", 40, 9_500, 5_000, Some(10_000));

        // Budget fits only one entry: expired entry must go, valid entry must stay.
        let targets = plan_eviction(&index, s_valid, 10_000);
        let keys: Vec<&str> = targets.iter().map(|t| t.key.as_str()).collect();
        assert_eq!(keys, vec!["expired-recent"]);

        apply_for_test(&mut index, &entries, &targets);

        assert!(index.get("expired-recent").is_none());
        assert!(index.get("valid-older").is_some());
        assert!(!entry_path(&entries, "expired-recent").exists());
        assert!(entry_path(&entries, "valid-older").exists());
        assert_eq!(index.total_bytes(), s_valid);
        assert!(s_expired > 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn eviction_drops_least_recently_accessed_down_to_ninety_percent_headroom() {
        let dir = temp_dir("lru-headroom");
        let entries = dir.join("entries");
        let mut index = CacheIndex::new();

        let s1 = insert_entry(&mut index, &entries, "k-oldest", 50, 1_000, 1_000, None);
        let s2 = insert_entry(&mut index, &entries, "k-mid", 50, 2_000, 2_000, None);
        let s3 = insert_entry(&mut index, &entries, "k-newest", 50, 3_000, 3_000, None);

        // Max bytes smaller than total (s1+s2+s3), target 90% fits 1–2 entries depending on budget.
        let max_bytes = s2 + s3 - 1;
        let targets = plan_eviction(&index, max_bytes, 4_000);
        apply_for_test(&mut index, &entries, &targets);

        assert!(index.get("k-oldest").is_none(), "coldest entry must be evicted");
        assert!(index.get("k-newest").is_some(), "warmest entry must survive");
        assert!(index.total_bytes() <= (max_bytes / 10) * 9);
        assert!(s1 > 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
