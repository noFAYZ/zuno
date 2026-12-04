export {};

import { BoundedMemoryMap } from "./boundedMemoryMap";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  check(actual === expected, `${message}: expected ${String(expected)}, got ${String(actual)}`);
}

const map = new BoundedMemoryMap<string>({
  maxEntries: 3,
  maxWeight: 10,
  estimateWeight: (v) => v.length,
  lowMemoryMaxEntries: 1,
  lowMemoryMaxWeight: 4,
});

map.set("acct:a:1", "aaaa");
map.set("acct:a:2", "bbbb");
equal(map.size, 2, "size after two inserts");
equal(map.weight, 8, "weight after two inserts");

// Reading "acct:a:1" promotes it to MRU so "acct:a:2" is evicted when "acct:b:3" arrives.
equal(map.get("acct:a:1"), "aaaa", "get returns value and promotes MRU");
map.set("acct:b:3", "cccc");
equal(map.has("acct:a:2"), false, "coldest entry evicted");
equal(map.has("acct:a:1"), true, "promoted entry retained");
equal(map.has("acct:b:3"), true, "newest entry retained");
equal(map.weight, 8, "weight stays under bound");

// Low memory mode shrinks down to 1 entry / weight 4.
map.setLowMemoryMode(true);
equal(map.size, 1, "low memory cap size");
equal(map.has("acct:b:3"), true, "newest entry survives low memory cap");

// Prefix clear drops matching account entries without touching others.
map.setLowMemoryMode(false);
map.set("acct:a:x", "aa");
equal(map.deleteByPrefix("acct:a:"), 1, "prefix clear count");
equal(map.has("acct:b:3"), true, "unrelated account untouched");

map.trim(true);
equal(map.size, 0, "aggressive trim clears map");
equal(map.weight, 0, "aggressive trim zeroes weight");
