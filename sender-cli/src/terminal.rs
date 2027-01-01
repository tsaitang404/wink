use std::collections::VecDeque;
use std::io::{self, IsTerminal, Write};
use std::time::{Duration, Instant};

use crate::qr::Render;

// XTVERSION 查询当前终端。VTE_VERSION 可能继承自父窗口，字符占一列也不能
// 证明字形完整。只自动启用已验证有内建八分砖绘制的 VTE 版本。
fn supports_octants(reply: &[u8]) -> bool {
    reply
        .strip_prefix(b"\x1bP>|VTE(")
        .and_then(|s| s.strip_suffix(b")\x1b\\"))
        .and_then(|s| std::str::from_utf8(s).ok())
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u32>().ok())
        .is_some_and(|version| version >= 8403)
}

#[derive(Default)]
pub struct Input {
    // 在终端回复前用户可能已按下空格、q 或粘贴命令。
    pending: VecDeque<u8>,
}

impl Input {
    pub fn detect_render(&mut self) -> Render {
        let term = std::env::var("TERM").unwrap_or_default();
        if !io::stdin().is_terminal()
            || !io::stdout().is_terminal()
            || matches!(term.as_str(), "" | "dumb" | "linux")
            || term.starts_with("screen")
            || term.starts_with("tmux")
            || std::env::var_os("TMUX").is_some()
            || std::env::var_os("STY").is_some()
        {
            return Render::Half;
        }
        let Some(_raw) = RawMode::enter() else {
            return Render::Half;
        };
        let mut out = io::stdout().lock();
        if out
            .write_all(b"\x1b[>q")
            .and_then(|()| out.flush())
            .is_err()
        {
            return Render::Half;
        }
        let deadline = Instant::now() + Duration::from_millis(120);
        self.read_version(|| {
            let wait = deadline.checked_duration_since(Instant::now())?;
            read_byte(i32::try_from(wait.as_millis()).ok()?)
        })
    }

    fn read_version(&mut self, mut next: impl FnMut() -> Option<u8>) -> Render {
        let mut response = Vec::new();
        for _ in 0..256 {
            let Some(byte) = next() else { break };
            if response.is_empty() && byte != 0x1b {
                self.pending.push_back(byte);
                continue;
            }
            response.push(byte);
            if response.ends_with(b"\x1b\\") {
                if supports_octants(&response) {
                    return Render::Octant;
                }
                break;
            }
        }
        Render::Half
    }

    fn key(&mut self, timeout: i32) -> Option<u8> {
        self.pending.pop_front().or_else(|| read_byte(timeout))
    }

    pub fn wait_space_or_q(&mut self) -> bool {
        let _raw = RawMode::enter();
        loop {
            match self.key(-1) {
                Some(b' ') => return true,
                Some(b'q') | None => return false,
                _ => {}
            }
        }
    }

    // 每次只消费一条命令，保留慢速输入和同一次粘贴中其余命令。
    pub fn command(&mut self, input: &mut String) -> Option<String> {
        while let Some(byte) = self.key(0) {
            match byte {
                b' ' => {
                    input.clear();
                    return Some(" ".into());
                }
                b'\n' | b'\r' => return Some(std::mem::take(input)),
                0x7f | 8 => {
                    input.pop();
                }
                b if b.is_ascii_graphic() && input.len() < 12 => input.push(char::from(b)),
                _ => {}
            }
        }
        None
    }
}

#[allow(unsafe_code)]
fn read_byte(timeout: i32) -> Option<u8> {
    let mut poll = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    let mut byte = 0u8;
    // poll 只有一个有效描述符，read 最多写入一个字节。
    unsafe {
        if libc::poll(&raw mut poll, 1, timeout) > 0
            && libc::read(poll.fd, (&raw mut byte).cast(), 1) == 1
        {
            return Some(byte);
        }
    }
    None
}

pub struct RawMode(libc::termios);

impl RawMode {
    #[allow(unsafe_code)]
    pub fn enter() -> Option<Self> {
        let mut saved = std::mem::MaybeUninit::uninit();
        // 只有在 tcgetattr 成功并写入完整 termios 后才读取。
        unsafe {
            if libc::tcgetattr(libc::STDIN_FILENO, saved.as_mut_ptr()) != 0 {
                return None;
            }
            let saved = saved.assume_init();
            let mut raw = saved;
            raw.c_lflag &= !(libc::ICANON | libc::ECHO);
            raw.c_cc[libc::VMIN] = 1;
            raw.c_cc[libc::VTIME] = 0;
            (libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw const raw) == 0)
                .then_some(Self(saved))
        }
    }
}

impl Drop for RawMode {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // 恢复进入查询或播放前的终端状态，包括超时和提前返回的路径。
        unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw const self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_vte_replies_enable_octants() {
        for (response, expected) in [
            ("\x1bP>|VTE(8403)\x1b\\", Render::Octant),
            ("\x1bP>|VTE(8600)\x1b\\", Render::Octant),
            ("\x1bP>|VTE(8402)\x1b\\", Render::Half),
            ("\x1bP>|VTE(8403)", Render::Half),
            ("\x1bP>|VTE(84x3)\x1b\\", Render::Half),
            ("\x1bP>|Konsole 26.12.0\x1b\\", Render::Half),
            ("\x1bP>|tmux 3.8a\x1b\\", Render::Half),
            ("\x1b[1;2R", Render::Half),
            ("", Render::Half),
        ] {
            let mut bytes = response.bytes();
            assert_eq!(Input::default().read_version(|| bytes.next()), expected);
        }
    }

    #[test]
    fn probing_preserves_early_keystrokes_even_on_timeout() {
        let mut input = Input::default();
        let mut bytes = b" f12\nq\n\x1bP>|VTE(8403)\x1b\\".iter().copied();
        assert_eq!(input.read_version(|| bytes.next()), Render::Octant);
        assert_eq!(input.key(0), Some(b' '));
        let mut line = String::new();
        assert_eq!(input.command(&mut line).as_deref(), Some("f12"));
        assert_eq!(input.command(&mut line).as_deref(), Some("q"));
        assert!(input.pending.is_empty());
        let mut bytes = b"q".iter().copied();
        assert_eq!(input.read_version(|| bytes.next()), Render::Half);
        assert_eq!(input.key(0), Some(b'q'));
    }
}
