import { createHash } from "node:crypto";
import { tupleKey } from "@eden/protocol";

/**
 * A collision-resistant numeric fingerprint of a string tuple, 52 bits so JavaScript's number and Eden's JSON
 * persistence both keep it exactly. Length-prefixing makes the tuple injective before hashing: newline or NUL
 * bytes inside one field cannot move a boundary and alias two different tuples.
 */
const sha256Hex: (text: string) => string =
  typeof Bun !== "undefined"
    ? (text) => Bun.SHA256.hash(text, "hex")
    : (text) => createHash("sha256").update(text).digest("hex");

export function tupleFingerprint52(parts: readonly string[]): number {
  return Number.parseInt(sha256Hex(tupleKey(parts)).slice(0, 13), 16);
}
