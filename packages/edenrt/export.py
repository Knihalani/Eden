"""Export a linker (spec_link.Linker) or recall encoder (spec_recall.Enc) state_dict to an edenrt model file.

Usage: python export.py CHECKPOINT.pt OUT.edrt [--heads 4]

The kind is read from the keys (head.weight: linker; id_in: recall encoder). Shapes (dim, layers, ffn, maxlen,
buckets) come from the tensors; the head count is not stored in a state_dict, so it is an argument (both models use 4).

File format (version 1, little-endian; see README.md): a 64-byte header, a directory of 96-byte entries, then every
tensor at a 64-byte-aligned offset.
  - Linear weights: int8, symmetric per output row (scale = max|w| / 127, round half to even), packed in blocks of
    16 output rows x 4 input columns for the kernels: byte ((nb * K/4 + kk) * 16 + lane) * 4 + j = W[nb*16+lane][kk*4+j].
    With each: `.s` fp32 row scales, `.sum` int32 row sums of the int8 weights, `.b` fp32 bias.
  - The hash table: int8 per row with an fp32 scale per row.
  - LayerNorm, biases, position, segment / side and type tables, id_in / id_out: fp32.
"""

import argparse
import struct
import sys

import numpy as np

MAGIC = b"EDENRT\0\0"
VERSION = 1
F32, I8, I32 = 0, 1, 2


def quant_rows(w):
    """Symmetric int8 per row: q = round(w / s), s = max|w| / 127."""
    w = np.asarray(w, dtype=np.float32)
    amax = np.abs(w).max(axis=1)
    s = (amax / 127.0).astype(np.float32)
    inv = np.where(amax > 0, 127.0 / np.where(amax > 0, amax, 1), 0).astype(np.float32)
    q = np.clip(np.rint(w * inv[:, None]), -127, 127).astype(np.int8)
    return q, s


def pack(q):
    """[N, K] int8 -> [N/16, K/4, 16, 4]."""
    n, k = q.shape
    assert n % 16 == 0 and k % 4 == 0, (n, k)
    return np.ascontiguousarray(q.reshape(n // 16, 16, k // 4, 4).transpose(0, 2, 1, 3))


class Writer:
    def __init__(self):
        self.tensors = []  # (name, dtype, array)

    def add(self, name, arr, dtype):
        np_dt = {F32: np.float32, I8: np.int8, I32: np.int32}[dtype]
        a = np.ascontiguousarray(np.asarray(arr, dtype=np_dt))
        assert len(name.encode()) < 56 and a.ndim <= 4
        self.tensors.append((name, dtype, a))

    def linear(self, name, w, b):
        q, s = quant_rows(w)
        self.add(f"{name}.w", pack(q), I8)
        self.add(f"{name}.s", s, F32)
        self.add(f"{name}.sum", q.astype(np.int32).sum(axis=1), I32)
        self.add(f"{name}.b", b, F32)

    def write(self, path, kind, cfg):
        n = len(self.tensors)
        off = (64 + 96 * n + 63) // 64 * 64
        entries, blobs = [], []
        for name, dt, a in self.tensors:
            shape = list(a.shape) + [0] * (4 - a.ndim)
            entries.append(name.encode().ljust(56, b"\0") + struct.pack("<II4IQQ", dt, a.ndim, *shape, off, a.nbytes))
            blobs.append((off, a.tobytes()))
            off = (off + a.nbytes + 63) // 64 * 64
        hdr = MAGIC + struct.pack("<IIII", VERSION, kind, n, 64) + struct.pack(
            "<8I", cfg["dim"], cfg["layers"], cfg["heads"], cfg["ffn"], cfg["maxlen"], cfg["buckets"], cfg["n_seg"],
            cfg["n_types"]) + struct.pack("<II", 0, 0)
        assert len(hdr) == 64
        buf = bytearray(off)
        buf[:64] = hdr
        buf[64:64 + 96 * n] = b"".join(entries)
        for o, b in blobs:
            buf[o:o + len(b)] = b
        with open(path, "wb") as f:
            f.write(buf)
        return len(buf)


def layers(sd, w, prefix):
    i = 0
    while f"{prefix}.layers.{i}.norm1.weight" in sd:
        p = f"{prefix}.layers.{i}"
        w.add(f"l{i}.ln1.g", sd[f"{p}.norm1.weight"], F32)
        w.add(f"l{i}.ln1.b", sd[f"{p}.norm1.bias"], F32)
        w.linear(f"l{i}.qkv", sd[f"{p}.self_attn.in_proj_weight"], sd[f"{p}.self_attn.in_proj_bias"])
        w.linear(f"l{i}.out", sd[f"{p}.self_attn.out_proj.weight"], sd[f"{p}.self_attn.out_proj.bias"])
        w.add(f"l{i}.ln2.g", sd[f"{p}.norm2.weight"], F32)
        w.add(f"l{i}.ln2.b", sd[f"{p}.norm2.bias"], F32)
        w.linear(f"l{i}.ff1", sd[f"{p}.linear1.weight"], sd[f"{p}.linear1.bias"])
        w.linear(f"l{i}.ff2", sd[f"{p}.linear2.weight"], sd[f"{p}.linear2.bias"])
        i += 1
    return i


def export(sd, out, heads=4, codebook=None):
    sd = {k: np.asarray(v.detach().cpu().numpy() if hasattr(v, "detach") else v, dtype=np.float32) for k, v in sd.items()}
    w = Writer()
    emb = sd["emb.weight"]
    q, s = quant_rows(emb)
    w.add("emb.q", q, I8)
    w.add("emb.s", s, F32)
    w.add("pos", sd["pos.weight"], F32)
    buckets, dim = emb.shape
    if "head.weight" in sd:
        kind, n_seg, n_types = 1, sd["seg.weight"].shape[0], 0
        w.add("seg", sd["seg.weight"], F32)
        n_layers = layers(sd, w, "enc")
        w.add("norm.g", sd["norm.weight"], F32)
        w.add("norm.b", sd["norm.bias"], F32)
        w.add("head.w", sd["head.weight"].reshape(-1), F32)
        w.add("head.b", sd["head.bias"].reshape(1), F32)
    elif "id_in" in sd:
        kind, n_seg, n_types = 2, sd["side.weight"].shape[0], sd["typ.weight"].shape[0]
        w.add("typ", sd["typ.weight"], F32)
        w.add("side", sd["side.weight"], F32)
        w.add("id_in", sd["id_in"].reshape(1), F32)
        w.add("id_out", sd["id_out"].reshape(1), F32)
        n_layers = layers(sd, w, "enc")
        w.linear("out", sd["out.weight"], sd["out.bias"])
        if codebook is not None:  # centroids for the compressed store (tools/fit_codebook.py)
            if codebook.ndim != 2 or codebook.shape[1] != emb.shape[1] or not 0 < codebook.shape[0] <= 65536:
                raise SystemExit(f"codebook must be [k <= 65536, {emb.shape[1]}], got {codebook.shape}")
            w.add("codebook", np.asarray(codebook, dtype=np.float32), F32)
    else:
        raise SystemExit("unknown checkpoint: neither head.weight (linker) nor id_in (recall encoder)")
    cfg = dict(dim=dim, layers=n_layers, heads=heads, ffn=sd["enc.layers.0.linear1.weight"].shape[0],
               maxlen=sd["pos.weight"].shape[0], buckets=buckets, n_seg=n_seg, n_types=n_types)
    size = w.write(out, kind, cfg)
    return kind, cfg, size


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("checkpoint")
    ap.add_argument("out")
    ap.add_argument("--heads", type=int, default=4)
    ap.add_argument("--codebook", help="recall only: .npy of centroids [k, dim] from tools/fit_codebook.py")
    a = ap.parse_args()
    import torch
    sd = torch.load(a.checkpoint, map_location="cpu")
    cb = np.load(a.codebook) if a.codebook else None
    kind, cfg, size = export(sd, a.out, a.heads, cb)
    fp32 = sum(v.numel() * 4 for v in sd.values())
    print(f"{a.out}: {'linker' if kind == 1 else 'recall'} {cfg}, {size / 1e6:.2f} MB (fp32 state_dict "
          f"{fp32 / 1e6:.2f} MB)", file=sys.stderr)


if __name__ == "__main__":
    main()
