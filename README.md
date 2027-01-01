# wink

只靠屏幕和镜头传输文件的工具。发送端把文件编码成喷泉码 QR 帧流，接收端用摄像头扫码重建文件。传输过程不经过任何网络，不需要物理连接。

## 0.10.x 多码版

发送端和接收端请使用[同一版本的发布包](https://github.com/tsaitang404/wink/releases/tag/v0.10.1)。多码版的预览使用 manifest v2，现有 [GitHub Pages 接收端](https://tsaitang404.github.io/wink/) 保留给 0.9.x 单码版。

建议先试 **2×2 四码、v15、15 fps**，让整个白框入镜。同一部手机接收 1 MiB 文件时，四码用时 66.46 秒，同为 15 fps 的单码 v20 用时 105.66 秒。每组只测了一次，实际效果受屏幕、摄像头和拍摄距离影响。详见[实测记录](.hermes/plans/2027-01-01_wink-multiqr-validation.md)。

## Releases

| 产物 | 架构 | 形态 | 依赖 |
|---|---|---|---|
| **wink-linux-x86_64** | x86_64 | Rust musl 静态编译单文件 | 零 |
| **wink-linux-aarch64** | ARM64 (aarch64) | Rust musl 静态编译单文件 | 零 |
| **wink-sender.html** | 全平台 | 单 HTML（file:// 双击即用） | 零 |
| **wink-receiver.html** | 手机浏览器 | 单 HTML，内置扫码解码器 | 需摄像头权限 |

下载后可用 `sha256sum -c SHA256SUMS.txt` 核对全部四个文件。

## 快速开始

### 终端发送
```bash
# 任意 Linux（x86_64 或 ARM64），直接跑，无需安装
chmod +x wink-linux-x86_64
./wink-linux-x86_64 文件 --grid 2x2 -v15 --fps 15
# → 显示元信息 QR（接收端扫码预览）
# → 按空格开始喷泉帧流
# 2×2 v15 网格需要 164 列、83 行，另需留出状态和输入行
```

播放中命令（底部输入，回车执行）：

| 输入 | 作用 |
|---|---|
| `空格` | 暂停 / 继续 |
| `b<块号>` | 跳到含该块的帧并暂停（如 `b5`） |
| `f<帧号>` | 跳到指定帧并暂停（如 `f42`） |
| `<百分比>%` | 从该百分比位置开始并暂停（如 `50%`） |
| `q` | 退出 |

命令行参数：

| 参数 | 说明 | 默认 |
|---|---|---|
| `--grid` | 可选 `1x2`、`1x3`、`2x2`、`2x3`。单行多码上限 v20，两行多码上限 v15 | 单码 |
| `--fps <1-60>` | 每秒刷新画面数，每张画面的每个码携带一个独立帧 | 单码 30，多码上限 15 |
| `--block <N>` | 块长字节（每个数据块大小）。不传则按二维码容量自动选择 | 自动 |
| `-v<N>` | 二维码版本 1-40（如 `-v15`/`-v20`/`-v40`）。版本越大单码容量越高，但终端渲染越宽、接收端对焦要求越高 | 自动选最大可容纳 |

> 提示：发送端支持 `wink --help` 查看内置帮助。

### 网页发送
双击打开 `wink-sender.html` → 选文件 → 调整参数 → 点"开始传输"。

### 手机接收
用手机浏览器打开同版 `wink-receiver.html`，启动摄像头并允许访问。先扫预览，再让发送端开始播放。若浏览器限制本地文件使用摄像头，可将该单文件放到自己的 HTTPS 站点访问。

## 功能

- **喷泉码（LT）**：接收任意 ~1.15×K 个不同帧即可重建，丢帧只损失时间
- **元信息帧**：发送前显示传输预览 QR（文件名/大小/块数/预估时间/编码方式）
- **块级状态**：接收端显示每个块的接收状态（灰=未收、橙=收到未解出、绿=已解出），点击查看块号
- **跳转控制**：发送端可暂停、跳指定帧/块/百分比（b/f/% 命令），暂停时显示目标帧供接收端对焦
- **帧时间线**：接收端按帧显示接收位图（灰/橙/绿三态），作丢帧诊断
- **SHA-256 校验**：接收完成校验，失败不交付
- **跨语言确定性**：Rust 发送端与 TS 接收端逐位一致（golden 向量锁定）
- **自动构建**：CI 构建 x86_64/ARM64 二进制 + 单 HTML，推送版本标签后生成发布草稿

## 构建

```bash
# TS 侧（shared/receiver/sender-web）
npm install
npm test                          # 单元测试
npm run gen-vectors               # 生成金标准向量（协议改动后）
npm run build:all                  # 双端独立 HTML
npm run test:browser               # Chrome 离线回归，可用 CHROME_BIN 指定浏览器

# Rust 侧（sender-cli）
cd sender-cli
cargo test                        # 含 golden 向量断言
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
