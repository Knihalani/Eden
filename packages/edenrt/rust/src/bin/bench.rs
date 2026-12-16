//! Benchmarks on token files written by `tools/make_inputs.py`.
//!
//!   edenrt-bench link MODEL PAIRS.bin [--threads N] [--isa NAME] [--reps R] [--limit N] [--out LOGITS.f32]
//!   edenrt-bench rec MODEL ITEMS.bin REQS.bin [--threads N] [--isa NAME] [--reps R] [--synthetic N]
//!
//! Token files (little-endian):
//!   link: "EDLP" n_seq n_tok n_ids (u32), seq_off[n_seq+1], bag_off[n_tok+1], ids[n_ids] (u32), seg[n_tok] (u8)
//!   rec:  "EDRS" n_seq n_tok n_ids (u32), seq_off, bag_off, ids (u32), typ[n_tok] (u8), pad to 8, ident[n_tok] (i64)
//!
//! Prints one JSON object.

use edenrt::model::{Isa, Model, Store};
use std::time::Instant;

fn rd_u32(b: &[u8], o: &mut usize, n: usize) -> Vec<u32> {
    let v = (0..n)
        .map(|i| u32::from_le_bytes(b[*o + 4 * i..*o + 4 * i + 4].try_into().unwrap()))
        .collect();
    *o += 4 * n;
    v
}

struct Toks {
    seq_off: Vec<u32>,
    bag_off: Vec<u32>,
    ids: Vec<u32>,
    seg: Vec<u8>,
    ident: Vec<i64>,
}

fn read_toks(path: &str, magic: &[u8; 4]) -> Toks {
    let b = std::fs::read(path).unwrap_or_else(|e| panic!("read {path}: {e}"));
    assert_eq!(&b[..4], magic, "{path}: bad magic");
    let mut o = 4;
    let h = rd_u32(&b, &mut o, 3);
    let (ns, nt, ni) = (h[0] as usize, h[1] as usize, h[2] as usize);
    let seq_off = rd_u32(&b, &mut o, ns + 1);
    let bag_off = rd_u32(&b, &mut o, nt + 1);
    let ids = rd_u32(&b, &mut o, ni);
    let seg = b[o..o + nt].to_vec();
    o += nt;
    let mut ident = vec![];
    if magic == b"EDRS" {
        o = o.div_ceil(8) * 8;
        ident = (0..nt)
            .map(|i| i64::from_le_bytes(b[o + 8 * i..o + 8 * i + 8].try_into().unwrap()))
            .collect();
    }
    Toks {
        seq_off,
        bag_off,
        ids,
        seg,
        ident,
    }
}

fn peak_rss_mb() -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmHWM"))
                .map(|l| l.split_whitespace().nth(1).unwrap().parse::<f64>().unwrap())
        })
        .map(|kb| kb / 1024.0)
        .unwrap_or(f64::NAN)
}

fn arg(args: &[String], k: &str) -> Option<String> {
    args.iter().position(|a| a == k).map(|i| args[i + 1].clone())
}

fn load(path: &str, isa: Option<String>) -> (Model, f64) {
    let t = Instant::now();
    let mut m = Model::load(path).unwrap_or_else(|e| panic!("{e}"));
    let ms = t.elapsed().as_secs_f64() * 1e3;
    if let Some(i) = isa {
        m.set_isa(Isa::from_name(&i).expect("unknown isa")).unwrap();
    }
    (m, ms)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let threads: usize = arg(&args, "--threads").map(|s| s.parse().unwrap()).unwrap_or(1);
    let reps: usize = arg(&args, "--reps").map(|s| s.parse().unwrap()).unwrap_or(3);
    let isa = arg(&args, "--isa");
    match args.get(1).map(|s| s.as_str()) {
        Some("link") => {
            let (m, load_ms) = load(&args[2], isa);
            let mut t = read_toks(&args[3], b"EDLP");
            if let Some(lim) = arg(&args, "--limit").map(|s| s.parse::<usize>().unwrap()) {
                t.seq_off.truncate(lim.min(t.seq_off.len() - 1) + 1);
            }
            let n = t.seq_off.len() - 1;
            let mut out = vec![0f32; n];
            m.link_logits(&t.ids, &t.bag_off, &t.seq_off, &t.seg, threads, &mut out)
                .unwrap(); // warm-up
            let mut best = f64::MAX;
            for _ in 0..reps {
                let s = Instant::now();
                m.link_logits(&t.ids, &t.bag_off, &t.seq_off, &t.seg, threads, &mut out)
                    .unwrap();
                best = best.min(s.elapsed().as_secs_f64());
            }
            // The same pairs grouped by request: the prefix is each pair's leading segment-0 tokens.
            let mut groups: Vec<(usize, usize)> = vec![]; // (first pair, end pair)
            let prefix = |i: usize| {
                let (a, b) = (t.seq_off[i] as usize, t.seq_off[i + 1] as usize);
                let p = t.seg[a..b].iter().take_while(|&&s| s == 0).count();
                let ids = &t.ids[t.bag_off[a] as usize..t.bag_off[a + p] as usize];
                (
                    p,
                    ids.to_vec(),
                    t.bag_off[a..=a + p]
                        .iter()
                        .map(|&x| x - t.bag_off[a])
                        .collect::<Vec<_>>(),
                )
            };
            let mut i = 0;
            while i < n {
                let p0 = prefix(i);
                let mut j = i + 1;
                while j < n && prefix(j) == p0 {
                    j += 1;
                }
                groups.push((i, j));
                i = j;
            }
            let mut out2 = vec![0f32; n];
            let mut best_req = f64::MAX;
            for _ in 0..reps {
                let s = Instant::now();
                for &(g0, g1) in &groups {
                    let (p, pids, pbo) = prefix(g0);
                    // The group's items (each pair's tokens after its prefix), compacted into one token list.
                    let mut bo = vec![0u32];
                    let mut ids = vec![];
                    let mut io = vec![0u32];
                    for k in g0..g1 {
                        let (a, b) = (t.seq_off[k] as usize + p, t.seq_off[k + 1] as usize);
                        for tt in a..b {
                            ids.extend_from_slice(&t.ids[t.bag_off[tt] as usize..t.bag_off[tt + 1] as usize]);
                            bo.push(ids.len() as u32);
                        }
                        io.push((bo.len() - 1) as u32);
                    }
                    m.link_logits_request(&pids, &pbo, &ids, &bo, &io, threads, &mut out2[g0..g1])
                        .unwrap();
                }
                best_req = best_req.min(s.elapsed().as_secs_f64());
            }
            #[cfg(feature = "prof")]
            eprintln!(
                "phases (s, last thread): qkv {:.3} attn {:.3} out {:.3} ffn {:.3}",
                edenrt::model::prof::dump()[0],
                edenrt::model::prof::dump()[1],
                edenrt::model::prof::dump()[2],
                edenrt::model::prof::dump()[3]
            );
            let maxdiff = out.iter().zip(&out2).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            if let Some(p) = arg(&args, "--out") {
                let bytes: Vec<u8> = out.iter().flat_map(|v| v.to_le_bytes()).collect();
                std::fs::write(p, bytes).unwrap();
            }
            let ntok = *t.seq_off.last().unwrap() as f64;
            println!(
                "{{\"isa\":\"{}\",\"threads\":{},\"load_ms\":{:.2},\"pairs\":{},\"mean_tokens\":{:.1},\"ms_per_pair\":{:.4},\"pairs_per_s\":{:.1},\"request_groups\":{},\"ms_per_pair_request_api\":{:.4},\"request_api_max_abs_diff\":{:.2e},\"peak_rss_mb\":{:.1}}}",
                m.isa.name(), threads, load_ms, n, ntok / n as f64, best * 1e3 / n as f64, n as f64 / best,
                groups.len(), best_req * 1e3 / n as f64, maxdiff, peak_rss_mb()
            );
        }
        Some("rec") => {
            let (m, load_ms) = load(&args[2], isa);
            let d = m.h.dim;
            let it = read_toks(&args[3], b"EDRS");
            let rq = read_toks(&args[4], b"EDRS");
            let n = it.seq_off.len() - 1;
            let nt = *it.seq_off.last().unwrap() as usize;
            let mut vecs = vec![0i8; nt * d];
            let mut scales = vec![0f32; nt];
            let mut best_enc = f64::MAX;
            for r in 0..reps.max(1) + 1 {
                let s = Instant::now();
                m.rec_encode_items(
                    &it.ids,
                    &it.bag_off,
                    &it.seq_off,
                    &it.seg,
                    &it.ident,
                    threads,
                    &mut vecs,
                    &mut scales,
                )
                .unwrap();
                if r > 0 {
                    best_enc = best_enc.min(s.elapsed().as_secs_f64());
                }
            }
            // Requests: encode each, then MaxSim over the real items.
            let nq = rq.seq_off.len() - 1;
            let mut reqs = vec![];
            let s = Instant::now();
            for q in 0..nq {
                let (a, b) = (rq.seq_off[q] as usize, rq.seq_off[q + 1] as usize);
                let mut v = vec![0f32; (b - a) * d];
                m.rec_encode(
                    &rq.ids,
                    &rq.bag_off,
                    &rq.seq_off[q..=q + 1],
                    &rq.seg,
                    &rq.ident,
                    0,
                    1,
                    &mut v,
                )
                .unwrap();
                reqs.push(v);
            }
            let enc_req_ms = s.elapsed().as_secs_f64() * 1e3 / nq as f64;
            let store = Store {
                vecs: &vecs,
                scales: &scales,
                offs: &it.seq_off,
            };
            let mut sc = vec![0f32; n];
            let mut best_ms = f64::MAX;
            for _ in 0..reps {
                let s = Instant::now();
                for r in &reqs {
                    m.maxsim_all(r, &store, threads, &mut sc).unwrap();
                }
                best_ms = best_ms.min(s.elapsed().as_secs_f64());
            }
            let mean_tq = reqs.iter().map(|r| r.len() / d).sum::<usize>() as f64 / nq as f64;
            // Synthetic store: N items drawn (deterministically) from the real items' encoded vectors.
            let syn: usize = arg(&args, "--synthetic").map(|s| s.parse().unwrap()).unwrap_or(100_000);
            let mut svecs: Vec<i8> = vec![];
            let mut ssc: Vec<f32> = vec![];
            let mut soff = vec![0u32];
            let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
            for _ in 0..syn {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                let i = (x % n as u64) as usize;
                let (a, b) = (it.seq_off[i] as usize, it.seq_off[i + 1] as usize);
                svecs.extend_from_slice(&vecs[a * d..b * d]);
                ssc.extend_from_slice(&scales[a..b]);
                soff.push(ssc.len() as u32);
            }
            let sstore = Store {
                vecs: &svecs,
                scales: &ssc,
                offs: &soff,
            };
            let mut ssco = vec![0f32; syn];
            let nrq = reqs.len().min(8);
            let mut best_syn = f64::MAX;
            for _ in 0..reps.min(2) {
                let s = Instant::now();
                for r in &reqs[..nrq] {
                    m.maxsim_all(r, &sstore, threads, &mut ssco).unwrap();
                }
                best_syn = best_syn.min(s.elapsed().as_secs_f64());
            }
            if let Some(p) = arg(&args, "--out") {
                let mut bytes: Vec<u8> = vec![];
                for r in &reqs {
                    m.maxsim_all(r, &store, 1, &mut sc).unwrap();
                    bytes.extend(sc.iter().flat_map(|v| v.to_le_bytes()));
                }
                std::fs::write(p, bytes).unwrap();
            }
            println!(
                "{{\"isa\":\"{}\",\"threads\":{},\"load_ms\":{:.2},\"items\":{},\"mean_item_tokens\":{:.1},\"ms_per_item_encode\":{:.4},\"requests\":{},\"mean_request_tokens\":{:.1},\"ms_per_request_encode\":{:.4},\"ms_maxsim_real_items\":{:.4},\"synthetic_items\":{},\"synthetic_tokens\":{},\"store_mb\":{:.1},\"ms_maxsim_synthetic\":{:.2},\"peak_rss_mb\":{:.1}}}",
                m.isa.name(), threads, load_ms, n, nt as f64 / n as f64, best_enc * 1e3 / n as f64, nq, mean_tq, enc_req_ms,
                best_ms * 1e3 / nq as f64, syn, ssc.len(), (svecs.len() + 4 * ssc.len() + 4 * soff.len()) as f64 / 1048576.0,
                best_syn * 1e3 / nrq as f64, peak_rss_mb()
            );
        }
        _ => {
            eprintln!("usage: edenrt-bench link MODEL PAIRS.bin | rec MODEL ITEMS.bin REQS.bin  [--threads N] [--isa NAME] [--reps R]");
            std::process::exit(2);
        }
    }
}
