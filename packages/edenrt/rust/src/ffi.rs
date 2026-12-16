//! C ABI. Every function returns 0 on success or -1 on error (then `edenrt_last_error` holds the message on this
//! thread). Arrays are caller-owned; counts are explicit. `threads = 0` means one thread per core.

use crate::model::{self, Isa, Kind, Model, Store};
use std::cell::RefCell;
use std::ffi::{c_char, CStr, CString};
use std::slice;

thread_local! {
    static LAST: RefCell<CString> = RefCell::new(CString::new("").unwrap());
}

fn fail(e: String) -> i32 {
    LAST.with(|l| *l.borrow_mut() = CString::new(e.replace('\0', " ")).unwrap());
    -1
}

fn st(r: Result<(), String>) -> i32 {
    match r {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

unsafe fn sl<'a, T>(p: *const T, n: usize) -> &'a [T] {
    if n == 0 || p.is_null() {
        &[]
    } else {
        slice::from_raw_parts(p, n)
    }
}

unsafe fn sm<'a, T>(p: *mut T, n: usize) -> &'a mut [T] {
    if n == 0 || p.is_null() {
        &mut []
    } else {
        slice::from_raw_parts_mut(p, n)
    }
}

/// The message of the last failed call on this thread (valid until the next call on this thread).
#[no_mangle]
pub extern "C" fn edenrt_last_error() -> *const c_char {
    LAST.with(|l| l.borrow().as_ptr())
}

/// Loads a model file (memory-mapped where possible). Returns null on error.
///
/// # Safety
/// `path` is a NUL-terminated string.
#[no_mangle]
pub unsafe extern "C" fn edenrt_load(path: *const c_char) -> *mut Model {
    if path.is_null() {
        fail("null path".into());
        return std::ptr::null_mut();
    }
    let p = match CStr::from_ptr(path).to_str() {
        Ok(p) => p,
        Err(_) => {
            fail("path is not UTF-8".into());
            return std::ptr::null_mut();
        }
    };
    match Model::load(p) {
        Ok(m) => Box::into_raw(Box::new(m)),
        Err(e) => {
            fail(e);
            std::ptr::null_mut()
        }
    }
}

/// Loads a model from bytes in memory (copied). Returns null on error.
///
/// # Safety
/// `data` points to `len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn edenrt_load_bytes(data: *const u8, len: usize) -> *mut Model {
    match Model::from_bytes(crate::file::Bytes::copy(sl(data, len))) {
        Ok(m) => Box::into_raw(Box::new(m)),
        Err(e) => {
            fail(e);
            std::ptr::null_mut()
        }
    }
}

/// # Safety
/// `m` came from `edenrt_load*` and is not used afterwards.
#[no_mangle]
pub unsafe extern "C" fn edenrt_free(m: *mut Model) {
    if !m.is_null() {
        drop(Box::from_raw(m));
    }
}

/// Writes 9 u32: kind (1 linker, 2 recall), dim, layers, heads, ffn, maxlen, buckets, n_seg, n_types.
///
/// # Safety
/// `m` is a live model, `out` has room for 9 u32.
#[no_mangle]
pub unsafe extern "C" fn edenrt_info(m: *const Model, out: *mut u32) -> i32 {
    let m = &*m;
    let h = &m.h;
    let v = [
        if m.kind == Kind::Linker { 1 } else { 2 },
        h.dim as u32,
        h.layers as u32,
        h.heads as u32,
        h.ffn as u32,
        h.maxlen as u32,
        h.buckets as u32,
        h.n_seg as u32,
        h.n_types as u32,
    ];
    sm(out, 9).copy_from_slice(&v);
    0
}

/// The kernel family in use ("avx512-vnni", "avx-vnni", "avx2", "sse4.1", "neon-dotprod", "neon", "wasm-simd128", "scalar").
///
/// # Safety
/// `m` is a live model.
#[no_mangle]
pub unsafe extern "C" fn edenrt_isa(m: *const Model) -> *const c_char {
    match (*m).isa {
        Isa::Scalar => c"scalar".as_ptr(),
        Isa::Sse41 => c"sse4.1".as_ptr(),
        Isa::Avx2 => c"avx2".as_ptr(),
        Isa::AvxVnni => c"avx-vnni".as_ptr(),
        Isa::Avx512Vnni => c"avx512-vnni".as_ptr(),
        Isa::Neon => c"neon".as_ptr(),
        Isa::NeonDot => c"neon-dotprod".as_ptr(),
        Isa::Wasm => c"wasm-simd128".as_ptr(),
    }
}

/// Forces a kernel family by name (fails if unsupported here).
///
/// # Safety
/// `m` is a live model not in use by another thread; `name` is NUL-terminated.
#[no_mangle]
pub unsafe extern "C" fn edenrt_set_isa(m: *mut Model, name: *const c_char) -> i32 {
    let name = CStr::from_ptr(name).to_str().unwrap_or("");
    match Isa::from_name(name) {
        Some(i) => st((*m).set_isa(i)),
        None => fail(format!("unknown ISA {name}")),
    }
}

/// Linker logits for `n_seq` sequences (see `Model::link_logits`). `bag_off` has (total tokens + 1) entries,
/// `seq_off` n_seq + 1 entries, `seg` one byte per token, `out` n_seq floats.
///
/// # Safety
/// Pointers are valid for the stated counts.
#[no_mangle]
pub unsafe extern "C" fn edenrt_link_score(
    m: *const Model,
    ids: *const u32,
    n_ids: usize,
    bag_off: *const u32,
    seq_off: *const u32,
    n_seq: usize,
    seg: *const u8,
    threads: u32,
    out: *mut f32,
) -> i32 {
    let so = sl(seq_off, n_seq + 1);
    let nt = so.last().copied().unwrap_or(0) as usize;
    st((*m).link_logits(
        sl(ids, n_ids),
        sl(bag_off, nt + 1),
        so,
        sl(seg, nt),
        threads as usize,
        sm(out, n_seq),
    ))
}

/// Linker logits for one request prefix against `n_items` items (see `Model::link_logits_request`).
///
/// # Safety
/// Pointers are valid for the stated counts.
#[no_mangle]
pub unsafe extern "C" fn edenrt_link_score_request(
    m: *const Model,
    pre_ids: *const u32,
    n_pre_ids: usize,
    pre_bag_off: *const u32,
    n_pre_tokens: usize,
    ids: *const u32,
    n_ids: usize,
    bag_off: *const u32,
    item_off: *const u32,
    n_items: usize,
    threads: u32,
    out: *mut f32,
) -> i32 {
    let io = sl(item_off, n_items + 1);
    let nt = io.last().copied().unwrap_or(0) as usize;
    st((*m).link_logits_request(
        sl(pre_ids, n_pre_ids),
        sl(pre_bag_off, n_pre_tokens + 1),
        sl(ids, n_ids),
        sl(bag_off, nt + 1),
        io,
        threads as usize,
        sm(out, n_items),
    ))
}

/// Recall: float unit vectors for `n_seq` sequences on `side` (0 request, 1 item); `out` has total tokens x dim.
/// `typ` one byte per token, `ident` one i64 per token (crc32 seed of the identity key, or -1).
///
/// # Safety
/// Pointers are valid for the stated counts.
#[no_mangle]
pub unsafe extern "C" fn edenrt_rec_encode(
    m: *const Model,
    ids: *const u32,
    n_ids: usize,
    bag_off: *const u32,
    seq_off: *const u32,
    n_seq: usize,
    typ: *const u8,
    ident: *const i64,
    side: u32,
    threads: u32,
    out: *mut f32,
) -> i32 {
    let so = sl(seq_off, n_seq + 1);
    let nt = so.last().copied().unwrap_or(0) as usize;
    let t0 = so.first().copied().unwrap_or(0) as usize;
    let d = (*m).h.dim;
    st((*m).rec_encode(
        sl(ids, n_ids),
        sl(bag_off, nt + 1),
        so,
        sl(typ, nt),
        sl(ident, nt),
        side as usize,
        threads as usize,
        sm(out, nt.saturating_sub(t0) * d),
    ))
}

/// Recall, for storage: s8 vectors (total tokens x dim) and one f32 scale per token, item side.
///
/// # Safety
/// Pointers are valid for the stated counts.
#[no_mangle]
pub unsafe extern "C" fn edenrt_rec_encode_items(
    m: *const Model,
    ids: *const u32,
    n_ids: usize,
    bag_off: *const u32,
    seq_off: *const u32,
    n_seq: usize,
    typ: *const u8,
    ident: *const i64,
    threads: u32,
    vecs: *mut i8,
    scales: *mut f32,
) -> i32 {
    let so = sl(seq_off, n_seq + 1);
    let nt = so.last().copied().unwrap_or(0) as usize;
    let t0 = so.first().copied().unwrap_or(0) as usize;
    let d = (*m).h.dim;
    let n = nt.saturating_sub(t0);
    st((*m).rec_encode_items(
        sl(ids, n_ids),
        sl(bag_off, nt + 1),
        so,
        sl(typ, nt),
        sl(ident, nt),
        threads as usize,
        sm(vecs, n * d),
        sm(scales, n),
    ))
}

/// MaxSim of one request (`tq` x dim floats, e.g. from `edenrt_rec_encode` with side 0) against `n_items` stored
/// items: `item_off` has n_items + 1 token offsets into `vecs` (s8, dim per token) and `scales`.
///
/// # Safety
/// Pointers are valid for the stated counts.
#[no_mangle]
pub unsafe extern "C" fn edenrt_maxsim_all(
    m: *const Model,
    req: *const f32,
    tq: usize,
    vecs: *const i8,
    scales: *const f32,
    item_off: *const u32,
    n_items: usize,
    threads: u32,
    out: *mut f32,
) -> i32 {
    let d = (*m).h.dim;
    let io = sl(item_off, n_items + 1);
    let nt = io.last().copied().unwrap_or(0) as usize;
    let store = Store {
        vecs: sl(vecs, nt * d),
        scales: sl(scales, nt),
        offs: io,
    };
    st(model::maxsim_all(
        (*m).isa,
        d,
        sl(req, tq * d),
        &store,
        threads as usize,
        sm(out, n_items),
    ))
}

/// Number of centroids in the model's codebook (0 when the file has none).
///
/// # Safety
/// `m` is a model from `edenrt_load`.
#[no_mangle]
pub unsafe extern "C" fn edenrt_codebook_size(m: *const Model) -> u32 {
    (*m).codebook.as_ref().map_or(0, |c| c.k as u32)
}

/// Compressed store, step 1: the nearest centroid of each of `n_tokens` stored token vectors (from
/// `edenrt_rec_encode_items`) into `codes`.
///
/// # Safety
/// Arrays hold the counts given: `vecs` n_tokens x dim, `scales` and `codes` n_tokens.
#[no_mangle]
pub unsafe extern "C" fn edenrt_assign_codes(
    m: *const Model,
    vecs: *const i8,
    scales: *const f32,
    n_tokens: usize,
    threads: u32,
    codes: *mut u16,
) -> i32 {
    let d = (*m).h.dim;
    let store = Store {
        vecs: sl(vecs, n_tokens * d),
        scales: sl(scales, n_tokens),
        offs: &[],
    };
    st((*m).assign_codes(&store, threads as usize, sm(codes, n_tokens)))
}

/// Compressed store, step 2: keeps each item's distinct codes, sorted, in place; rewrites `item_off`. Returns the
/// new number of codes.
///
/// # Safety
/// `item_off` has n_items + 1 entries and `codes` at least `item_off[n_items]`.
#[no_mangle]
pub unsafe extern "C" fn edenrt_compact_codes(codes: *mut u16, item_off: *mut u32, n_items: usize) -> usize {
    let offs = sm(item_off, n_items + 1);
    if offs.is_empty() {
        return 0;
    }
    let nt = offs[n_items] as usize;
    model::compact_codes(sm(codes, nt), offs)
}

/// MaxSim of one request (tq unit vectors from `edenrt_rec_encode`, side 0) against every item of a code store.
///
/// # Safety
/// `req` is tq x dim floats, `item_off` n_items + 1 entries, `codes` `item_off[n_items]` entries, `out` n_items.
#[no_mangle]
pub unsafe extern "C" fn edenrt_maxsim_codes(
    m: *const Model,
    req: *const f32,
    tq: usize,
    codes: *const u16,
    item_off: *const u32,
    n_items: usize,
    threads: u32,
    out: *mut f32,
) -> i32 {
    let d = (*m).h.dim;
    let io = sl(item_off, n_items + 1);
    let nt = io.last().copied().unwrap_or(0) as usize;
    st((*m).maxsim_codes(sl(req, tq * d), sl(codes, nt), io, threads as usize, sm(out, n_items)))
}
