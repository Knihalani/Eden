/** Re-inserts `key` at a Map's newest end, whether or not it was present (Map order stays oldest-first). */
export function reinsert<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

/** Drops oldest-first entries until `map` holds at most `max`. */
export function capOldest<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value as K);
}
