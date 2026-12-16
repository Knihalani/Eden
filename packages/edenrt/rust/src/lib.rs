//! edenrt: Eden's on-device inference runtime for its two from-scratch models, the linker (a cross-encoder that
//! scores a (request, item) pair) and the recall encoder (per-token vectors compared by MaxSim).
//!
//! No dependencies beyond std. Int8 weights with per-row scales, int8 activations with per-token scales, i32
//! accumulation; kernels for AVX-512 VNNI, AVX-VNNI, AVX2, NEON (dotprod and baseline), WebAssembly SIMD128 and
//! portable scalar code, chosen at load time from what the CPU reports. See README.md.

// Index loops are deliberate in the kernels (fixed trip counts LLVM unrolls and vectorises).
#![allow(clippy::needless_range_loop, clippy::too_many_arguments, clippy::excessive_precision)]
#![allow(clippy::manual_is_multiple_of, clippy::let_unit_value)]

pub mod file;
pub mod ident;
pub mod kern;
pub mod math;
pub mod model;

pub mod ffi;
#[cfg(target_arch = "wasm32")]
pub mod wasm_api;

pub use model::{maxsim_all, Isa, Kind, Model, Store};
