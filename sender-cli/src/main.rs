// wink 终端发送端：预览 → 空格启动 → 连续发送，直到手动停止。
#![allow(clippy::cast_possible_truncation, clippy::ptr_as_ptr)]

mod fountain;
mod grid;
mod protocol;
mod qr;
mod terminal;

use std::io::{IsTerminal, Read, Write};
use std::process::exit;

use fountain::LTEncoder;
use grid::Grid;
use protocol::{fnv1a, pack_frame, FrameHeader, HEADER_LEN, MAX_FILE_BYTES, MAX_SOURCE_BLOCKS};
use qr::Render;
use terminal::{Input, RawMode};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const QUIET_ZONE: usize = 2;
const CONTROL_ROWS: usize = 2;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("wink {VERSION}");
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_usage();
        return;
    }
    if args.len() < 2 {
        print_usage();
        exit(1);
    }
    if let Err(message) = run(&args[1], &args[2..]) {
        eprintln!("❌ {message}");
        exit(1);
    }
}

struct Settings {
    fps: u32,
    version: u32,
    block_len: u16,
    render: Render,
    grid: Grid,
    cols: usize,
}

fn required_space(render: Render, grid: Grid, version: u32) -> (usize, usize) {
    let (width, height) =
        grid.dimensions(render.dimensions(17 + 4 * version as usize + 2 * QUIET_ZONE));
    (width, height + CONTROL_ROWS)
}

fn fits(render: Render, grid: Grid, version: u32, (cols, rows): (u16, u16)) -> bool {
    let (width, height) = required_space(render, grid, version);
    width <= usize::from(cols) && height <= usize::from(rows)
}

fn settings(
    args: &[String],
    terminal: Option<(u16, u16)>,
    detect: impl FnOnce() -> Render,
) -> Result<Settings, String> {
    let mut fps = 30;
    let mut grid = Grid::Single;
    let mut version = None;
    let mut block = None;
    let mut render = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            s if s == "--render" || s.starts_with("--render=") => {
                let value = s
                    .strip_prefix("--render=")
                    .or_else(|| args.next().map(String::as_str));
                render = match value {
                    Some("auto") => None,
                    Some("half") => Some(Render::Half),
                    Some("octant") => Some(Render::Octant),
                    _ => return Err("--render 需要 auto、half 或 octant".into()),
                };
            }
            s if s == "--grid" || s.starts_with("--grid=") => {
                let value = s
                    .strip_prefix("--grid=")
                    .or_else(|| args.next().map(String::as_str))
                    .ok_or("--grid 缺少布局")?;
                grid = Grid::parse(value)?;
            }
            "--fps" => {
                fps = args
                    .next()
                    .and_then(|v| v.parse::<u32>().ok())
                    .filter(|n| (1..=60).contains(n))
                    .ok_or("--fps 需要 1–60 之间的整数")?;
            }
            "--block" => {
                let limit = qr_capacity_l(40) - HEADER_LEN;
                block = Some(
                    args.next()
                        .and_then(|v| v.parse::<usize>().ok())
                        .filter(|n| (1..=limit).contains(n))
                        .ok_or_else(|| format!("--block 需要 1–{limit} 之间的整数"))?,
                );
            }
            s if s.starts_with("-v") => {
                version = Some(
                    s[2..]
                        .parse::<u32>()
                        .ok()
                        .filter(|v| (2..=40).contains(v))
                        .ok_or("帧流版本需要 -v2 至 -v40（v1 放不下帧头）")?,
                );
            }
            _ => return Err(format!("未知参数 {arg}")),
        }
    }

    let render = render.unwrap_or_else(detect);
    if grid != Grid::Single {
        fps = fps.min(15);
        version = version.map(|v| v.min(grid.max_version()));
    }
    let max_version = (2..=grid.max_version())
        .rev()
        .find(|&v| terminal.is_none_or(|size| fits(render, grid, v, size)))
        .ok_or_else(|| {
            let (w, h) = required_space(render, grid, 2);
            format!(
                "{} 模式至少需要 {w} 列、{h} 行，请放大窗口或缩小字体",
                render.name()
            )
        })?;
    let version = match (version, block) {
        (Some(v), _) if v > max_version => {
            return Err(format!("终端最多容纳 v{max_version}，请增大窗口或降低版本"))
        }
        (Some(v), _) => v,
        (None, Some(n)) => (2..=max_version)
            .find(|&v| qr_capacity_l(v as usize) >= n + HEADER_LEN)
            .ok_or("指定的块长超过终端可显示的二维码容量，请减小 --block")?,
        (None, None) => render.default_version().min(max_version),
    };
    let capacity = qr_capacity_l(version as usize) - HEADER_LEN;
    let block_len = block.unwrap_or(capacity);
    if block_len > capacity {
        return Err(format!("v{version} 的 --block 不能超过 {capacity} 字节"));
    }
    Ok(Settings {
        fps,
        version,
        block_len: block_len as u16,
        render,
        grid,
        cols: terminal.map_or(usize::MAX, |(cols, _)| usize::from(cols)),
    })
}

fn frame_header(container: &[u8], block_len: u16, session_id: u16) -> Result<FrameHeader, String> {
    let k = container.len().div_ceil(usize::from(block_len));
    let k = u16::try_from(k).map_err(|_| {
        format!("需要 {k} 块，超过 {MAX_SOURCE_BLOCKS} 块上限，请增大二维码版本或缩小文件")
    })?;
    Ok(FrameHeader {
        session_id,
        seq: 0,
        k,
        block_len,
        total_len: container.len() as u32,
        payload_fnv: fnv1a(container),
    })
}

fn run(path: &str, args: &[String]) -> Result<(), String> {
    let terminal = terminal_size();
    let mut keyboard = Input::default();
    let config = settings(args, terminal, || keyboard.detect_render())?;
    let mut data = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_FILE_BYTES + 1).read_to_end(&mut data))
        .map_err(|e| format!("无法读取 {path}，{e}"))?;
    if data.is_empty() || data.len() as u64 > MAX_FILE_BYTES {
        return Err("请选择非空且不超过 64 MiB 的文件".into());
    }
    let name = path.rsplit(['/', '\\']).next().unwrap_or("file");
    let (container, compressed) = pack_container(&data, name.as_bytes());
    let session_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u16;
    let header = frame_header(&container, config.block_len, session_id)?;
    let metadata = build_manifest_bytes(
        name.as_bytes(),
        &header,
        &config,
        compressed,
        data.len() as u32,
    );
    let (preview, preview_version) = qr::render_ansi(&metadata, QUIET_ZONE, None, config.render)?;
    let enc = LTEncoder::new(&container, usize::from(config.block_len), session_id);

    eprintln!(
        "📄 {name} · {} B → 容器 {} B{}",
        data.len(),
        container.len(),
        if compressed { " (xz)" } else { "" }
    );
    if config.grid != Grid::Single {
        let (rows, cols) = config.grid.shape();
        eprintln!(
            "布局 {rows}×{cols} · 每码 v{} · 每秒刷新 {} 次",
            config.version, config.fps
        );
    }
    let mut total_sent = 0;
    loop {
        if terminal.is_none_or(|size| fits(config.render, Grid::Single, preview_version, size)) {
            print_qr(&preview);
        } else {
            eprintln!("预览码超过窗口大小，可直接扫描帧流");
        }
        let summary = format!(
            "{} v{}  {}B  K={}  {}fps",
            config.render.name(),
            config.version,
            config.block_len,
            header.k,
            config.fps
        );
        if summary.len() <= config.cols {
            eprintln!("{summary}");
        } else {
            eprintln!("{} v{}", config.render.name(), config.version);
        }
        eprint!("空格开始 q退出");
        std::io::stdout().flush().ok();
        if !keyboard.wait_space_or_q() {
            eprintln!("\n已退出 · 共发送 {total_sent} 帧");
            return Ok(());
        }

        enter_alt_screen();
        let result = {
            let _raw = RawMode::enter();
            play(&enc, header, &config, &mut keyboard)
        };
        leave_alt_screen();
        eprintln!();
        total_sent += result?;
    }
}

fn print_usage() {
    eprintln!(
        "wink {VERSION} — 对镜头 wink 传输文件\n\
         \n\
         wink <file> [--render auto|octant|half] [--grid 2x2] [--fps 30] [--block N] [-v<N>]\n\
         --render auto  自动检测终端，支持时用八分砖，未知时回退半砖（默认）\n\
         --render octant  强制八分砖（2×4），默认 v20\n\
         --render half    强制半砖（1×2），默认 v10\n\
         --grid 1x1   默认单码，可选 1x2、1x3（最高 v20）、2x2、2x3（最高 v15）\n\
         --fps 1-60   每秒刷新次数（默认 30，多码上限 15）\n\
         --block N    块长字节（默认填满所选版本，最大 2933）\n\
         -v<N>        固定帧流版本 2-40，未指定时按窗口缩小\n\
         --version    显示版本号\n\
         \n\
         空格暂停/继续，输入 b<块号>、f<帧号> 或 N%（按估算帧数定位）并回车跳转暂停\n\
         q 回车返回预览，再按 q 退出\n\
         https://github.com/tsaitang404/wink"
    );
}

/// 文件容器：magic WNK1 + compression + nameLen + dataLen + sha256 + data
/// 与 TS packFile 布局兼容（typeLen=0）
/// 压缩判断：≥768 字节且 xz 后省 ≥64 字节才启用 compression=3（xz）
fn pack_container(data: &[u8], name: &[u8]) -> (Vec<u8>, bool) {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(data);
    let sha = hasher.finalize();

    // 尝试 xz：≥768 字节且压缩后省 ≥64 字节才用（xz2 = liblzma 绑定，真正压缩）
    let compressed = if data.len() >= 768 {
        let mut enc = xz2::write::XzEncoder::new(Vec::new(), 6);
        std::io::Write::write_all(&mut enc, data)
            .and_then(|()| enc.finish())
            .ok()
    } else {
        None
    };
    let use_xz = compressed
        .as_ref()
        .is_some_and(|c| c.len() + 64 < data.len());
    let transmitted: &[u8] = match (&compressed, use_xz) {
        (Some(c), true) => c,
        _ => data,
    };

    let mut out = Vec::with_capacity(49 + name.len() + transmitted.len());
    out.extend_from_slice(&[0x57, 0x4e, 0x4b, 0x31]); // WNK1
    out.push(if use_xz { 3 } else { 0 }); // compression 0=none 3=xz
    out.extend_from_slice(&(name.len() as u16).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // typeLen = 0
    out.extend_from_slice(&(data.len() as u32).to_le_bytes()); // originalSize
    out.extend_from_slice(&(transmitted.len() as u32).to_le_bytes()); // transmittedSize
    out.extend_from_slice(sha.as_slice()); // SHA-256（对原始 data 计算）
    out.extend_from_slice(name);
    out.extend_from_slice(transmitted);
    (out, use_xz)
}

fn build_manifest_bytes(
    name: &[u8],
    header: &FrameHeader,
    config: &Settings,
    compressed: bool,
    original_size: u32,
) -> Vec<u8> {
    let estimated_seconds =
        (u32::from(header.k) * 115).div_ceil(100 * config.fps * config.grid.count());
    let mut out = Vec::with_capacity(37 + name.len());
    out.extend_from_slice(&protocol::MANIFEST_MAGIC);
    let multi = config.grid != Grid::Single;
    out.extend_from_slice(&[
        if multi { 2 } else { 1 },
        0,
        if compressed { 3 } else { 0 },
        0,
    ]);
    if multi {
        out.push(config.grid as u8);
    }
    out.extend_from_slice(&(name.len() as u16).to_le_bytes());
    out.extend_from_slice(&original_size.to_le_bytes());
    out.extend_from_slice(&header.total_len.to_le_bytes());
    out.extend_from_slice(&header.k.to_le_bytes());
    out.extend_from_slice(&header.block_len.to_le_bytes());
    out.extend_from_slice(&header.session_id.to_le_bytes());
    out.extend_from_slice(&(config.version as u16).to_le_bytes());
    out.extend_from_slice(&(config.fps as u16).to_le_bytes());
    out.extend_from_slice(&estimated_seconds.to_le_bytes());
    out.extend_from_slice(&header.payload_fnv.to_le_bytes());
    out.extend_from_slice(name);
    out
}

#[derive(Default)]
struct Playback {
    seq: u32,
    paused: bool,
}

impl Playback {
    // 所有命令都在同一个播放循环处理。跳转只替换目标帧，不嵌套暂停循环。
    fn command(&mut self, input: &str, enc: &LTEncoder) -> Result<(), &'static str> {
        let cmd = input.trim();
        if input == " " || cmd == "p" || cmd.is_empty() {
            self.paused = !self.paused;
            return Ok(());
        }
        let target = if let Some(s) = cmd.strip_prefix('f') {
            s.parse().map_err(|_| "帧号无效")?
        } else if let Some(s) = cmd.strip_prefix('b') {
            let b: usize = s.parse().map_err(|_| "块号无效")?;
            enc.find_deg1_seq(b, self.seq, 8192)
                .or_else(|| enc.find_any_seq(b, self.seq, 65536))
                .ok_or("找不到此块")?
        } else if let Some(s) = cmd.strip_suffix('%') {
            // 兼容原跳转命令。仅用估算帧数计算偏移，不表示接收进度。
            let pct = s
                .parse::<u32>()
                .ok()
                .filter(|&n| n <= 100)
                .ok_or("百分比无效")?;
            (enc.k as u32 * 115 / 100) * pct / 100
        } else {
            return Err("请输入 b块号/f帧号/q");
        };
        self.seq = target;
        self.paused = true;
        Ok(())
    }
}

// 交互终端固定黑色图案和白色静区的对比度。管道保留纯字符矩阵供脚本读取。
fn print_qr(qr: &str) {
    if std::io::stdout().is_terminal() {
        // 在最后一次换行前复位颜色，否则行缓冲会让 stderr 的预览说明沿用白底。
        let rows = qr.trim_end_matches('\n');
        println!("\x1b[38;2;0;0;0;48;2;255;255;255m{rows}\x1b[0m");
    } else {
        print!("{qr}");
    }
}

fn play(
    enc: &LTEncoder,
    mut header: FrameHeader,
    config: &Settings,
    keyboard: &mut Input,
) -> Result<u64, String> {
    let interval = std::time::Duration::from_secs_f64(1.0 / f64::from(config.fps));
    let mut state = Playback::default();
    let mut input = String::new();
    let mut sent = 0;
    let mut notice = "";
    let mut last_seq = None;
    loop {
        let tick = std::time::Instant::now();
        let base = config.grid.base(state.seq);
        if last_seq == Some(base) {
            // 暂停时只需回到状态行更新输入回显。
            print!("\x1b[1A\r");
        } else {
            let ansi = config.grid.render(base, |seq| {
                header.seq = seq;
                let frame = pack_frame(&header, &enc.encode(seq));
                qr::render_ansi(&frame, QUIET_ZONE, Some(config.version), config.render)
                    .map(|(text, _)| text)
            })?;
            print!("\x1b[H");
            print_qr(&ansi);
            last_seq = Some(base);
            sent += u64::from(config.grid.count());
        }
        let mode = if state.paused { "暂停" } else { "发送" };
        let status = format!("{mode}#{} K={} {}fps", state.seq, enc.k, config.fps);
        if status.chars().count() + 2 <= config.cols {
            println!("\x1b[K{status}");
        } else {
            println!("\x1b[K{mode}#{}", state.seq);
        }
        let prompt = if config.cols < 18 { "> " } else { "wink> " };
        let hint = if input.is_empty() && notice.chars().count() * 2 + prompt.len() <= config.cols {
            notice
        } else {
            ""
        };
        print!("\x1b[K{hint}{prompt}{input}\r");
        std::io::stdout().flush().ok();

        if let Some(cmd) = keyboard.command(&mut input) {
            if cmd.trim() == "q" {
                return Ok(sent);
            }
            notice = state.command(&cmd, enc).err().unwrap_or("");
        }
        if state.paused {
            std::thread::sleep(std::time::Duration::from_millis(50));
        } else {
            std::thread::sleep(interval.saturating_sub(tick.elapsed()));
            state.seq = base.wrapping_add(config.grid.count());
        }
    }
}

// ── 终端控制：备用屏幕 + raw mode ─────────────────────────────

/// 进入备用屏幕缓冲（像 vim/top：不污染主屏幕，退出时还原）
fn enter_alt_screen() {
    print!("\x1b[?1049h");
    std::io::stdout().flush().ok();
}

/// 退出备用屏幕缓冲
fn leave_alt_screen() {
    print!("\x1b[?1049l");
    std::io::stdout().flush().ok();
}

/// 终端列数、行数（TIOCGWINSZ），失败返回 None
#[allow(unsafe_code)]
fn terminal_size() -> Option<(u16, u16)> {
    use std::os::fd::AsRawFd;
    let fd = std::io::stdout().as_raw_fd();
    let mut ws = libc::winsize {
        ws_row: 0,
        ws_col: 0,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let r = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &raw mut ws) };
    if r == 0 && ws.ws_col > 0 && ws.ws_row > 0 {
        Some((ws.ws_col, ws.ws_row))
    } else {
        None
    }
}

/// QR 版本 → byte mode ECC L 容量（标准表 v1-v40，与 TS `QR_CAPACITY` 一致）
fn qr_capacity_l(version: usize) -> usize {
    const CAP: [usize; 40] = [
        17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792,
        858, 929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188,
        2303, 2431, 2563, 2699, 2809, 2953,
    ];
    CAP.get(version.saturating_sub(1).min(39))
        .copied()
        .unwrap_or(2953)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn half_settings(args: &[String], terminal: Option<(u16, u16)>) -> Result<Settings, String> {
        settings(args, terminal, || Render::Half)
    }

    #[test]
    fn half_version_reserves_both_terminal_dimensions() -> Result<(), String> {
        for (screen, version) in [
            ((80, 24), 5),
            ((40, 50), 4),
            ((61, 33), 10),
            ((200, 80), 10),
            ((29, 17), 2),
        ] {
            let cfg = half_settings(&[], Some(screen))?;
            assert_eq!(cfg.version, version);
            let payload = vec![0; HEADER_LEN + usize::from(cfg.block_len)];
            let (qr, actual) =
                qr::render_ansi(&payload, QUIET_ZONE, Some(cfg.version), cfg.render)?;
            assert_eq!(actual, version);
            assert!(qr
                .lines()
                .all(|line| line.chars().count() <= screen.0 as usize));
            assert!(qr.lines().count() + CONTROL_ROWS <= screen.1 as usize);
        }
        assert!(half_settings(&[], Some((28, 99))).is_err());
        assert!(half_settings(&[], Some((80, 16))).is_err());
        assert!(half_settings(&["-v20".into()], Some((80, 24))).is_err());
        assert_eq!(
            half_settings(&["-v20".into()], Some((120, 60)))?.block_len,
            838
        );
        Ok(())
    }

    #[test]
    fn octant_defaults_and_window_limits() -> Result<(), String> {
        for (screen, version, block, qr_size) in [
            ((200, 80), 20, 838, (51, 26)),
            ((51, 28), 20, 838, (51, 26)),
            ((50, 28), 19, 772, (49, 25)),
            ((51, 27), 19, 772, (49, 25)),
            ((80, 24), 16, 566, (43, 22)),
            ((15, 10), 2, 12, (15, 8)),
        ] {
            let cfg = settings(&[], Some(screen), || Render::Octant)?;
            assert_eq!((cfg.version, cfg.block_len), (version, block));
            let payload = vec![0xa5; HEADER_LEN + usize::from(block)];
            let (qr, _) = qr::render_ansi(&payload, QUIET_ZONE, Some(version), cfg.render)?;
            assert_eq!(qr.lines().count(), qr_size.1);
            assert!(qr.lines().all(|row| row.chars().count() == qr_size.0));
        }
        for screen in [(14, 30), (80, 9)] {
            assert!(settings(&[], Some(screen), || Render::Octant).is_err());
        }
        Ok(())
    }

    #[test]
    fn explicit_render_skips_probe_and_respects_version_and_block() -> Result<(), String> {
        let manual = |s: &str, size| {
            let args: Vec<_> = s.split_whitespace().map(String::from).collect();
            settings(&args, size, || {
                unreachable!("manual mode must skip detection")
            })
        };
        let half = manual("--render half", None)?;
        assert_eq!(
            (half.render, half.version, half.block_len),
            (Render::Half, 10, 251)
        );
        let oct = manual("--render=octant", None)?;
        assert_eq!(
            (oct.render, oct.version, oct.block_len),
            (Render::Octant, 20, 838)
        );
        let window = Some((80, 24));
        assert_eq!(manual("-v10 --render octant", window)?.version, 10);
        assert!(manual("--render half -v10", window).is_err());
        assert!(manual("--render octant -v20", window).is_err());
        assert_eq!(manual("--render octant --block 566", window)?.version, 16);
        assert!(manual("--block 567 --render octant", window).is_err());
        assert!(manual("--render octant -v10 --block 252", window).is_err());
        assert_eq!(manual("--render octant -v40", None)?.version, 40);
        let auto = settings(&["--render".into(), "auto".into()], window, || {
            Render::Octant
        })?;
        assert_eq!((auto.render, auto.version), (Render::Octant, 16));
        Ok(())
    }

    #[test]
    fn invalid_options_are_rejected_before_encoding() -> Result<(), String> {
        for args in [
            "--grid 3x3",
            "--grid",
            "--grid=",
            "--fps 0",
            "--fps 61",
            "--fps",
            "--fps x",
            "--render",
            "--render=",
            "--render full",
            "--block 0",
            "--block 2934",
            "--block -1",
            "-v1",
            "-v41",
            "-v10 --block 252",
        ] {
            let argv: Vec<_> = args.split_whitespace().map(String::from).collect();
            assert!(half_settings(&argv, None).is_err(), "{args}");
        }
        let cfg = half_settings(&["--block".into(), "2933".into()], None)?;
        assert_eq!(cfg.version, 40);
        assert!(qr::render_ansi(&[0; 2954], QUIET_ZONE, None, Render::Half).is_err());
        assert!(qr::render_ansi(&[0; 107], QUIET_ZONE, Some(5), Render::Half).is_err());
        Ok(())
    }

    #[test]
    fn block_count_never_wraps_in_manifest_or_frame() -> Result<(), String> {
        let data = vec![42; usize::from(MAX_SOURCE_BLOCKS) + 1];
        assert!(frame_header(&data, 1, 7).is_err());
        let header = frame_header(&data[1..], 1, 7)?;
        let config = half_settings(&["--block".into(), "1".into()], None)?;
        let manifest = build_manifest_bytes(b"test", &header, &config, false, 65535);
        assert_eq!(&manifest[18..20], &[255, 255]);
        assert_eq!(&pack_frame(&header, &[42])[8..10], &[255, 255]);
        Ok(())
    }

    #[test]
    fn successive_jumps_need_only_one_resume() -> Result<(), String> {
        let enc = LTEncoder::new(&[42; 1024], 64, 7);
        let mut state = Playback::default();
        for command in ["f5", "b3", "50%", "f7"] {
            state.command(command, &enc)?;
            assert!(state.paused);
        }
        assert_eq!(state.seq, 7);
        state.command(" ", &enc)?;
        assert!(!state.paused);
        Ok(())
    }

    #[test]
    fn layouts_fit_both_axes_and_advance_by_a_screen() -> Result<(), String> {
        for (name, count) in [("1x1", 1), ("1x2", 2), ("1x3", 3), ("2x2", 4), ("2x3", 6)] {
            for render in [Render::Octant, Render::Half] {
                let args = [format!("--grid={name}"), "-v15".to_string()];
                let config = settings(&args, None, || render)?;
                let grid = config.grid;
                assert_eq!(grid.count(), count);
                assert_eq!(config.fps, if count == 1 { 30 } else { 15 });
                let (w, h) = required_space(render, grid, 15);
                let screen = (w as u16, h as u16);
                assert!(settings(&args, Some(screen), || render).is_ok());
                for smaller in [(screen.0 - 1, screen.1), (screen.0, screen.1 - 1)] {
                    assert!(settings(&args, Some(smaller), || render).is_err());
                }
                let mut seen = Vec::new();
                for base in [0, count, 2 * count] {
                    let ansi = grid.render(base, |seq| {
                        seen.push(seq);
                        qr::render_ansi(&[seq as u8; 200], QUIET_ZONE, Some(15), render)
                            .map(|(code, _)| code)
                    })?;
                    assert_eq!(ansi.lines().count() + CONTROL_ROWS, h);
                    assert!(ansi.lines().all(|line| line.chars().count() == w));
                }
                assert_eq!(seen, (0..count * 3).collect::<Vec<_>>());
                assert_eq!(grid.base(7), 7 - 7 % count);
            }
        }
        Ok(())
    }

    #[test]
    fn grid_caps_defaults_and_block_size() -> Result<(), String> {
        let args = ["--grid".into(), "2x2".into()];
        let cfg = settings(&args, Some((84, 45)), || Render::Octant)?;
        assert_eq!((cfg.version, cfg.block_len, cfg.fps), (15, 500, 15));
        let cfg = settings(&args, Some((83, 45)), || Render::Octant)?;
        assert_eq!(cfg.version, 14);
        assert!(
            half_settings(&["--grid=2x2".into(), "--block".into(), "501".into()], None).is_err()
        );
        assert_eq!(half_settings(&args, None)?.version, 10);
        assert_eq!(
            half_settings(&["--grid=1x3".into(), "-v40".into()], None)?.version,
            20
        );
        Ok(())
    }

    #[test]
    fn cli_manifest_matches_both_ts_versions() -> Result<(), String> {
        let header = FrameHeader {
            session_id: 7,
            seq: 0,
            k: 10,
            block_len: 128,
            total_len: 1234,
            payload_fnv: 0x1234_5678,
        };
        let mut cfg = half_settings(&["-v15".into(), "--block".into(), "128".into()], None)?;
        // 保留历史 30 fps 测试向量；实际多码参数解析另测 15 fps 上限。
        let sample = build_manifest_bytes(b"golden.txt", &header, &cfg, false, 1234);
        assert_eq!(
            sample,
            include_bytes!("../../protocol/golden-vectors/manifest-sample.bin")
        );
        cfg.grid = Grid::Quad;
        let quad = build_manifest_bytes(b"golden.txt", &header, &cfg, false, 1234);
        assert_eq!(
            quad,
            include_bytes!("../../protocol/golden-vectors/manifest-v2.bin")
        );
        cfg.fps = 15;
        let big = FrameHeader {
            k: 100,
            total_len: 12800,
            ..header
        };
        let quad = build_manifest_bytes(b"big", &big, &cfg, false, 12800);
        assert_eq!(&quad[29..33], &2u32.to_le_bytes());
        Ok(())
    }
}
