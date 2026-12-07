/**
 * One string exactly encoding a tuple of strings: each field's length, a colon, then the field. Unlike joining with
 * a separator byte, embedded separators (including NUL) cannot move a boundary and alias two tuples. The encoding
 * need only be equality-injective; it is not parsed back.
 */
export function tupleKey(parts: readonly string[]): string {
  let out = "";
  for (const part of parts) out += `${part.length}:${part}`;
  return out;
}
