"""在 Linux 伪终端中运行实际 CLI，覆盖自动探测、窗口尺寸、播放和终端恢复。"""

import fcntl
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import sys
import termios
import time


QUERY = b"\x1b[>q"
VTE = b"\x1bP>|VTE(8403)\x1b\\"
SAMPLE = Path(__file__).resolve().parents[1] / "sender-cli" / "Cargo.toml"


def check(expected, *, size=(80, 40), args=(), reply=None, **env):
    master, slave = pty.openpty()
    cols, rows = size
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    original = termios.tcgetattr(slave)
    output = bytearray()

    def receive(marker):
        deadline = time.monotonic() + 3
        while marker not in output:
            wait = max(0, deadline - time.monotonic())
            if not select.select([master], [], [], wait)[0]:
                raise AssertionError((expected, marker, output[-160:]))
            output.extend(os.read(master, 8192))

    try:
        # 故意继承 VTE_VERSION，确认实际终端回复和复用器优先。
        with subprocess.Popen(
            [sys.argv[1], SAMPLE, *args],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env={"TERM": "xterm-256color", "VTE_VERSION": "8403", **env},
        ) as proc:
            try:
                if reply is not None:
                    receive(QUERY)
                    if reply:
                        os.write(master, reply)
                receive("q退出".encode())
                assert output.count(QUERY) == int(reply is not None)
                assert expected.encode() in output, (expected, output[-160:])
                assert output.index(b"\x1b[0m") < output.index(expected.encode())
                multi = any(arg.startswith("--grid") for arg in args)
                os.write(master, b" f7\n q\nq" if multi else b" q\nq")
                receive(b"\x1b[?1049l")
                assert b"#0 K=" in output
                if multi:
                    # 整屏从 0 起，暂停到包含 7 的那一屏，继续后一整屏应从 8 起。
                    assert b"#7 K=" in output and b"#8 K=" in output
                    assert output.count(b"\x1b[H") == 3
                assert proc.wait(timeout=2) == 0
                assert termios.tcgetattr(slave) == original
            finally:
                if proc.poll() is None:
                    proc.kill()
    finally:
        os.close(slave)
        os.close(master)


if __name__ == "__main__":
    check("octant v20", reply=VTE)
    check("octant v16", size=(80, 24), args=("--render", "auto"), reply=VTE)
    check("half v10", reply=b"\x1bP>|Konsole 26.12.0\x1b\\")
    check("half v10", reply=b"")  # 超时
    check("half v5", size=(80, 24), TMUX="1")
    check("half v10", TERM="screen-256color")
    check("half v10", args=("--render=half",))
    check("octant v20", args=("--render", "octant"), TMUX="1")
    check("octant v15", size=(84, 45), args=("--grid", "2x2"), reply=VTE)
    check("half v10", size=(124, 65), args=("--grid=2x2", "--render", "half"))
    print("CLI PTY checks passed.")
