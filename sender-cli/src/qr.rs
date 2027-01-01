// wink 终端 QR 渲染：qrcode crate → ANSI 半块字符

#![allow(
    clippy::panic,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]

use qrcode::{bits::Bits, types::EcLevel, QrCode, Version};

/// 把 payload 编码为 QR 并渲染成 ANSI 半块字符（黑白）
/// `version_hint`：Some(v) 强制指定版本（1-40），None 自动选最小
/// 强制 byte mode 单段（与 JS 端 qrSegments 一致）——避免 qrcode crate 的
/// `push_optimal_data` 自动分段（随机二进制会被拆成多段，段头 4+16 bits 开销
/// 在容量边界触发 DataTooLong，实测 12/300 帧失败）
/// 返回 (字符串行, 使用的 QR 版本号)
#[must_use]
pub fn render_ansi(payload: &[u8], quiet_zone: usize, version_hint: Option<u32>) -> (String, u32) {
    let code = match version_hint {
        Some(v) if (1..=40).contains(&v) => {
            let mut bits = Bits::new(Version::Normal(v as i16));
            match bits
                .push_byte_data(payload)
                .and_then(|()| bits.push_terminator(EcLevel::L))
                .and_then(|()| QrCode::with_bits(bits, EcLevel::L))
            {
                Ok(c) => c,
                // 指定版本装不下（payload 超容量）→ 回退自动版本，不 panic
                Err(_) => encode_auto(payload),
            }
        }
        _ => encode_auto(payload),
    };
    let version = match code.version() {
        Version::Normal(v) | Version::Micro(v) => v as u32,
    };
    let modules = code.to_colors();
    let size = code.width();
    // 半块字符：每 2 行模块合成 1 行终端输出
    let mut out = String::new();
    let rows = (size + 2 * quiet_zone).div_ceil(2);
    for r in 0..rows {
        for c in 0..(size + 2 * quiet_zone) {
            let top = module_at(&modules, size, c, r * 2, quiet_zone);
            let bottom = module_at(&modules, size, c, r * 2 + 1, quiet_zone);
            let ch = match (top, bottom) {
                (true, true) => '█',   // 上黑下黑
                (true, false) => '▀',  // 上黑下白
                (false, true) => '▄',  // 上白下黑
                (false, false) => ' ', // 上白下白
            };
            out.push(ch);
        }
        out.push('\n');
    }
    (out, version)
}

/// 多码网格渲染：N 个 payload 按 `cols×rows` 网格拼接
/// 每码 `render_ansi` 得到行数组，同行拼接（右补空格对齐），行间留空行（quiet zone）
/// 返回 `(整屏字符串, 使用的版本)`（版本取第一个码的）
pub fn render_grid_ansi(
    payloads: &[&[u8]],
    quiet_zone: usize,
    version_hint: Option<u32>,
    cols: usize,
    rows: usize,
) -> (String, u32) {
    let codes: Vec<_> = payloads
        .iter()
        .map(|p| render_ansi(p, quiet_zone, version_hint))
        .collect();
    // render_ansi 只输出空格和单列块字符。UTF-8 字节数随图案变化，不能用于对齐。
    let width = codes
        .iter()
        .filter_map(|(code, _)| code.lines().next())
        .map(|line| line.chars().count())
        .max()
        .unwrap_or(0);
    let gap = " ".repeat(quiet_zone);
    let mut out = String::new();
    for row in 0..rows {
        if row > 0 {
            out.push('\n');
        }
        let mut cells: Vec<_> = (0..cols)
            .map(|col| {
                codes
                    .get(row * cols + col)
                    .map_or("", |(code, _)| code.as_str())
                    .lines()
            })
            .collect();
        let height = cells
            .iter()
            .map(|cell| cell.clone().count())
            .max()
            .unwrap_or(0);
        for _ in 0..height {
            for (col, cell) in cells.iter_mut().enumerate() {
                if col > 0 {
                    out.push_str(&gap);
                }
                let line = cell.next().unwrap_or_default();
                out.push_str(line);
                out.extend(std::iter::repeat_n(' ', width - line.chars().count()));
            }
            out.push('\n');
        }
    }
    let version = codes.first().map_or(0, |(_, v)| *v);
    (out, version)
}

/// 自动选最小版本 + 强制 byte 单段
fn encode_auto(payload: &[u8]) -> QrCode {
    for v in 1..=40u16 {
        let mut bits = Bits::new(Version::Normal(v.cast_signed()));
        if let Ok(code) = bits
            .push_byte_data(payload)
            .and_then(|()| bits.push_terminator(EcLevel::L))
            .and_then(|()| QrCode::with_bits(bits, EcLevel::L))
        {
            return code;
        }
    }
    panic!("payload too large for any QR version")
}

fn module_at(
    modules: &[qrcode::Color],
    size: usize,
    x: usize,
    y: usize,
    quiet_zone: usize,
) -> bool {
    if x < quiet_zone || y < quiet_zone || x >= size + quiet_zone || y >= size + quiet_zone {
        return false; // 安静区白色
    }
    let mx = x - quiet_zone;
    let my = y - quiet_zone;
    if mx >= size || my >= size {
        return false;
    }
    modules[my * size + mx] == qrcode::Color::Dark
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_blocks_keep_each_qr_in_its_own_columns() {
        let data = [[0u8; 250], [0x55; 250], [0xaa; 250], [0xff; 250]];
        let payloads: Vec<&[u8]> = data.iter().map(<[u8; 250]>::as_slice).collect();
        let (grid, _) = render_grid_ansi(&payloads, 2, Some(15), 2, 2);
        let lines: Vec<_> = grid.lines().collect();
        assert_eq!(lines.len(), 41 * 2 + 1);
        assert_eq!(lines[41], "");
        for (p, bytes) in payloads.iter().enumerate() {
            let (code, _) = render_ansi(bytes, 2, Some(15));
            for (y, row) in code.lines().enumerate() {
                let line = lines[p / 2 * 42 + y];
                assert_eq!(line.chars().count(), 81 * 2 + 2);
                let cell: String = line.chars().skip(p % 2 * 83).take(81).collect();
                assert_eq!(cell, row);
            }
        }
    }
}
