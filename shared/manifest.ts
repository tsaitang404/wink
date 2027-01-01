// wink 元信息帧（Manifest）—— 协议协商与传输预览
//
// 选文件后发送端先显示元信息 QR（永远黑白，保证可扫），
// codec 字段声明帧流编码（v0.1 只实现 0=黑白）。
// 字节布局见 protocol/spec.md 第 4 节。

import { MANIFEST_MAGIC, checkBlockCount, fnv1a, safeFileName, sourceBlockCount } from './protocol';

export type Codec = 0 | 1 | 2; // 0=黑白 1=四色 2=八色

export const LAYOUT_GRID = [
  { rows: 1, cols: 1 },
  { rows: 1, cols: 2 },
  { rows: 1, cols: 3 },
  { rows: 2, cols: 2 },
  { rows: 2, cols: 3 },
] as const;
export type Layout = 0 | 1 | 2 | 3 | 4;

export function codesPerScreen(layout: Layout): number {
  const { rows, cols } = LAYOUT_GRID[layout];
  return rows * cols;
}

export interface Manifest {
  version: 1 | 2;
  layout: Layout;
  payloadType: 0 | 1; // 0=file 1=text
  compression: 0 | 1 | 2 | 3;
  codec: Codec;
  name: string;
  originalSize: number;
  transmittedSize: number;
  k: number;
  blockLen: number;
  sessionId: number;
  qrVersion: number;
  fps: number;
  estSeconds: number;
  payloadFnv: number; // 0 = unknown
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// v2 只在偏移 8 插入一个布局字节。后面的字段共用同一份布局。
export function packManifest(m: Manifest): Uint8Array {
  if (!LAYOUT_GRID[m.layout] || (m.version === 1 && m.layout !== 0)) {
    throw new RangeError('传输预览布局与版本不匹配。');
  }
  checkBlockCount(m.k);
  const nameBytes = textEncoder.encode(safeFileName(m.name));
  const offset = m.version === 2 ? 1 : 0;
  const out = new Uint8Array(36 + offset + nameBytes.length);
  out.set(MANIFEST_MAGIC, 0);
  out.set([m.version, m.payloadType, m.compression, m.codec], 4);
  if (offset) out[8] = m.layout;
  const dv = new DataView(out.buffer, offset);
  dv.setUint16(8, nameBytes.length, true);
  dv.setUint32(10, m.originalSize, true);
  dv.setUint32(14, m.transmittedSize, true);
  dv.setUint16(18, m.k, true);
  dv.setUint16(20, m.blockLen, true);
  dv.setUint16(22, m.sessionId, true);
  dv.setUint16(24, m.qrVersion, true);
  dv.setUint16(26, m.fps, true);
  dv.setUint32(28, m.estSeconds, true);
  dv.setUint32(32, m.payloadFnv, true);
  out.set(nameBytes, 36 + offset);
  return out;
}

export function parseManifest(bytes: Uint8Array): Manifest | null {
  if (bytes.length < 36) return null;
  for (let i = 0; i < MANIFEST_MAGIC.length; i++) {
    if (bytes[i] !== MANIFEST_MAGIC[i]) return null;
  }
  const version = bytes[4];
  if (version !== 1 && version !== 2) return null;
  const offset = version === 2 ? 1 : 0;
  if (bytes.length < 36 + offset) return null;
  const layout = (offset ? bytes[8] : 0) as Layout;
  if (!LAYOUT_GRID[layout]) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset);
  const nameLen = dv.getUint16(8, true);
  if (bytes.length !== 36 + offset + nameLen) return null;
  if (!dv.getUint16(18, true) || !dv.getUint16(20, true)) return null;
  return {
    version,
    layout,
    payloadType: bytes[5] as 0 | 1,
    compression: bytes[6] as Manifest['compression'],
    codec: bytes[7] as Codec,
    name: safeFileName(textDecoder.decode(bytes.subarray(36 + offset))),
    originalSize: dv.getUint32(10, true),
    transmittedSize: dv.getUint32(14, true),
    k: dv.getUint16(18, true),
    blockLen: dv.getUint16(20, true),
    sessionId: dv.getUint16(22, true),
    qrVersion: dv.getUint16(24, true),
    fps: dv.getUint16(26, true),
    estSeconds: dv.getUint32(28, true),
    payloadFnv: dv.getUint32(32, true),
  };
}

/** 构建 Manifest（发送端用）：算 k/estSeconds */
export function buildManifest(opts: {
  layout?: Layout;
  payloadType: 0 | 1;
  compression: Manifest['compression'];
  codec: Codec;
  name: string;
  originalSize: number;
  transmittedSize: number;
  blockLen: number;
  sessionId: number;
  qrVersion: number;
  fps: number;
  payloadFnv?: number;
}): Manifest {
  const k = sourceBlockCount(opts.transmittedSize, opts.blockLen);
  const layout = opts.layout ?? 0;
  return {
    version: layout === 0 ? 1 : 2,
    layout,
    payloadType: opts.payloadType,
    compression: opts.compression,
    codec: opts.codec,
    name: opts.name,
    originalSize: opts.originalSize,
    transmittedSize: opts.transmittedSize,
    k,
    blockLen: opts.blockLen,
    sessionId: opts.sessionId,
    qrVersion: opts.qrVersion,
    fps: opts.fps,
    estSeconds: Math.ceil((k * 115) / (100 * opts.fps * codesPerScreen(layout))),
    payloadFnv: opts.payloadFnv ?? 0,
  };
}

/** 容器 FNV（发送端对文件容器做预校验） */
export function containerFnv(container: Uint8Array): number {
  return fnv1a(container);
}
