/** Bounded response-body reads shared by the MCP transports and OAuth endpoints. */

export type BodyReader = { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };

/**
 * The body's bytes, or null once it passes `max` (the read is cancelled there). `target` is given the reader before
 * the first read so the caller can cancel it with its request. `reuseSingleChunk` returns a one-chunk body as it
 * arrived; otherwise the bytes are copied into one exact array.
 */
export async function readCappedBody(
  res: Response,
  max: number,
  target?: { reader?: BodyReader },
  reuseSingleChunk = false,
): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  if (target) target.reader = reader;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  if (reuseSingleChunk && chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
