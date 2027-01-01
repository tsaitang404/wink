import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { buildManifest, packManifest, parseManifest } from '../shared/manifest.ts';

const sample = {
  payloadType: 0,
  compression: 0,
  codec: 0,
  name: 'golden.txt',
  originalSize: 1234,
  transmittedSize: 1234,
  blockLen: 128,
  sessionId: 7,
  qrVersion: 15,
  fps: 30,
  payloadFnv: 0x12345678,
} as const;
const vector = (name: string) => readFileSync('protocol/golden-vectors/manifest-' + name + '.bin');

test('保留 0.9.20 单码 v1 和 0.10.1 多码 v2 的字节布局', () => {
  for (const [file, layout] of [
    ['sample', 0],
    ['v2', 3],
  ] as const) {
    const bytes = vector(file);
    const m = buildManifest({ ...sample, layout });
    assert.equal(m.version, layout === 0 ? 1 : 2);
    assert.deepEqual(parseManifest(bytes), m);
    assert.deepEqual(packManifest(m), new Uint8Array(bytes));
  }
});

test('旧 0.10.x 单码 v2 仍能读，重新发送单码时生成 v1', () => {
  const bytes = vector('layout0');
  const m = parseManifest(bytes);
  assert.ok(m);
  assert.equal(m.version, 2);
  assert.equal(m.layout, 0);
  assert.equal(m.name, 'a.bin');
  assert.equal(m.k, 8);
  assert.deepEqual(packManifest(m), new Uint8Array(bytes));
  assert.equal(buildManifest(m).version, 1);
});

test('不同布局的预计时间按整屏刷新率换算，支持 UTF-8 名称和非零偏移', () => {
  for (const layout of [0, 1, 2, 3, 4] as const) {
    const m = buildManifest({
      ...sample,
      name: '四个码.zip',
      transmittedSize: 50000,
      blockLen: 500,
      fps: 15,
      layout,
    });
    assert.equal(m.estSeconds, [8, 4, 3, 2, 2][layout]);
    const bytes = packManifest(m);
    const padded = new Uint8Array(bytes.length + 8);
    padded.set(bytes, 4);
    assert.deepEqual(parseManifest(padded.subarray(4, -4)), m);
  }
});

test('拒绝截断的预览、非法布局和错误的版本或块参数', () => {
  for (const [file, offset] of [
    ['sample', 0],
    ['v2', 1],
  ] as const) {
    const bytes = vector(file);
    for (let i = 0; i < bytes.length; i++) assert.equal(parseManifest(bytes.subarray(0, i)), null);
    for (const pos of [18 + offset, 20 + offset]) {
      const bad = Buffer.from(bytes);
      bad.writeUInt16LE(0, pos);
      assert.equal(parseManifest(bad), null);
    }
    for (const version of [0, offset ? 1 : 2, 3]) {
      const bad = Buffer.from(bytes);
      bad[4] = version;
      assert.equal(parseManifest(bad), null);
    }
  }
  const bad = vector('v2');
  bad[8] = 5;
  assert.equal(parseManifest(bad), null);
  assert.throws(() => packManifest({ ...buildManifest(sample), layout: 3 }), /布局/);
});
