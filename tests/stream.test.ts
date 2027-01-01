import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { LTDecoder, LTEncoder } from '../shared/fountain.ts';
import { buildManifest, packManifest, parseManifest } from '../shared/manifest.ts';
import {
  fnv1a,
  MAX_SOURCE_BLOCKS,
  packFrame,
  parseFrame,
  sourceBlockCount,
} from '../shared/protocol.ts';
import { FrameStream } from '../sender-web/src/frame-stream.ts';

test('golden header bytes still round-trip independently of stream validation', () => {
  const bytes = new Uint8Array(
    readFileSync(new URL('../protocol/golden-vectors/frame-session1.bin', import.meta.url)),
  );
  const frame = parseFrame(bytes);
  assert.ok(frame);
  assert.deepEqual(packFrame(frame.header, frame.block), bytes);
  // 固定向量演示帧头布局，模拟长度 100 与 4×16 不构成实际传输。
  assert.throws(() => new LTDecoder(4, 16, 1, 100), /块数/);
});

test('v15/v20 accept exactly 65535 blocks and reject one additional byte', () => {
  for (const blockLen of [500, 838]) {
    const last = blockLen * MAX_SOURCE_BLOCKS;
    assert.equal(sourceBlockCount(last, blockLen), 65535);
    assert.throws(() => sourceBlockCount(last + 1, blockLen), /65535/);
  }
  assert.throws(() => new LTEncoder(new Uint8Array(65536), 1, 1), /65535/);
  assert.throws(() => new LTEncoder(new Uint8Array(1), 0, 1), /块长/);
});

test('frame and manifest reject overflow before u16 truncation', () => {
  const opts = {
    payloadType: 0,
    compression: 0,
    codec: 0,
    name: 'test.bin',
    originalSize: 65535,
    transmittedSize: 65535,
    blockLen: 1,
    sessionId: 7,
    qrVersion: 10,
    fps: 30,
  } as const;
  const manifest = buildManifest(opts);
  assert.equal(parseManifest(packManifest(manifest))?.k, 65535);
  assert.throws(() => buildManifest({ ...opts, transmittedSize: 65536 }), /65535/);
  assert.throws(() => packManifest({ ...manifest, k: 65536 }), /65535/);
  const header = { sessionId: 7, seq: 0, k: 65535, blockLen: 1, totalLen: 65535, payloadFnv: 3 };
  const block = Uint8Array.of(42);
  const frame = packFrame(header, block);
  assert.equal(parseFrame(frame)?.header.k, 65535);
  assert.throws(() => packFrame({ ...header, k: 65536 }, block), /65535/);
  assert.throws(() => packFrame({ ...header, blockLen: 2 }, block), /块长度/);
  new DataView(frame.buffer).setUint32(12, 65537, true);
  assert.equal(parseFrame(frame), null);
});

test('a running stream snapshots data, block size and container checksum once', () => {
  const source = new Uint8Array(900).fill(73);
  const initial = fnv1a(source);
  const stream = new FrameStream(source, 20, 7);
  source.fill(0);
  assert.notEqual(fnv1a(source), initial);
  for (const seq of [0, 1, 9, 1234, 0xffffffff]) {
    const frame = parseFrame(stream.frame(seq));
    assert.ok(frame);
    assert.deepEqual(frame.header, {
      sessionId: 7,
      seq,
      k: 2,
      blockLen: 838,
      totalLen: 900,
      payloadFnv: initial,
    });
    assert.equal(frame.block.length, 838);
    assert.ok(frame.block.includes(73));
  }
});
