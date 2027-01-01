# wink 协议规范 v0.1

wink 光学文件传输协议：屏幕/终端对镜头 wink 传文件。

**设计原则**：
- 单向信道，无反向通道，无握手
- 喷泉码（LT）：发送端持续生成帧，接收端以解出全部 K 个源块为完成条件
- 自描述帧：接收端可中途锁定，发送端重启自动重置
- 跨语言确定性：TS（接收端/网页发送端）与 Rust（终端发送端）必须逐位一致

---

## 1. 帧头 FrameHeader（20 字节，小端）

| 偏移 | 大小 | 字段 | 说明 |
|---|---|---|---|
| 0 | u8 | magic | `0x57`（wink 的 W） |
| 1 | u8 | version | `0x01` |
| 2 | u16 | sessionId | 随机，每次发送端启动更换 |
| 4 | u32 | seq | 帧序号，驱动喷泉 PRNG |
| 8 | u16 | k | 源块数量（≤ 0xFFFF） |
| 10 | u16 | blockLen | 本帧载荷字节数（≥1） |
| 12 | u32 | totalLen | 文件容器总长（≥1） |
| 16 | u32 | payloadFnv | 容器 FNV-1a 校验 |

**streamIdentity** = `sessionId:k:blockLen:totalLen:payloadFnv`
接收端锁流靠它，任何字段不一致就重置。

发送前按完整容器计算 `k = ceil(totalLen / blockLen)`。块数超过 65535 时须调整块长或减小载荷。接收端完成重建后先核对整个容器的 `payloadFnv`，文件还须核对解压后原始字节的 SHA-256。

## 2. 文件容器 Container

| 偏移 | 大小 | 字段 |
|---|---|---|
| 0 | 4 | magic `"WNK1"` |
| 4 | u8 | compression：0=none, 1=gzip, 2=brotli, 3=xz |
| 5 | u16 | nameLen（文件名 UTF-8） |
| 7 | u16 | typeLen（MIME 类型） |
| 9 | u32 | originalSize（解压后） |
| 13 | u32 | transmittedSize（传输） |
| 17 | 32 | sha256（原始字节） |
| 49 | nameLen | 文件名 |
| 49+nameLen | typeLen | MIME |
| 49+nameLen+typeLen | transmittedSize | 原始或压缩后的文件字节 |

容器总长 = `49 + nameLen + typeLen + transmittedSize`。发送端对至少 768 字节的文件尝试 XZ，仅当 `compressed+64 < original` 时使用压缩结果。网页端跳过已知预压缩类型。

## 3. 文本容器 Text Snippet

| 偏移 | 大小 | 字段 |
|---|---|---|
| 0 | 4 | magic `"WNKT"` |
| 4 | u32 | len（UTF-8，≤ 4MB） |
| 8 | len | 文本 |

完整的 WNKT 容器至多 2953 字节时可直接放入单个二维码。该容器不含 SHA-256。

## 4. 元信息帧 Manifest

下面的偏移量对应 v1。v2 在偏移 8 插入一个 `u8 layout`，从 `nameLen` 开始所有字段顺延 1 字节，文件名从偏移 37 开始。

| 偏移 | 大小 | 字段 |
|---|---|---|
| 0 | 4 | magic `"WNKM"` |
| 4 | u8 | version = 1 或 2 |
| 5 | u8 | payloadType：0=文件 1=文本 |
| 6 | u8 | compression |
| 7 | u8 | codec：0=黑白 1=四色 2=八色 |
| 8 | u16 | nameLen |
| 10 | u32 | originalSize |
| 14 | u32 | transmittedSize |
| 18 | u16 | k |
| 20 | u16 | blockLen |
| 22 | u16 | sessionId |
| 24 | u16 | qrVersion（建议） |
| 26 | u16 | fps（每秒刷新画面数） |
| 28 | u32 | estSeconds = ceil(115*k/(100*fps*N)) |
| 32 | 4 | payloadFnv（预校验） |
| 36 | nameLen | 文件名 |

元信息帧使用黑白 QR，codec 字段声明帧流编码。v1 的布局固定为单码。v2 的布局编号依次为 0（单码）、1（1×2）、2（1×3）、3（2×2）、4（2×3）。其他布局、未知版本或长度不符的预览应忽略。

从 v0.10.2 起，单码发送 v1，多码发送 v2。接收端同时解析两版，并保留 v0.10.0 和 v0.10.1 的 v2 单码兼容性。未扫预览时也能从帧头独立建立解码器。

每屏包含 N 个独立数据帧，N 为行数乘以列数。第 t 屏从左到右、从上到下的位置 p 携带 `seq = (t*N + p) mod 2^32`。每次刷新推进 N 个序号。定位帧号时暂停在包含目标的整屏，恢复后发送下一屏。帧头、容器及喷泉码算法与单码相同。

## 5. 喷泉码参数

- 分布：robust-soliton，C=0.1，δ=0.5
- 预览耗时按 1.15 × K 帧估算，实际帧数没有固定上限
- PRNG：splitmix32（确定性，u32 整数）
- dlog：确定性自然对数（纯 IEEE-754 运算，不用 libm）

## 6. 金标准向量

`protocol/golden-vectors/`：
- `dlog-vector.tsv`：500 个固定 x 的 dlog hex
- `soliton-k100.bin`：solitonCdf(100) 原始 Float64 字节
- `frame-session1.bin`：固定帧字节
- `container-sample.bin`：固定容器字节
- `manifest-sample.bin`、`manifest-v2.bin`、`manifest-layout0.bin` 覆盖 v1 单码、v2 四码和旧版 v2 单码

TS 生成（单一权威），Rust 断言相等。
