# wink

只靠屏幕和镜头传输文件的工具。发送端把文件编码成喷泉码 QR 帧流，接收端用摄像头扫码重建文件。传输过程不经过任何网络，不需要物理连接。

## 路线图

- [ ] 多码：zxing 支持同时识别多个二维码，可同时渲染多个码提高带宽
- [x] ~~彩码：通过彩色二维码的 RGB 分量复用一个码，提高带宽~~（不可行，白平衡+通道串扰，#9）

## Releases

| 产物 | 架构 | 形态 | 依赖 |
|---|---|---|---|
| **wink-linux-x86_64** | x86_64 | Rust musl 静态编译单文件 | 零 |
| **wink-linux-aarch64** | ARM64 (aarch64) | Rust musl 静态编译单文件 | 零 |
| **wink-sender.html** | 全平台 | 单 HTML（file:// 双击即用） | 零 |
| **wink-receiver.html** | 手机浏览器 | 单 HTML，内置扫码和解压模块，也可通过 GitHub Pages 打开 | 浏览器、摄像头权限 |

Release 下载：https://github.com/tsaitang404/wink/releases
接收端在线版：https://tsaitang404.github.io/wink/（通过 Pages 工作流部署）

## 快速开始

### 终端发送
```bash
# 任意 Linux（x86_64 或 ARM64），直接跑，无需安装
chmod +x wink-linux-x86_64
./wink-linux-x86_64 文件
# → 显示元信息 QR（接收端扫码预览）
# → 按空格开始喷泉帧流

# 手动指定渲染方式，跳过自动检测
./wink-linux-x86_64 文件 --render octant --fps 15   # 八分砖，按窗口选择版本
./wink-linux-x86_64 文件 --render half -v5          # 半砖，固定 v5
```

播放中命令（底部输入，回车执行）：

| 输入 | 作用 |
|---|---|
| `空格` | 暂停 / 继续 |
| `b<块号>` | 跳到含该块的帧并暂停（如 `b5`） |
| `f<帧号>` | 跳到指定帧并暂停（如 `f42`） |
| `<百分比>%` | 按预估帧数计算跳转位置并暂停（兼容旧命令，如 `50%`） |
| `q` | 播放中按 q 回车返回预览，在预览页按 q 退出 |

命令行参数：

| 参数 | 说明 | 默认 |
|---|---|---|
| `--render auto\|octant\|half` | 自动检测、强制八分砖或强制半砖 | `auto` |
| `--fps <1-60>` | 帧率，越高带宽越大但接收端解码压力越大 | `30` |
| `--block <N>` | 块长 1–2933 字节，受二维码容量限制。只指定块长时选择能容纳它的最小版本 | 填满所选版本 |
| `-v<N>` | 固定帧流二维码版本 2–40。v1 放不下 20 字节帧头 | 八分砖 v20，半砖 v10，窗口不足时按行列自动缩小 |

**终端兼容性**　预览页会显示实际使用的模式和帧流版本。预览码本身使用能容纳元信息的最小版本。两种模式使用相同的传输协议，手机端无需切换。

| 模式 | 每字符的模块数（宽 × 高） | 默认版本 | 容纳默认版本的最小窗口（列 × 行） | 80×24 窗口自动选择 |
|---|---|---|---|---|
| 八分砖 `octant` | 2 × 4 | v20 | 51 × 28 | v16，每帧 566 字节 |
| 半砖 `half` | 1 × 2 | v10 | 61 × 33 | v5，每帧 86 字节 |

表中窗口大小包含静区和两行控制区。启动时按窗口大小选定版本，手动指定的版本或块长放不下时会提示调整。需要更换模式或版本时，请重新启动发送端。

- `auto` 在交互终端通过 XTVERSION 查询当前终端。识别到 VTE 0.84.3 及以上版本时启用八分砖。VTE 自带[八分砖绘制逻辑](https://github.com/GNOME/vte/blob/0.84.3/src/minifont.cc#L1981-L2215)。
- 在 tmux、GNU Screen、非交互管道、未知终端或查询超时（120 毫秒）时回退到半砖。确认终端可以正确绘制八分砖后，可用 `--render octant` 手动启用。
- 如果码中有方框、横缝或始终扫不出，请改用 `--render half`。同一终端换字体也可能改变扫码效果。能扫出但丢帧较多时，可以试试 `--fps 15`。

> 提示：发送端支持 `wink --help` 查看内置帮助。

### 网页发送
双击打开 `wink-sender.html` → 选文件 → 手机扫码打开接收端 → 点“开始传输”。网页帧流默认 v20，停止后可修改版本和帧率。点击二维码或按空格暂停和继续，也可以输入帧号或块号跳转。

传输以接收端显示“接收完成”为准。发送端无法得知哪些帧已被识别，会持续生成新帧，收到文件后请手动停止。文件上限为 64 MiB，打包后最多 65,535 块。提示块数超限时可调大二维码版本或缩小文件。

### 手机接收
手机浏览器打开 **https://tsaitang404.github.io/wink/** → 启动摄像头 → 对准发送端二维码。也可以提前保存 `wink-receiver.html` 离线使用，需浏览器允许本地页面访问摄像头。

接收完成、失败或手动点击“停止接收”时，页面会释放摄像头。已接收的文件会保留在列表里。

摄像头意外断开，或前台视频连续约 5 秒没有新画面时，页面会提示“摄像头已中断”。只要摄像头画面正常更新，等待二维码或停在预览码上多久都可以。

点击“继续接收”或“重新接收”即可再次启动摄像头，无需刷新网页。重新接收会从头收集数据块，发送端可以继续播放。

## 功能

- **喷泉码（LT）**：接收端可以中途加入。解出全部 K 个源块后重建容器，所需帧数随收到的组合而变化
- **短文本单码直发**：粘贴的文本若放得进一个二维码（约 ≤2.9KB），直接显示单码，接收端扫一次即得，无需帧流
- **元信息帧**：终端发送前显示传输预览 QR（文件名、大小、块数、预估时间）
- **块级状态**：接收端显示每个块的接收状态（灰=未收、橙=收到未解出、绿=已解出），点击查看块号
- **跳转控制**：发送端可暂停、跳指定帧/块/百分比（b/f/% 命令），暂停时显示目标帧供接收端对焦
- **帧时间线**：接收端显示最近 60 个帧号的接收情况（灰为缺失，绿为收到）
- **校验**：帧流重建后核对容器 FNV，文件解压后再校验 SHA-256，失败可重试。文本片段不含 SHA-256
- **跨语言确定性**：Rust 发送端与 TS 接收端逐位一致（golden 向量锁定）
- **构建与部署**：推送 `v*` 标签后，Release 工作流生成二进制和单 HTML 的发布草稿，Pages 工作流独立部署接收端。也可以手动触发 Pages 工作流。仅修改本地代码或推送 main 不会更新在线接收页。

## 构建

```bash
# TS 侧（shared/receiver/sender-web）
npm install
npm test                          # 单元测试
npm run gen-vectors               # 生成金标准向量（协议改动后）
npm run build:all                 # → sender-web/dist/index.html 和 receiver/dist/index.html
npm run test:browser              # Chrome 离线回归，可通过 CHROME_BIN 指定浏览器

# Rust 侧（sender-cli）
cd sender-cli
cargo test                        # 含 golden 向量断言
cargo build
cd ..
python3 tests/cli_pty.py sender-cli/target/debug/wink       # Linux 伪终端自动探测、回退、手动指定和输入恢复
WINK_CLI=sender-cli/target/debug/wink npm run test:browser  # 半砖、八分砖预览及数据帧 → ZXing → XZ 解压 → SHA-256
cd sender-cli
cargo build --release --target x86_64-unknown-linux-musl    # x86_64
cargo build --release --target aarch64-unknown-linux-musl   # ARM64
```

## 文档

- [协议规范](protocol/spec.md) — 帧格式/容器/manifest/喷泉参数
- [详细设计](.hermes/plans/2026-08-09_wink-detailed-design.md)
- [实施规格](.hermes/plans/2026-08-09_wink-impl-spec.md)
- [编码与测试规范](.hermes/plans/2026-08-09_wink-coding-standards.md)

## 证书

MIT License © 2026 tsaitang404。可自由使用、修改、分发。
