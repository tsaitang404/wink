// 金标准向量断言 —— 跨语言一致性的唯一保险
//
// 读 protocol/golden-vectors/（TS 生成，已提交 git），
// 用 Rust 实现重新计算，断言字节相等。
// 任何一侧偏离 → 这里 FAIL。

use wink::fountain::{dlog, soliton_cdf};
use wink::protocol::{fnv1a, pack_frame, FrameHeader, SplitMix32};

#[test]
fn golden_dlog_matches() -> Result<(), Box<dyn std::error::Error>> {
    // dlog-vector.tsv: x\tdlog_hex
    // TS hex64 用 getBigUint64(0,false) 读小端内存 → 得到的是"小端字节序的数值"
    // Rust to_bits() 后需要按同样方式呈现：转小端字节序 hex
    let tsv = include_str!("../../protocol/golden-vectors/dlog-vector.tsv");
    for (i, line) in tsv.lines().enumerate().skip(1) {
        let (x, hex) = line.split_once('\t').ok_or("missing dlog value")?;
        let x = x.parse::<f64>()?;
        let bits = dlog(x).to_bits();
        // 小端字节序呈现（与 TS getBigUint64 一致）
        let little = bits.swap_bytes();
        assert_eq!(format!("{little:016x}"), hex, "dlog({x}) line {}", i + 1);
    }
    Ok(())
}

#[test]
fn golden_soliton_matches() {
    let expected = include_bytes!("../../protocol/golden-vectors/soliton-k100.bin");
    assert_eq!(expected.len(), 100 * 8);
    let cdf = soliton_cdf(100);
    for (i, v) in cdf.iter().enumerate() {
        let bytes = v.to_le_bytes();
        for (j, b) in bytes.iter().enumerate() {
            assert_eq!(*b, expected[i * 8 + j], "soliton[{i}] byte {j}");
        }
    }
}

#[test]
fn golden_frame_matches() {
    let expected = include_bytes!("../../protocol/golden-vectors/frame-session1.bin");
    // TS: sessionId=1, seq=0, k=4, blockLen=16, totalLen=100, payloadFnv=fnv1a("hello world 1234")
    let payload = b"hello world 1234";
    let payload_fnv = fnv1a(payload);
    let mut block = vec![0u8; 16];
    block[..payload.len()].copy_from_slice(payload);
    let header = FrameHeader {
        session_id: 1,
        seq: 0,
        k: 4,
        block_len: 16,
        total_len: 100,
        payload_fnv,
    };
    let frame = pack_frame(&header, &block);
    assert_eq!(frame.as_slice(), expected, "frame bytes differ");
}

#[test]
fn golden_splitmix32_matches() {
    let expected = include_bytes!("../../protocol/golden-vectors/splitmix32-seq.bin");
    assert_eq!(expected.len(), 64 * 4);
    let mut rnd = SplitMix32::new(1234);
    for i in 0..64 {
        let v = rnd.next_u32();
        let bytes = v.to_le_bytes();
        for (j, b) in bytes.iter().enumerate() {
            assert_eq!(*b, expected[i * 4 + j], "splitmix32[{i}] byte {j}");
        }
    }
}
