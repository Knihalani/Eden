//! WebAssembly exports beyond the C ABI: memory for the host to place model bytes and arrays in.

/// Allocates `size` bytes (8-byte aligned) in linear memory; 0 on failure.
#[no_mangle]
pub extern "C" fn edenrt_alloc(size: usize) -> *mut u8 {
    match std::alloc::Layout::from_size_align(size.max(1), 8) {
        Ok(l) => unsafe { std::alloc::alloc(l) },
        Err(_) => std::ptr::null_mut(),
    }
}

/// Frees memory from `edenrt_alloc` (same size).
///
/// # Safety
/// `p` came from `edenrt_alloc(size)`.
#[no_mangle]
pub unsafe extern "C" fn edenrt_dealloc(p: *mut u8, size: usize) {
    if !p.is_null() {
        std::alloc::dealloc(p, std::alloc::Layout::from_size_align_unchecked(size.max(1), 8));
    }
}
