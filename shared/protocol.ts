// wink 协议核心（TS 单一权威实现）
//
// 跨语言确定性铁律：
// - 本文件是协议字节布局的唯一事实源（Rust 端复制 + golden 断言锁死）
// - 所有整数运算必须与 Rust u32 wrapping 语义一致
// - 协议路径禁止 Math.log/Math.random（用 dlog / splitmix32）

// ─────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────

export const FRAME_MAGIC = 0x57; // 'W'
export const FRAME_VERSION = 0x01;
export const HEADER_LEN = 20; // magic(1)+version(1)+sessionId(2)+seq(4)+k(2)+blockLen(2)+totalLen(4)+payloadFnv(4)

export const FILE_MAGIC = new Uint8Array([0x57, 0x4e, 0x4b, 0x31]); // "WNK1"
export const TEXT_MAGIC = new Uint8Array([0x57, 0x4e, 0x4b, 0x54]); // "WNKT"
export const MANIFEST_MAGIC = new Uint8Array([0x57, 0x4e, 0x4b, 0x4d]); // "WNKM"

export const FILE_HEADER_LEN = 49;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_FILE_LABEL = `${MAX_FILE_BYTES / 1024 / 1024} MB`;
export const MAX_SOURCE_BLOCKS = 0xffff;
export const MAX_SNIPPET_BYTES = 4 * 1024 * 1024;

export function checkBlockCount(k: number): number {
  if (!Number.isInteger(k) || k < 1 || k > MAX_SOURCE_BLOCKS) {
    throw new RangeError(`块数必须在 1–${MAX_SOURCE_BLOCKS} 之间，请增大二维码版本或缩小文件。`);
  }
  return k;
}

export function sourceBlockCount(totalLen: number, blockLen: number): number {
  if (!Number.isInteger(blockLen) || blockLen < 1 || blockLen > 0xffff) {
    throw new RangeError('无效的块长。');
  }
  return checkBlockCount(Math.ceil(totalLen / blockLen));
}

// ─────────────────────────────────────────────
// FNV-1a（纯 u32 整数运算，与 Rust wrapping 一致）
// ─────────────────────────────────────────────

export function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ─────────────────────────────────────────────
// splitmix32（确定性 PRNG，纯整数运算）
// JS: Math.imul ≡ Rust: wrapping_mul
// JS: >>> ≡ Rust: >> (u32)
// ─────────────────────────────────────────────

export function splitmix32(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x9e3779b9) | 0;
    let t = s ^ (s >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15;
    t = Math.imul(t, 0x735a2d97);
    t ^= t >>> 15;
    return t >>> 0;
  };
}

// ─────────────────────────────────────────────
// 帧头
// ─────────────────────────────────────────────

export interface FrameHeader {
  sessionId: number; // u16
  seq: number; // u32
  k: number; // u16
  blockLen: number; // u16
  totalLen: number; // u32
  payloadFnv: number; // u32
}

export function packFrame(h: FrameHeader, block: Uint8Array): Uint8Array {
  checkBlockCount(h.k);
  if (block.length !== h.blockLen || h.blockLen < 1 || h.blockLen > 0xffff) {
    throw new RangeError('帧头和数据块长度不一致。');
  }
  const out = new Uint8Array(HEADER_LEN + block.length);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, FRAME_MAGIC);
  dv.setUint8(1, FRAME_VERSION);
  dv.setUint16(2, h.sessionId, true);
  dv.setUint32(4, h.seq, true);
  dv.setUint16(8, h.k, true);
  dv.setUint16(10, h.blockLen, true);
  dv.setUint32(12, h.totalLen, true);
  dv.setUint32(16, h.payloadFnv, true);
  out.set(block, HEADER_LEN);
  return out;
}

export function parseFrame(
  bytes: Uint8Array,
): { header: FrameHeader; block: Uint8Array } | null {
  if (bytes.length <= HEADER_LEN) return null;
  if (bytes[0] !== FRAME_MAGIC || bytes[1] !== FRAME_VERSION) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header: FrameHeader = {
    sessionId: dv.getUint16(2, true),
    seq: dv.getUint32(4, true),
    k: dv.getUint16(8, true),
    blockLen: dv.getUint16(10, true),
    totalLen: dv.getUint32(12, true),
    payloadFnv: dv.getUint32(16, true),
  };
  if (header.k === 0 || header.blockLen === 0 || header.totalLen === 0) return null;
  if (header.totalLen > MAX_SOURCE_BLOCKS * header.blockLen) return null;
  if (bytes.length !== HEADER_LEN + header.blockLen) return null;
  return { header, block: bytes.subarray(HEADER_LEN) };
}

/** 流标识：任何字段变化即重置（防 sessionId 16 位碰撞静默错乱） */
export function streamIdentity(h: FrameHeader): string {
  return `${h.sessionId}:${h.k}:${h.blockLen}:${h.totalLen}:${h.payloadFnv}`;
}

/** 载荷是否以完整魔数开头（必须逐字节比较，不能只看前 2 字节） */
export function hasMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

export type PayloadKind = 'manifest' | 'text' | 'file' | 'frame' | 'unknown';

/**
 * 二维码载荷分类。
 *
 * 顺序很重要：WNK1 / WNKT / WNKM 与帧头首字节都是 'W'，
 * 只看前 2 字节（甚至首字节）会把单码容器误判成元信息/帧。
 * 短文本直发的 WNKT 容器必须走 'text' 分支。
 */
export function classifyPayload(bytes: Uint8Array): PayloadKind {
  if (hasMagic(bytes, MANIFEST_MAGIC)) return 'manifest';
  if (hasMagic(bytes, TEXT_MAGIC)) return 'text';
  if (hasMagic(bytes, FILE_MAGIC)) return 'file';
  if (bytes.length > HEADER_LEN && bytes[0] === FRAME_MAGIC && bytes[1] === FRAME_VERSION) {
    return parseFrame(bytes) ? 'frame' : 'unknown';
  }
  return 'unknown';
}

// ─────────────────────────────────────────────
// 安全文件名
// ─────────────────────────────────────────────

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..'
    ? 'transfer.bin'
    : cleaned;
}
