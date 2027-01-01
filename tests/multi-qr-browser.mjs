// npm run build:all && node tests/multi-qr-browser.mjs
// 使用构建产物和真实 ZXing，替换相机输入和定时器，逐张检查二维码。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function app(name) {
  const dir = process.env.WINK_BUILD_DIR
    ? join(process.env.WINK_BUILD_DIR, name)
    : join(name, 'dist');
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc=|<link\b[^>]*\.css/i);
  return html.replace('</body>', '<script>parent.setup(window)</script></body>');
}

async function run(sender, receiver, wasm, version) {
  const failures = [];
  const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
  const check = (ok, msg) => {
    if (!ok) failures.push(msg);
  };
  const queue = [];
  let tick, camera, stream;
  let focusRequests = 0;
  const binary = Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0));
  await ZXingWASM.prepareZXingModule({ overrides: { wasmBinary: binary }, fireImmediately: true });
  window.setup = (win) => {
    const doc = win.document;
    win.addEventListener('error', (e) => failures.push(e.message));
    win.addEventListener('unhandledrejection', (e) => failures.push(String(e.reason)));
    win.fetch = async () => {
      failures.push('unexpected network request');
      throw new Error('offline');
    };
    if (!doc.getElementById('cam')) {
      win.setInterval = (cb) => {
        tick = cb;
        return 1;
      };
      win.clearInterval = () => {
        tick = null;
      };
      win.Math.random = () => 0.2412;
      return;
    }
    camera = doc.createElement('canvas');
    camera.id = 'cam';
    camera.play = async () => {};
    camera.readyState = 4;
    camera.currentTime = 0;
    doc.getElementById('cam').replaceWith(camera);
    Object.defineProperty(win.navigator, 'mediaDevices', {
      value: {
        getSupportedConstraints: () => ({ pointsOfInterest: true }),
        getUserMedia: async () => {
          stream = camera.captureStream(0);
          const [track] = stream.getVideoTracks();
          track.getCapabilities = () => ({ focusMode: ['continuous'] });
          track.getSettings = () => ({ focusMode: 'continuous' });
          track.applyConstraints = async ({ advanced: [options] }) => {
            if (options.pointsOfInterest) focusRequests++;
          };
          return stream;
        },
      },
    });
    win.requestAnimationFrame = (cb) => queue.push(cb);
    win.cancelAnimationFrame = () => {
      queue.length = 0;
    };
  };
  const mount = (html) =>
    new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.onload = () => resolve((id) => frame.contentDocument.getElementById(id));
      frame.srcdoc = html;
      document.body.appendChild(frame);
    });
  const s = await mount(sender);
  const r = await mount(receiver);
  for (const app of [s, r]) check(app('version').textContent === 'v' + version, 'wrong version');
  const qr = s('qr');
  async function select(layout, size) {
    s('qr-size').value = '15';
    s('qr-layout').value = String(layout);
    s('qr-layout').dispatchEvent(new Event('change'));
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(size)], 'test.zip', { type: 'application/zip' }));
    s('file-input').files = data.files;
    s('start-btn').style.display = 'none';
    s('file-input').dispatchEvent(new Event('change'));
    while (s('start-btn').style.display !== 'inline-block') await wait();
  }
  async function scan(partial = false) {
    camera.width = camera.videoWidth = qr.width;
    camera.height = camera.videoHeight = qr.height;
    camera.currentTime += 1 / 15;
    const ctx = camera.getContext('2d');
    ctx.drawImage(qr, 0, 0);
    if (partial) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, qr.width / 2, qr.height / 2);
    }
    check(queue.length === 1, 'expected one decode loop, got ' + queue.length);
    await queue.shift()();
    await wait();
  }
  async function checkGroup(base, count) {
    await wait();
    const image = qr.getContext('2d').getImageData(0, 0, qr.width, qr.height);
    const codes = await ZXingWASM.readBarcodesFromImageData(image, {
      formats: ['QRCode'],
      tryHarder: true,
    });
    const ids = codes
      .map(({ bytes }) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true))
      .sort((a, b) => a - b);
    check(
      ids.length === count && ids.every((id, i) => id === base + i),
      'expected ' + count + ' codes from ' + base + ', got [' + ids + ']',
    );
  }
  // 从单码切换时约束并显示实际参数，返回单码应恢复原设置。
  check(s('qr-layout').value === '0' && s('qr-size').value === '20', 'single defaults');
  await select(0, 8);
  const address = qr.toDataURL();
  s('preview-toggle').click();
  check(qr.toDataURL() !== address, 'single preview toggle');
  const previewImage = qr.getContext('2d').getImageData(0, 0, qr.width, qr.height);
  const [preview] = await ZXingWASM.readBarcodesFromImageData(previewImage, {
    formats: ['QRCode'],
  });
  check(preview.bytes[4] === 1, 'single preview must use v1');
  s('preview-toggle').click();
  check(qr.toDataURL() === address, 'receiver address missing');
  s('qr-size').value = '27';
  for (const v of ['3', '0']) {
    s('qr-layout').value = v;
    s('qr-layout').dispatchEvent(new Event('change'));
    check(s('qr-size').value === (v === '3' ? '15' : '27'), 'QR cap/restore');
    check(s('fps').value === (v === '3' ? '15' : '30'), 'FPS cap/restore');
  }
  // 多码预览后发生中断，重试时必须释放旧相机、清除旧布局。
  await select(3, 8);
  r('start-btn').click();
  for (let i = 0; i < 300 && !queue.length; i++) await wait();
  await scan();
  check(r('mf-layout').textContent.includes('2×2'), 'preview before interruption');
  stream.getVideoTracks()[0].dispatchEvent(new Event('ended'));
  check(!stream.active && !queue.length && !r('start-btn').disabled, 'multi interruption');
  check(r('start-btn').textContent.includes('重新接收'), 'missing retry after interruption');
  // K=1 时同屏四个帧都可独自还原文件。继续接收同一个文件应该恰好再交付一次。
  for (let round = 1; round <= 2; round++) {
    await select(3, 8);
    r('start-btn').click();
    r('start-btn').click(); // 重入不能启动第二个回调链
    for (let i = 0; i < 300 && !queue.length; i++) await wait();
    if (!queue.length) throw new Error(r('status').textContent + ' ' + failures);
    check(r('manifest-card').style.display === 'none' && r('debug-multi').hidden, 'stale layout');
    await scan();
    check(r('mf-layout').textContent.includes('2×2'), 'missing grid preview');
    s('start-btn').click();
    await wait();
    await scan(round === 2); // 遮住一码，强制走分区补扫路径
    const expected = round === 1 ? 4 : 3;
    check(
      r('debug-multi').textContent.includes('识别 ' + expected + ' 码'),
      'unexpected scan count',
    );
    for (let i = 0; i < 50 && r('file-list').children.length < round; i++) await wait();
    check(
      r('file-list').children.length === round,
      'deliveries ' + r('file-list').children.length + ' after ' + round + ' transfers',
    );
    check(queue.length === 0, 'decode loop left running');
    check(!stream.active, 'camera still active after delivery');
    s('stop-btn').click();
  }
  // 两屏之间点击对焦应复用原相机、预览和解码器。
  await select(3, 8192);
  r('start-btn').click();
  for (let i = 0; i < 300 && !queue.length; i++) await wait();
  await scan();
  const original = stream;
  s('start-btn').click();
  await scan();
  check(r('progress-stats').textContent.includes('有效帧 4 '), 'first four frames');
  r('viewfinder').click();
  tick();
  await scan();
  check(focusRequests === 1 && stream === original && stream.active, 'focus restarted camera');
  check(r('progress-stats').textContent.includes('有效帧 8 '), 'focus reset decoder');
  check(r('manifest-card').style.display === 'block', 'focus cleared grid preview');
  for (let i = 0; i < 50 && queue.length; i++) {
    tick();
    await scan();
  }
  check(!stream.active && r('verified').hidden === false, 'file verification after focus');
  check(r('file-list').children.length === 3 && r('focus-ring').hidden, 'delivery after focus');
  s('stop-btn').click();
  for (const [layout, count] of [1, 2, 3, 4, 6].entries()) {
    await select(layout, 16384);
    s('start-btn').click();
    check(s('qr-layout').disabled, 'layout not locked');
    await checkGroup(0, count);
    tick();
    await checkGroup(count, count);
    qr.click();
    check(!tick, 'pause');
    qr.click();
    tick();
    await checkGroup(2 * count, count);
    s('frame-input').value = '7';
    s('frame-start').click();
    const base = 7 - (7 % count);
    await checkGroup(base, count);
    qr.click();
    tick();
    await checkGroup(base + count, count);
    s('block-input').value = '1';
    s('block-start').click();
    const target = Number(s('status').textContent.match(/帧 #(\d+)/)?.[1]);
    check(!tick && Number.isInteger(target), 'block seek');
    const blockBase = target - (target % count);
    await checkGroup(blockBase, count);
    qr.click();
    tick();
    await checkGroup(blockBase + count, count);
    s('stop-btn').click();
  }
  if (failures.length) throw new Error(failures.join(' | '));
}

const dir = mkdtempSync(join(process.cwd(), 'node_modules', '.wink-browser-'));
try {
  const zxing = readFileSync('node_modules/zxing-wasm/dist/iife/full/index.js', 'utf8');
  const wasm = readFileSync('node_modules/zxing-wasm/dist/full/zxing_full.wasm', 'base64');
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const args = JSON.stringify([app('sender-web'), app('receiver'), wasm, version]).replaceAll(
    '<',
    '\\u003c',
  );
  const page = join(dir, 'test.html');
  writeFileSync(
    page,
    `<!doctype html><meta charset="utf-8"><body><script>${zxing}
  </script><script>
  (${run})(...${args}).then(
    () => console.log("WINK_MULTI_PASS"),
    e => console.error("WINK_MULTI_FAIL " + e.stack)
  );
  </script>`,
  );
  // 使用浏览器的完成信号，避免虚拟时间提前耗尽时遗漏异步 WASM 和文件校验。
  const child = spawn(
    process.env.CHROME_BIN ||
      (existsSync('/usr/bin/google-chrome-stable')
        ? '/usr/bin/google-chrome-stable'
        : 'google-chrome'),
    [
      '--headless',
      '--enable-logging=stderr',
      '--disable-component-update',
      '--disable-gpu',
      '--no-first-run',
      '--disable-extensions',
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + join(dir, 'profile'),
      pathToFileURL(page).href,
    ],
    {
      env: { ...process.env, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir },
      timeout: 45000,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let log = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    log += chunk;
    if (/WINK_MULTI_(PASS|FAIL)/.test(log)) child.kill();
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const failure = log.indexOf('WINK_MULTI_FAIL');
  assert.ok(
    failure < 0 && log.includes('WINK_MULTI_PASS'),
    failure >= 0 ? log.slice(failure, failure + 1200) : log.slice(-800),
  );
  console.log('Browser multi-QR regression passed');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
