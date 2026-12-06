/** Re-inserts `key` at a Map's newest end, whether or not it was present (Map order stays oldest-first). */
export function reinsert<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
}
