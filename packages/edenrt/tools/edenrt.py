"""ctypes binding to the edenrt C ABI, plus token packing for the spec_link / spec_recall tokenisers.

    rt = Runtime("rust/target/release/libedenrt.so", "link.edrt")
    logits = rt.link_logits([spec_link.encode(request, item, now_ms) for ...], threads=4)
"""

import ctypes as C
import os
import zlib

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LIB = os.path.join(HERE, "..", "rust", "target", "release", "libedenrt.so")
TYPES = {"word": 0, "name": 1, "org": 2, "day": 3, "amt": 4, "cls": 5}

u32p, i64p, f32p, u8p, i8p = (C.POINTER(t) for t in (C.c_uint32, C.c_int64, C.c_float, C.c_uint8, C.c_int8))


def ptr(a, t):
    return a.ctypes.data_as(t)


def pack_link(encoded):
    """[(bags, segs)] (spec_link.encode output) -> ids, bag_off, seq_off, seg arrays."""
    ids, bag_off, seq_off, seg = [], [0], [0], []
    for bags, segs in encoded:
        for b in bags:
            ids.extend(b)
            bag_off.append(len(ids))
        seg.extend(segs)
        seq_off.append(len(seg))
    return (np.array(ids, np.uint32), np.array(bag_off, np.uint32), np.array(seq_off, np.uint32),
            np.array(seg, np.uint8))


def pack_rec(seqs):
    """[[(ids, type, key or None)]] (spec_recall.tokenize output) -> ids, bag_off, seq_off, typ, ident arrays."""
    ids, bag_off, seq_off, typ, ident = [], [0], [0], [], []
    for s in seqs:
        for b, ty, key in s:
            ids.extend(b)
            bag_off.append(len(ids))
            typ.append(TYPES[ty])
            ident.append(zlib.crc32(key.encode()) if key else -1)
        seq_off.append(len(typ))
    return (np.array(ids, np.uint32), np.array(bag_off, np.uint32), np.array(seq_off, np.uint32),
            np.array(typ, np.uint8), np.array(ident, np.int64))


class Runtime:
    def __init__(self, lib, model, isa=None):
        L = self.L = C.CDLL(lib)
        L.edenrt_load.restype = C.c_void_p
        L.edenrt_load.argtypes = [C.c_char_p]
        L.edenrt_last_error.restype = C.c_char_p
        L.edenrt_isa.restype = C.c_char_p
        L.edenrt_isa.argtypes = [C.c_void_p]
        L.edenrt_set_isa.argtypes = [C.c_void_p, C.c_char_p]
        L.edenrt_info.argtypes = [C.c_void_p, u32p]
        L.edenrt_free.argtypes = [C.c_void_p]
        L.edenrt_link_score.argtypes = [C.c_void_p, u32p, C.c_size_t, u32p, u32p, C.c_size_t, u8p, C.c_uint32, f32p]
        L.edenrt_rec_encode.argtypes = [C.c_void_p, u32p, C.c_size_t, u32p, u32p, C.c_size_t, u8p, i64p, C.c_uint32,
                                        C.c_uint32, f32p]
        L.edenrt_rec_encode_items.argtypes = [C.c_void_p, u32p, C.c_size_t, u32p, u32p, C.c_size_t, u8p, i64p,
                                              C.c_uint32, i8p, f32p]
        L.edenrt_maxsim_all.argtypes = [C.c_void_p, f32p, C.c_size_t, i8p, f32p, u32p, C.c_size_t, C.c_uint32, f32p]
        u16p = C.POINTER(C.c_uint16)
        L.edenrt_codebook_size.restype = C.c_uint32
        L.edenrt_codebook_size.argtypes = [C.c_void_p]
        L.edenrt_assign_codes.argtypes = [C.c_void_p, i8p, f32p, C.c_size_t, C.c_uint32, u16p]
        L.edenrt_compact_codes.restype = C.c_size_t
        L.edenrt_compact_codes.argtypes = [u16p, u32p, C.c_size_t]
        L.edenrt_maxsim_codes.argtypes = [C.c_void_p, f32p, C.c_size_t, u16p, u32p, C.c_size_t, C.c_uint32, f32p]
        self.m = L.edenrt_load(model.encode())
        if not self.m:
            raise RuntimeError(L.edenrt_last_error().decode())
        if isa:
            self._ok(L.edenrt_set_isa(self.m, isa.encode()))
        info = (C.c_uint32 * 9)()
        L.edenrt_info(self.m, info)
        self.kind, self.dim = info[0], info[1]
        self.isa = L.edenrt_isa(self.m).decode()

    def _ok(self, rc):
        if rc != 0:
            raise RuntimeError(self.L.edenrt_last_error().decode())

    def link_logits(self, encoded, threads=1):
        ids, bo, so, seg = pack_link(encoded)
        out = np.zeros(len(so) - 1, np.float32)
        self._ok(self.L.edenrt_link_score(self.m, ptr(ids, u32p), len(ids), ptr(bo, u32p), ptr(so, u32p),
                                          len(so) - 1, ptr(seg, u8p), threads, ptr(out, f32p)))
        return out

    def rec_encode(self, seqs, side, threads=1):
        """Float unit vectors, one [n_tokens, dim] array per sequence."""
        ids, bo, so, typ, ident = pack_rec(seqs)
        out = np.zeros((int(so[-1]), self.dim), np.float32)
        self._ok(self.L.edenrt_rec_encode(self.m, ptr(ids, u32p), len(ids), ptr(bo, u32p), ptr(so, u32p),
                                          len(so) - 1, ptr(typ, u8p), ptr(ident, i64p), side, threads,
                                          ptr(out, f32p)))
        return [out[so[i]:so[i + 1]] for i in range(len(so) - 1)]

    def rec_encode_items(self, seqs, threads=1):
        """(s8 vectors [n_tokens, dim], scales [n_tokens], item offsets [n_items + 1]): a store."""
        ids, bo, so, typ, ident = pack_rec(seqs)
        vecs = np.zeros((int(so[-1]), self.dim), np.int8)
        sc = np.zeros(int(so[-1]), np.float32)
        self._ok(self.L.edenrt_rec_encode_items(self.m, ptr(ids, u32p), len(ids), ptr(bo, u32p), ptr(so, u32p),
                                                len(so) - 1, ptr(typ, u8p), ptr(ident, i64p), threads,
                                                ptr(vecs, i8p), ptr(sc, f32p)))
        return vecs, sc, so

    def maxsim_all(self, req, store, threads=1):
        vecs, sc, so = store
        req = np.ascontiguousarray(req, np.float32)
        out = np.zeros(len(so) - 1, np.float32)
        self._ok(self.L.edenrt_maxsim_all(self.m, ptr(req, f32p), req.shape[0], ptr(vecs, i8p), ptr(sc, f32p),
                                          ptr(so, u32p), len(so) - 1, threads, ptr(out, f32p)))
        return out

    def codebook_size(self):
        return self.L.edenrt_codebook_size(self.m)

    def compress(self, store, threads=1):
        """A store (from rec_encode_items) as (codes u16, item offsets): each item's distinct nearest centroids."""
        vecs, sc, so = store
        codes = np.zeros(len(sc), np.uint16)
        u16p = C.POINTER(C.c_uint16)
        self._ok(self.L.edenrt_assign_codes(self.m, ptr(vecs, i8p), ptr(sc, f32p), len(sc), threads,
                                            ptr(codes, u16p)))
        offs = np.array(so, np.uint32)
        n = self.L.edenrt_compact_codes(ptr(codes, u16p), ptr(offs, u32p), len(offs) - 1)
        return codes[:n].copy(), offs

    def maxsim_codes(self, req, cstore, threads=1):
        codes, offs = cstore
        req = np.ascontiguousarray(req, np.float32)
        out = np.zeros(len(offs) - 1, np.float32)
        self._ok(self.L.edenrt_maxsim_codes(self.m, ptr(req, f32p), req.shape[0], ptr(codes, C.POINTER(C.c_uint16)),
                                            ptr(offs, u32p), len(offs) - 1, threads, ptr(out, f32p)))
        return out

    def __del__(self):
        if getattr(self, "m", None):
            self.L.edenrt_free(self.m)
            self.m = None


def write_link_tokens(path, encoded):
    ids, bo, so, seg = pack_link(encoded)
    with open(path, "wb") as f:
        f.write(b"EDLP" + np.array([len(so) - 1, len(seg), len(ids)], np.uint32).tobytes())
        f.write(so.tobytes() + bo.tobytes() + ids.tobytes() + seg.tobytes())


def write_rec_tokens(path, seqs):
    ids, bo, so, typ, ident = pack_rec(seqs)
    with open(path, "wb") as f:
        head = b"EDRS" + np.array([len(so) - 1, len(typ), len(ids)], np.uint32).tobytes()
        body = so.tobytes() + bo.tobytes() + ids.tobytes() + typ.tobytes()
        n = len(head) + len(body)
        f.write(head + body + b"\0" * ((-n) % 8) + ident.tobytes())
