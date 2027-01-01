// wink 终端 QR 渲染。预览和数据帧使用相同的模块布局。

#![allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]

use qrcode::{bits::Bits, types::EcLevel, QrCode, Version};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Render {
    Half,
    Octant,
}

impl Render {
    pub fn name(self) -> &'static str {
        match self {
            Self::Half => "half",
            Self::Octant => "octant",
        }
    }

    pub fn default_version(self) -> u32 {
        match self {
            Self::Half => 10,
            Self::Octant => 20,
        }
    }

    fn cell(self) -> (usize, usize) {
        match self {
            Self::Half => (1, 2),
            Self::Octant => (2, 4),
        }
    }

    /// 含静区的正方形矩阵。右侧和底部不足一个字符的部分补白。
    pub fn dimensions(self, modules: usize) -> (usize, usize) {
        let (w, h) = self.cell();
        (modules.div_ceil(w), modules.div_ceil(h))
    }
}

// Unicode 16 按八分区的位掩码排列 U+1CD00..U+1CDE5，跳过另有编码的 26 种。
// 位 0、1 是左上、右上，接下来逐行向下。编译时构表，播放时直接查表。
const OCTANTS: [char; 256] = {
    let mut table = [' '; 256];
    let mut next = 0x1cd00;
    let mut i = 0;
    while i < table.len() {
        table[i] = match i {
            0x00 => ' ',
            0x01 => '\u{1cea8}',
            0x02 => '\u{1ceab}',
            0x03 => '\u{1fb82}',
            0x05 => '▘',
            0x0a => '▝',
            0x0f => '▀',
            0x14 => '\u{1fbe6}',
            0x28 => '\u{1fbe7}',
            0x3f => '\u{1fb85}',
            0x40 => '\u{1cea3}',
            0x50 => '▖',
            0x55 => '▌',
            0x5a => '▞',
            0x5f => '▛',
            0x80 => '\u{1cea0}',
            0xa0 => '▗',
            0xa5 => '▚',
            0xaa => '▐',
            0xaf => '▜',
            0xc0 => '▂',
            0xf0 => '▄',
            0xf5 => '▙',
            0xfa => '▟',
            0xfc => '▆',
            0xff => '█',
            _ => {
                let Some(ch) = char::from_u32(next) else {
                    unreachable!()
                };
                next += 1;
                ch
            }
        };
        i += 1;
    }
    table
};

/// 把 payload 编码为 QR 并渲染成终端字符。
/// `version_hint`：Some(v) 强制指定版本（1-40），None 自动选最小
/// 强制 byte mode 单段（与 JS 端 qrSegments 一致）——避免 qrcode crate 的
/// `push_optimal_data` 自动分段（随机二进制会被拆成多段，段头 4+16 bits 开销
/// 在容量边界触发 DataTooLong，实测 12/300 帧失败）
/// 返回 (字符串行, 使用的 QR 版本号)
pub fn render_ansi(
    payload: &[u8],
    quiet_zone: usize,
    version_hint: Option<u32>,
    render: Render,
) -> Result<(String, u32), String> {
    let code = match version_hint {
        Some(v @ 1..=40) => encode(payload, v),
        Some(_) => return Err("二维码版本超出范围".into()),
        None => (1..=40).find_map(|v| encode(payload, v)),
    }
    .ok_or_else(|| "数据超过二维码容量，请减小块长或增大二维码版本".to_string())?;
    let version = match code.version() {
        Version::Normal(v) | Version::Micro(v) => v as u32,
    };
    let modules = code.to_colors();
    let size = code.width();
    let (w, h) = render.cell();
    let (cols, rows) = render.dimensions(size + 2 * quiet_zone);
    let mut out = String::with_capacity(rows * (4 * cols + 1));
    for r in 0..rows {
        for c in 0..cols {
            let mut mask = 0;
            for y in 0..h {
                for x in 0..w {
                    let dark = module_at(&modules, size, c * w + x, r * h + y, quiet_zone);
                    mask |= usize::from(dark) << (y * w + x);
                }
            }
            out.push(match render {
                Render::Half => [' ', '▀', '▄', '█'][mask],
                Render::Octant => OCTANTS[mask],
            });
        }
        out.push('\n');
    }
    Ok((out, version))
}

fn encode(payload: &[u8], version: u32) -> Option<QrCode> {
    let mut bits = Bits::new(Version::Normal(version as i16));
    bits.push_byte_data(payload).ok()?;
    bits.push_terminator(EcLevel::L).ok()?;
    QrCode::with_bits(bits, EcLevel::L).ok()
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
    modules[my * size + mx] == qrcode::Color::Dark
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn all_octant_patterns_are_distinct_and_in_unicode_order() {
        let inverse: HashMap<_, _> = OCTANTS.into_iter().zip(0..256).collect();
        assert_eq!(inverse.len(), 256);
        assert_eq!(inverse[&'\u{1cd00}'], 0b0000_0100); // BLOCK OCTANT-3
        assert_eq!(inverse[&'\u{1cde5}'], 0b1111_1110); // BLOCK OCTANT-2345678
        assert_eq!(inverse[&'▌'], 0x55);
        assert_eq!(inverse[&'▚'], 0xa5);
        assert_eq!(inverse[&'▀'], 0x0f);
        assert_eq!(inverse[&'▄'], 0xf0);
        assert_eq!(inverse[&'█'], 0xff);
        let regular: Vec<_> = OCTANTS
            .into_iter()
            .map(u32::from)
            .filter(|c| (0x1cd00..=0x1cde5).contains(c))
            .collect();
        assert!(regular.into_iter().eq(0x1cd00..=0x1cde5));
    }

    #[test]
    fn unpacking_octants_recovers_every_module_including_white_padding() -> Result<(), String> {
        let masks: HashMap<_, _> = OCTANTS.into_iter().zip(0u8..=255).collect();
        for hint in [None, Some(2), Some(16), Some(20), Some(40)] {
            let (text, v) = render_ansi(b"wink", 2, hint, Render::Octant)?;
            let expected = encode(b"wink", v).ok_or("QR encoding failed")?;
            let size = expected.width();
            for (row, line) in text.lines().enumerate() {
                for (col, ch) in line.chars().enumerate() {
                    for bit in 0..8 {
                        let x = 2 * col + bit % 2;
                        let y = 4 * row + bit / 2;
                        let dark = (2..size + 2).contains(&x)
                            && (2..size + 2).contains(&y)
                            && expected[(x - 2, y - 2)] == qrcode::Color::Dark;
                        assert_eq!(masks[&ch] & (1 << bit) != 0, dark, "v{v} ({x},{y})");
                    }
                }
            }
        }
        Ok(())
    }
}
