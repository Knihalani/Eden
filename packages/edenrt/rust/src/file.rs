//! The `.edrt` model file: a 64-byte header, a tensor directory, 64-byte-aligned little-endian tensors.
//!
//! ```text
//! header (64 bytes)
//!   0  magic      [u8; 8]  "EDENRT\0\0"
//!   8  version    u32      1
//!  12  kind       u32      1 = linker, 2 = recall encoder
//!  16  n_tensors  u32
//!  20  dir_offset u32      64
//!  24  dim, layers, heads, ffn, maxlen, buckets, n_seg, n_types   u32 each
//!  56  flags      u32      0
//!  60  reserved   u32      0
//! directory (n_tensors x 96 bytes)
//!   0  name   [u8; 56] UTF-8, NUL-padded
//!  56  dtype  u32      0 f32, 1 i8, 2 i32, 3 f16
//!  60  ndim   u32
//!  64  shape  [u32; 4]
//!  80  offset u64      absolute, a multiple of 64
//!  88  nbytes u64
//! ```

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;

pub const MAGIC: [u8; 8] = *b"EDENRT\0\0";
pub const VERSION: u32 = 1;
pub const KIND_LINKER: u32 = 1;
pub const KIND_RECALL: u32 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DType {
    F32,
    I8,
    I32,
    F16,
}

impl DType {
    fn from(v: u32) -> Option<DType> {
        Some(match v {
            0 => DType::F32,
            1 => DType::I8,
            2 => DType::I32,
            3 => DType::F16,
            _ => return None,
        })
    }
    pub fn size(self) -> usize {
        match self {
            DType::F32 | DType::I32 => 4,
            DType::I8 => 1,
            DType::F16 => 2,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Header {
    pub version: u32,
    pub kind: u32,
    pub dim: usize,
    pub layers: usize,
    pub heads: usize,
    pub ffn: usize,
    pub maxlen: usize,
    pub buckets: usize,
    pub n_seg: usize,
    pub n_types: usize,
}

#[derive(Clone, Debug)]
pub struct TensorInfo {
    pub dtype: DType,
    pub shape: Vec<usize>,
    pub offset: usize,
    pub nbytes: usize,
}

/// The file's bytes: a read-only private mapping where available, else one aligned heap buffer.
pub enum Bytes {
    #[cfg(all(unix, target_pointer_width = "64"))]
    Mapped {
        ptr: *mut u8,
        len: usize,
    },
    Owned {
        buf: Vec<u64>,
        len: usize,
    },
}

unsafe impl Send for Bytes {}
unsafe impl Sync for Bytes {}

#[cfg(all(unix, target_pointer_width = "64"))]
mod sys {
    use std::ffi::c_void;
    extern "C" {
        pub fn mmap(addr: *mut c_void, len: usize, prot: i32, flags: i32, fd: i32, off: i64) -> *mut c_void;
        pub fn munmap(addr: *mut c_void, len: usize) -> i32;
    }
    pub const PROT_READ: i32 = 1;
    pub const MAP_PRIVATE: i32 = 2;
}

impl Bytes {
    pub fn as_slice(&self) -> &[u8] {
        match self {
            #[cfg(all(unix, target_pointer_width = "64"))]
            Bytes::Mapped { ptr, len } => unsafe { std::slice::from_raw_parts(*ptr, *len) },
            Bytes::Owned { buf, len } => unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, *len) },
        }
    }

    /// Copies `data` into an 8-byte-aligned buffer (tensors are read through aligned f32/i32 slices).
    pub fn copy(data: &[u8]) -> Bytes {
        let mut buf = vec![0u64; data.len().div_ceil(8)];
        unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), buf.as_mut_ptr() as *mut u8, data.len()) };
        Bytes::Owned { buf, len: data.len() }
    }

    pub fn open(path: &str, use_mmap: bool) -> Result<Bytes, String> {
        let mut f = File::open(path).map_err(|e| format!("open {path}: {e}"))?;
        let len = f.metadata().map_err(|e| format!("stat {path}: {e}"))?.len() as usize;
        #[cfg(all(unix, target_pointer_width = "64"))]
        if use_mmap && len > 0 {
            use std::os::fd::AsRawFd;
            let p = unsafe {
                sys::mmap(
                    std::ptr::null_mut(),
                    len,
                    sys::PROT_READ,
                    sys::MAP_PRIVATE,
                    f.as_raw_fd(),
                    0,
                )
            };
            if p as isize != -1 && !p.is_null() {
                return Ok(Bytes::Mapped { ptr: p as *mut u8, len });
            }
        }
        let _ = use_mmap;
        let mut buf = vec![0u64; len.div_ceil(8)];
        let dst = unsafe { std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, len) };
        f.read_exact(dst).map_err(|e| format!("read {path}: {e}"))?;
        Ok(Bytes::Owned { buf, len })
    }
}

impl Drop for Bytes {
    fn drop(&mut self) {
        #[cfg(all(unix, target_pointer_width = "64"))]
        if let Bytes::Mapped { ptr, len } = self {
            unsafe { sys::munmap(*ptr as *mut std::ffi::c_void, *len) };
        }
    }
}

fn u32_at(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}

fn u64_at(b: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(b[o..o + 8].try_into().unwrap())
}

pub fn parse(b: &[u8]) -> Result<(Header, HashMap<String, TensorInfo>), String> {
    if cfg!(target_endian = "big") {
        return Err("big-endian hosts are not supported".into());
    }
    if b.len() < 64 || b[..8] != MAGIC {
        return Err("not an edenrt model file (bad magic)".into());
    }
    let version = u32_at(b, 8);
    if version != VERSION {
        return Err(format!(
            "unsupported file version {version} (this runtime reads {VERSION})"
        ));
    }
    let n = u32_at(b, 16) as usize;
    let dir = u32_at(b, 20) as usize;
    let g = |o| u32_at(b, o) as usize;
    let h = Header {
        version,
        kind: u32_at(b, 12),
        dim: g(24),
        layers: g(28),
        heads: g(32),
        ffn: g(36),
        maxlen: g(40),
        buckets: g(44),
        n_seg: g(48),
        n_types: g(52),
    };
    if n > 4096 || dir.checked_add(n * 96).is_none_or(|e| e > b.len()) {
        return Err("tensor directory out of bounds".into());
    }
    let mut t = HashMap::new();
    for i in 0..n {
        let e = dir + i * 96;
        let raw = &b[e..e + 56];
        let name = std::str::from_utf8(&raw[..raw.iter().position(|&c| c == 0).unwrap_or(56)])
            .map_err(|_| "tensor name is not UTF-8")?
            .to_string();
        let dtype = DType::from(u32_at(b, e + 56)).ok_or_else(|| format!("{name}: unknown dtype"))?;
        let ndim = u32_at(b, e + 60) as usize;
        if ndim > 4 {
            return Err(format!("{name}: ndim {ndim} > 4"));
        }
        let shape: Vec<usize> = (0..ndim).map(|d| u32_at(b, e + 64 + 4 * d) as usize).collect();
        let offset = u64_at(b, e + 80) as usize;
        let nbytes = u64_at(b, e + 88) as usize;
        let count: usize = shape.iter().product();
        if count * dtype.size() != nbytes || offset % 64 != 0 || offset.checked_add(nbytes).is_none_or(|e| e > b.len())
        {
            return Err(format!("{name}: bad size, alignment or bounds"));
        }
        t.insert(
            name,
            TensorInfo {
                dtype,
                shape,
                offset,
                nbytes,
            },
        );
    }
    Ok((h, t))
}
