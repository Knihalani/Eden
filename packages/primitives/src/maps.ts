/** Re-inserts `key` at a Map's newest end, whether or not it was present (Map order stays oldest-first). */
export function reinsert<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}

/** Drops oldest-first entries until `map` holds at most `max`. */
export function capOldest<K, V>(map: Map<K, V> | Set<K>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value as K);
}

/** Decrements `key`'s positive count, removing the key when none is left. */
export function decrementCount<K>(map: Map<K, number>, key: K): void {
  const n = (map.get(key) ?? 1) - 1;
  if (n <= 0) map.delete(key);
  else map.set(key, n);
}
