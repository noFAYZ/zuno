use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use super::entry::entry_path;
use super::index::{CacheIndex, IndexRecord};

#[derive(Debug, Default)]
pub struct EvictionPlan {
    pub keys_to_remove: Vec<String>,
    pub paths_to_delete: Vec<PathBuf>,
}

/// Plans TTL-expired and LRU eviction from the in-memory `CacheIndex` without scanning disk.
///
/// 1. Expired entries (`ttl_ms` elapsed) are removed first.
/// 2. If `total_bytes` still exceeds `max_bytes`, least-recently-accessed entries are evicted
///    down to 90% of `max_bytes` so a full cache does not thrash on every subsequent write.
pub fn plan_eviction(
    index: &CacheIndex,
    entries_dir: &Path,
    max_bytes: u64,
    now_ms: u64,
) -> EvictionPlan {
    let mut plan = EvictionPlan::default();
    let mut removed_keys = HashSet::new();
    let mut remaining_bytes = index.total_bytes();

    for record in index.iter() {
        if record.is_expired(now_ms) {
            removed_keys.insert(record.key.as_str());
            remaining_bytes = remaining_bytes.saturating_sub(record.size_bytes);
            plan.keys_to_remove.push(record.key.clone());
            plan.paths_to_delete.push(entry_path(entries_dir, &record.key));
        }
    }

    if remaining_bytes <= max_bytes {
        return plan;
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
            .then_with(|| left.key.cmp(&right.key))
    });

    for record in candidates {
        if remaining_bytes <= target_bytes {
            break;
        }
        remaining_bytes = remaining_bytes.saturating_sub(record.size_bytes);
        plan.keys_to_remove.push(record.key.clone());
        plan.paths_to_delete.push(entry_path(entries_dir, &record.key));
    }

    plan
}

/// Applies `plan` to the in-memory index (called briefly under the index lock).
pub fn apply_eviction_plan(index: &mut CacheIndex, plan: &EvictionPlan) {
    for key in &plan.keys_to_remove {
        index.remove(key);
    }
}

/// Removes evicted entry files on disk (called outside any index lock).
pub fn delete_paths(paths: &[PathBuf]) {
    for path in paths {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::entry::{write_entry_atomic, CacheEntry};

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
        let plan = plan_eviction(&index, &entries, s_valid, 10_000);
        assert_eq!(plan.keys_to_remove, vec!["expired-recent".to_string()]);

        apply_eviction_plan(&mut index, &plan);
        delete_paths(&plan.paths_to_delete);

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
        let plan = plan_eviction(&index, &entries, max_bytes, 4_000);
        apply_eviction_plan(&mut index, &plan);
        delete_paths(&plan.paths_to_delete);

        assert!(index.get("k-oldest").is_none(), "coldest entry must be evicted");
        assert!(index.get("k-newest").is_some(), "warmest entry must survive");
        assert!(index.total_bytes() <= (max_bytes / 10) * 9);
        assert!(s1 > 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
