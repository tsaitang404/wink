import test from 'node:test';
import assert from 'node:assert/strict';
import { focusPoint } from '../receiver/src/focus.ts';

const box = { width: 372, height: 279 };
const portrait = { width: 720, height: 1280 };
const landscape = { width: 1280, height: 720 };

test('居中裁剪将触点从 4:3 预览还原至完整视频画面', () => {
  assert.deepEqual(focusPoint({ x: 0, y: 0 }, box, portrait), { x: 0, y: 0.2890625 });
  assert.deepEqual(focusPoint({ x: 1, y: 1 }, box, portrait), { x: 1, y: 0.7109375 });
  assert.deepEqual(focusPoint({ x: 1, y: 0 }, box, landscape), { x: 0.875, y: 0 });
});

test('Android 后摄竖屏将左右触点投到横向传感器的不同区域', () => {
  // 4:3 传感器取中间 16:9 区域再旋转。左侧四分之一处映射到传感器下半部。
  const tap = { x: 0.25, y: 0.5 };
  assert.deepEqual(focusPoint(tap, box, portrait, 4 / 3, 0), { x: 0.5, y: 0.6875 });
  assert.deepEqual(focusPoint(tap, box, portrait, 4 / 3, 180), { x: 0.5, y: 0.3125 });
  assert.deepEqual(focusPoint({ x: 1, y: 1 }, box, portrait, 4 / 3, 0), { x: 0.7109375, y: 0.125 });
});

test('横屏与反向横屏正确反转坐标，普通浏览器不额外旋转', () => {
  const tap = { x: 0, y: 0 };
  assert.deepEqual(focusPoint(tap, box, landscape, 4 / 3, 90), { x: 0.125, y: 0.125 });
  for (const angle of [270, -90]) {
    assert.deepEqual(focusPoint(tap, box, landscape, 4 / 3, angle), { x: 0.875, y: 0.875 });
    assert.deepEqual(focusPoint(tap, box, landscape, undefined, angle), { x: 0.125, y: 0 });
  }
});

test('任意画幅的中心不偏移，触点不超出归一化范围', () => {
  const center = { x: 0.5, y: 0.5 };
  for (const frame of [portrait, landscape, box, { width: 1080, height: 1080 }]) {
    for (const aspect of [undefined, 4 / 3, 16 / 9, 2]) {
      for (const angle of [0, 90, 180, 270]) {
        assert.deepEqual(focusPoint(center, box, frame, aspect, angle), center);
        for (const edge of [0, 1]) {
          const p = focusPoint({ x: edge, y: edge }, box, frame, aspect, angle);
          assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
        }
      }
    }
  }
});
