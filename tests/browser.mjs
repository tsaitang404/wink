// 在无网络的 Chrome 中运行两个实际单页产物。只替换相机和时钟，二维码编解码走生产代码。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import { packFile } from '../shared/container.ts';
import { buildManifest, packManifest } from '../shared/manifest.ts';
import { fnv1a } from '../shared/protocol.ts';
import { FrameStream } from '../sender-web/src/frame-stream.ts';

function loadApp(name) {
  const html = readFileSync(name + '/dist/index.html', 'utf8');
  assert.doesNotMatch(html, /<script\b[^>]*\bsrc=|<link\b[^>]*\.css/i);
  return html.replace('</body>', '<script>parent.setup(window)</script></body>');
}

async function fixtures(dir) {
  const qr = (data, version) =>
    QRCode.toDataURL([{ data, mode: 'byte' }], {
      version,
      width: 560,
      margin: 4,
      errorCorrectionLevel: 'L',
    });
  const content = new TextEncoder().encode('after preview');
  const { container } = await packFile('test.txt', 'text/plain', content);
  const samples = { benchmark: Boolean(process.env.WINK_BENCH) };
  for (const version of [15, 20, 27]) {
    const stream = new FrameStream(container, version, 7);
    samples['preview' + version] = await qr(
      packManifest(
        buildManifest({
          name: 'test.txt',
          payloadType: 0,
          compression: 0,
          codec: 0,
          originalSize: content.length,
          transmittedSize: container.length,
          blockLen: stream.encoder.blockLen,
          sessionId: 7,
          qrVersion: version,
          fps: 30,
          payloadFnv: fnv1a(container),
        }),
      ),
    );
    samples['frame' + version] = await qr(stream.frame(0), version);
  }
  const mixed = new FrameStream(container, 15, 7).frame(0);
  mixed[16] ^= 1;
  samples.mixed = await qr(mixed);
  const bad = container.slice();
  bad[17] ^= 1;
  samples.badFile = await qr(new FrameStream(bad, 15, 8).frame(0));
  samples.badText = await qr(new TextEncoder().encode('WNKT only text'));
  if (process.env.WINK_CLI) {
    const file = join(dir, 'sample.txt');
    samples.original = 'Rust to browser · 压缩测试\n'.repeat(500);
    writeFileSync(file, samples.original);
    samples.terminal = [];
    for (const [args, mode, width, height, grid] of [
      [[], 'half', 61, 31], // 管道即使继承 VTE_VERSION 也不得探测或输出八分砖
      [['--render', 'half', '-v15'], 'half', 81, 41],
      [['--render', 'octant'], 'octant', 51, 26],
      [['--render', 'half', '--grid', '2x2', '-v15'], 'half', 164, 83, '2×2'],
      [['--render', 'octant', '--grid', '2x2', '-v15'], 'octant', 84, 43, '2×2'],
      [['--render', 'octant', '--grid', '2x3', '-v15'], 'octant', 127, 43, '2×3'],
    ]) {
      const output = execFileSync(process.env.WINK_CLI, [file, ...args], {
        input: ' q\nq',
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, TERM: 'xterm-256color', VTE_VERSION: '8403' },
      });
      assert.ok(!output.includes('\x1b[>q'), 'probe leaked into a pipe');
      const preview = output.split('\x1b[?1049h')[0];
      const frame = output.split('\x1b[H')[1].split('\x1b[K')[0];
      const rows = frame.split('\n').slice(0, -1);
      assert.equal(rows.length, height);
      assert.ok(rows.every((line) => [...line].length === width));
      samples.terminal.push({ mode, preview, frame, grid });
    }
  }
  return samples;
}

// 此函数在测试 HTML 中执行，两个 iframe 各自拥有独立的 DOM 和模块状态。
async function run(sender, receiver, samples) {
  const check = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const queue = [];
  const streams = [];
  let camera, failAt, tick, delivered, rejectPlay, checkCamera;
  let now = 0;
  let configureFocus,
    supportsPoint = true;
  const errors = [];
  window.setup = (win) => {
    win.fetch = async () => {
      errors.push('unexpected fetch');
      throw new Error('offline');
    };
    win.addEventListener('error', (e) => errors.push(e.message));
    win.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    const doc = win.document;
    if (doc.getElementById('cam')) {
      const makeURL = win.URL.createObjectURL.bind(win.URL);
      win.URL.createObjectURL = (blob) => {
        delivered = blob;
        return makeURL(blob);
      };
      camera = doc.createElement('canvas');
      camera.id = 'cam';
      camera.width = camera.videoWidth = 1280;
      camera.height = camera.videoHeight = 720;
      camera.readyState = 4;
      camera.currentTime = 0;
      camera.srcObject = null;
      camera.play = async () => {
        if (failAt === 'play') throw new Error('play');
        if (failAt === 'pending') return new Promise((_, reject) => (rejectPlay = reject));
      };
      doc.getElementById('cam').replaceWith(camera);
      Object.defineProperty(win.navigator, 'mediaDevices', {
        value: {
          getSupportedConstraints: () => ({ pointsOfInterest: supportsPoint }),
          getUserMedia: async () => {
            if (failAt === 'getUserMedia') throw new Error('getUserMedia');
            // 使用浏览器原生轨道，确保结束时每条轨道都被停止。
            const stream = camera.captureStream(0);
            stream.addTrack(stream.getVideoTracks()[0].clone());
            configureFocus?.(stream.getVideoTracks()[0]);
            streams.push(stream);
            return stream;
          },
        },
      });
      win.requestAnimationFrame = (cb) => queue.push(cb);
      win.cancelAnimationFrame = () => {
        queue.length = 0;
      };
      win.performance.now = () => now;
      win.setInterval = (cb) => {
        check(!checkCamera, 'duplicate camera timer');
        checkCamera = cb;
        return 1;
      };
      win.clearInterval = () => {
        checkCamera = undefined;
      };
    } else {
      win.setInterval = (cb) => {
        tick = cb;
        return 1;
      };
      win.clearInterval = () => {
        tick = null;
      };
    }
  };

  function mount(html) {
    return new Promise((resolve) => {
      const iframe = document.createElement('iframe');
      iframe.onload = () => resolve((id) => iframe.contentDocument.getElementById(id));
      iframe.srcdoc = html;
      document.body.appendChild(iframe);
    });
  }

  const s = await mount(sender);
  const r = await mount(receiver);
  const delay = (n) => new Promise((resolve) => setTimeout(resolve, n));
  async function until(test, label) {
    for (let i = 0; i < 300; i++) {
      if (test()) return;
      await delay(10);
    }
    throw new Error(
      label + ' ' + s('status').textContent + ' / ' + r('status').textContent + ' ' + errors,
    );
  }
  async function start() {
    const count = streams.length;
    r('start-btn').click();
    r('start-btn').click();
    await until(() => queue.length, 'camera start');
    check(queue.length === 1, 'multiple decode loops');
    check(
      streams.length === count + 1 && camera.srcObject === streams[count],
      'camera not reopened',
    );
  }
  function checkReleased() {
    check(!queue.length && !r('start-btn').disabled, 'idle receiver still running');
    check(r('stop-btn').hidden, 'stop control still visible');
    check(!checkCamera, 'camera timer still running');
    check(
      streams.every((stream) => !stream.active),
      'camera still active: ' + r('status').textContent,
    );
    check(camera.srcObject === null, 'camera still attached');
  }
  function interrupted() {
    check(r('status').textContent.includes('摄像头已中断'), 'camera interruption not reported');
    check(r('video-wrap').classList.contains('hidden'), 'dead camera still visible');
    check(
      r('start-btn').textContent.includes('重新接收') && r('start-btn').style.display !== 'none',
      'missing camera retry',
    );
    checkReleased();
  }
  async function scan(source = s('qr')) {
    check(camera.srcObject?.active, 'camera stopped during reception');
    if (typeof source === 'string') {
      const img = new Image();
      img.src = samples[source];
      await img.decode();
      source = img;
    }
    const ctx = camera.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, 1280, 720);
    ctx.drawImage(source, (1280 - source.width) / 2, (720 - source.height) / 2);
    check(queue.length === 1, 'missing or duplicated animation frame');
    await queue.shift()();
    if (!queue.length) checkReleased();
  }
  function done(text, verified) {
    check(!queue.length, 'receiver did not finish');
    check(r('result').style.display === 'block', 'missing result: ' + r('status').textContent);
    check(r('text-preview').textContent === text, 'wrong payload');
    check(r('verified').hidden === !verified, 'incorrect SHA-256 badge');
  }
  function drop(file) {
    const event = new Event('drop', { bubbles: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
    s('qr').dispatchEvent(event);
  }
  async function choose(name, value) {
    drop(new File([value], name, { type: 'text/plain' }));
    await until(() => s('start-btn').style.display === 'inline-block', 'file selection');
  }
  async function paste(text) {
    s('qr').ownerDocument.defaultView.prompt = () => text;
    s('paste-btn').click();
    await delay(0);
  }

  check(!s('seq-slider') && !r('frame-progress') && !r('progress-fill'), 'obsolete progress bar');
  check(getComputedStyle(r('progress-stats')).fontSize === '12px', 'receiver stats CSS missing');
  check(s('qr-size').value === '20', 'default version');
  await choose('a', 'ABC');
  s('start-btn').click();
  s('stop-btn').click();
  await choose('b', 'DEF');
  const address = s('qr').toDataURL();
  s('block-input').value = '0';
  s('block-start').click();
  check(
    s('stream-controls').style.display === 'none' && s('qr').toDataURL() === address,
    'old encoder reachable after changing files',
  );
  s('start-btn').click();
  check(s('qr-size').disabled && s('fps').disabled, 'settings must be locked');
  s('qr-size').value = '40';
  s('qr-size').dispatchEvent(new Event('input'));
  tick();
  await start();
  await scan();
  done('DEF', true);
  check(r('file-meta').textContent.startsWith('b ·'), 'wrong file label');
  s('frame-input').value = '42';
  s('frame-start').click();
  check(!tick && s('seq-label').textContent.includes('#42'), 'frame jump');
  s('block-start').click();
  s('qr').click();
  check(tick, 'resume');
  s('stop-btn').click();
  check(!s('qr-size').disabled && !tick, 'stop');
  s('qr-size').value = '20';

  for (const method of ['getUserMedia', 'play']) {
    failAt = method;
    r('start-btn').click();
    await until(() => r('status').textContent.includes('启动失败，' + method), method);
    checkReleased();
  }
  failAt = undefined;

  // 对焦仅操作当前轨道，不能等待相机参数返回才继续解码。
  const view = r('viewfinder');
  const ring = r('focus-ring');
  const hint = r('focus-hint');
  const blank = document.createElement('canvas');
  const win = camera.ownerDocument.defaultView;
  const requests = [];
  const tap = (x, y) => {
    const b = view.getBoundingClientRect();
    view.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        detail: 1,
        clientX: b.left + b.width * x,
        clientY: b.top + b.height * y,
      }),
    );
  };
  let apply;
  configureFocus = (track) => {
    track.getCapabilities = () => ({
      focusMode: ['manual', 'single-shot', 'continuous'],
      width: { max: 4080 },
      height: { max: 3060 },
    });
    track.getSettings = () => ({ focusMode: 'manual', facingMode: 'environment' });
    track.applyConstraints = async ({ advanced: [options] }) => {
      requests.push(options);
      await apply?.(options);
    };
  };
  Object.defineProperty(win.navigator, 'userAgent', {
    value: 'Android 15; Chrome/159.0',
    configurable: true,
  });
  Object.defineProperty(win.screen, 'orientation', { value: { angle: 0 }, configurable: true });
  view.getBoundingClientRect = () => ({ left: 15, top: 23, width: 400, height: 300 });
  await start();
  check(
    !view.disabled && requests.length === 1 && requests[0].focusMode === 'continuous',
    'continuous focus on startup',
  );
  now += 2900;
  await scan(blank);
  check(hint.hidden, 'premature focus hint');
  now += 200;
  await scan(blank);
  check(!hint.hidden && hint.textContent.includes('点击'), 'missing focus hint');
  camera.videoWidth = 720;
  camera.videoHeight = 1280;
  let resolveFirst;
  apply = () =>
    new Promise((resolve) => {
      resolveFirst = resolve;
    });
  tap(0.25, 0.5);
  const point = requests.at(-1).pointsOfInterest[0];
  check(point.x === 0.5 && point.y === 0.6875, 'Android portrait point ' + JSON.stringify(point));
  check(
    !ring.hidden && ring.style.left === '25%' && ring.style.top === '50%' && hint.hidden,
    'focus ring placement',
  );
  tap(0.4, 0.5);
  tap(0.75, 0.5);
  check(requests.length === 2, 'concurrent focus requests');
  apply = undefined;
  resolveFirst();
  await delay(0);
  check(
    requests.length === 3 && requests.at(-1).pointsOfInterest[0].y === 0.3125,
    'latest tap lost',
  );
  await until(() => ring.hidden, 'ring timeout');
  camera.videoWidth = 1280;
  camera.videoHeight = 720;
  now += 3100;
  await scan(blank);
  check(!hint.hidden, 'hint did not return on blank frame');
  await scan('preview20');
  check(hint.hidden, 'hint stayed on preview');
  let rejectOld;
  apply = () =>
    new Promise((_, reject) => {
      rejectOld = reject;
    });
  view.click();
  check(requests.at(-1).pointsOfInterest[0].x === 0.5, 'keyboard focus');
  await scan('frame20');
  done('after preview', true);
  check(ring.hidden && hint.hidden && view.disabled, 'focus controls after success');
  // 旧会话的约束晚到失败时，不得关闭重试后的控件或触发回退请求。
  apply = undefined;
  await start();
  const countBeforeReject = requests.length;
  rejectOld(new Error('track gone'));
  await delay(0);
  check(requests.length === countBeforeReject && !view.disabled, 'stale focus rejection');
  apply = (o) => {
    if (o.pointsOfInterest) throw new Error('no region');
  };
  tap(0.25, 0.5);
  await delay(0);
  check(
    requests.length === countBeforeReject + 2 && !requests.at(-1).pointsOfInterest && ring.hidden,
    'missing auto fallback',
  );
  tap(0.75, 0.5);
  await delay(0);
  check(
    requests.length === countBeforeReject + 3 && !requests.at(-1).pointsOfInterest,
    'unsupported point retried',
  );
  r('stop-btn').click();
  checkReleased();
  // Via 可自定义 UA。实机没有 Android / Chrome 标记，仍需把触点转到横向传感器。
  apply = undefined;
  Object.defineProperties(win.navigator, {
    userAgent: { value: 'Mobile Safari', configurable: true },
    vendor: { value: 'Google Inc.', configurable: true },
    platform: { value: 'Linux aarch64', configurable: true },
    maxTouchPoints: { value: 5, configurable: true },
  });
  camera.videoWidth = 720;
  camera.videoHeight = 1280;
  await start();
  tap(0.75, 0.25);
  const via = requests.at(-1).pointsOfInterest[0];
  check(via.x === 0.39453125 && via.y === 0.3125, 'Via portrait point ' + JSON.stringify(via));
  r('stop-btn').click();
  checkReleased();
  Object.defineProperty(win.navigator, 'platform', { value: 'Linux x86_64', configurable: true });
  await start();
  tap(0.75, 0.25);
  const desktop = requests.at(-1).pointsOfInterest[0];
  check(desktop.x === 0.75 && desktop.y === 0.39453125, 'unexpected desktop rotation');
  r('stop-btn').click();
  checkReleased();
  delete win.navigator.vendor;
  delete win.navigator.platform;
  delete win.navigator.maxTouchPoints;
  camera.videoWidth = 1280;
  camera.videoHeight = 720;
  apply = () => {
    throw new Error('no focus');
  };
  await start();
  check(view.disabled && hint.hidden, 'focus error should disable controls');
  await scan('frame20');
  done('after preview', true);
  apply = undefined;
  supportsPoint = false;
  await start();
  tap(0.2, 0.7);
  check(
    !requests.at(-1).pointsOfInterest && ring.hidden,
    'fallback should not pretend to focus on point',
  );
  camera.srcObject.dispatchEvent(new Event('inactive'));
  interrupted();
  check(view.disabled && ring.hidden, 'old focus controls after camera interruption');
  configureFocus = (track) => {
    track.getCapabilities = () => {
      throw new Error('partial API');
    };
  };
  await start();
  now += 5000;
  await scan(blank);
  check(view.disabled && hint.hidden, 'unsupported browser showed focus hint');
  await scan('frame20');
  done('after preview', true);
  configureFocus = undefined;
  delete view.getBoundingClientRect;
  delete win.navigator.userAgent;
  delete win.screen.orientation;

  // 外部中断不应留下黑屏或占用相机。旧会话的回调不得干扰重试。
  await start();
  await scan('preview20');
  const previous = camera.srcObject;
  const track = previous.getVideoTracks()[0];
  const staleFrame = queue[0];
  track.stop();
  track.dispatchEvent(new Event('ended'));
  interrupted();
  await start();
  previous.dispatchEvent(new Event('inactive'));
  await staleFrame();
  check(queue.length === 1 && camera.srcObject?.active, 'stale camera affected retry');
  await scan('frame20');
  done('after preview', true);

  failAt = 'pending';
  r('start-btn').click();
  await until(() => rejectPlay, 'pending play');
  camera.srcObject.dispatchEvent(new Event('inactive'));
  interrupted();
  failAt = undefined;
  await start();
  rejectPlay(new Error('old play rejected'));
  await delay(0);
  check(camera.srcObject?.active, 'late play rejection closed new camera');
  camera.dispatchEvent(new Event('error'));
  interrupted();

  // 即使没有 ended 通知，也能识别轨道已停止或前台视频不再更新。
  await start();
  camera.srcObject.getTracks().forEach((t) => t.stop());
  checkCamera?.();
  interrupted();
  await start();
  for (let i = 0; i < 15; i++) {
    now += 1000;
    camera.currentTime++;
    checkCamera();
  }
  check(camera.srcObject?.active, 'waiting for QR treated as camera failure');
  const doc = camera.ownerDocument;
  Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
  now += 30000;
  checkCamera();
  delete doc.hidden;
  doc.dispatchEvent(new Event('visibilitychange'));
  checkCamera();
  check(camera.srcObject?.active, 'background time counted as a stall');
  now += 2000;
  checkCamera();
  check(camera.srcObject?.active, 'brief stall closed camera');
  now += 4000;
  checkCamera();
  interrupted();

  // 有帧回调时以真实视频帧为准。播放时间继续走也可能只是静音的黑帧。
  let onFrame;
  camera.requestVideoFrameCallback = (cb) => {
    onFrame = cb;
    return 42;
  };
  camera.cancelVideoFrameCallback = (id) => {
    check(id === 42, 'wrong video callback cancelled');
    onFrame = undefined;
  };
  await start();
  for (let i = 0; i < 8; i++) {
    now += 1000;
    onFrame();
    checkCamera();
  }
  for (const t of camera.srcObject.getTracks()) Object.defineProperty(t, 'muted', { value: true });
  now += 6000;
  onFrame();
  checkCamera();
  interrupted();
  check(!onFrame, 'video frame callback leaked');

  // 校验已开始时丢失相机，迟到的校验结果不能交付文件或结束新会话。
  const subtle = camera.ownerDocument.defaultView.crypto.subtle;
  const digest = subtle.digest.bind(subtle);
  let resumeDigest;
  subtle.digest = async (...args) => {
    await new Promise((resolve) => (resumeDigest = resolve));
    return digest(...args);
  };
  await start();
  const countBefore = r('file-list').children.length;
  const decoding = scan('frame20');
  await until(() => resumeDigest, 'pending digest');
  camera.dispatchEvent(new Event('ended'));
  interrupted();
  await start();
  resumeDigest();
  await decoding;
  subtle.digest = digest;
  check(r('file-list').children.length === countBefore, 'late scan delivered after interruption');
  check(queue.length === 1 && camera.srcObject?.active, 'late digest closed new camera');

  check(!r('stop-btn').hidden, 'missing manual stop');
  r('stop-btn').click();
  checkReleased();
  check(r('status').textContent === '已停止接收', 'manual stop reported as failure');

  await choose('文本片段', 'still a file');
  s('start-btn').click();
  await start();
  await scan();
  done('still a file', true);

  let release;
  const slow = new File(['abc'], 'slow');
  slow.arrayBuffer = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  drop(slow);
  await paste('你好 wink');
  release(new ArrayBuffer(3));
  await delay(20);
  check(!tick && s('start-btn').style.display === 'none', 'late file replaced snippet');
  await start();
  await scan();
  done('你好 wink', false);

  const text = 'x'.repeat(3000);
  await paste(text);
  s('start-btn').click();
  await start();
  for (let i = 0; queue.length && i < 100; i++) {
    await scan();
    tick();
  }
  done(text, false);

  for (const [name, error] of [
    ['badText', '文本'],
    ['badFile', 'SHA-256'],
    ['mixed', '容器'],
  ]) {
    await start();
    const count = r('file-list').children.length;
    await scan(name);
    check(
      !queue.length &&
        r('result').style.display === 'none' &&
        r('file-list').children.length === count,
      'bad payload delivered: ' + name,
    );
    check(
      r('status').textContent.includes(error) &&
        !r('start-btn').disabled &&
        r('start-btn').style.display !== 'none',
      'missing retry: ' + name,
    );
  }
  for (const version of [15, 20, 27]) {
    await start();
    await scan('preview' + version);
    check(r('manifest-card').style.display === 'block', 'missing preview');
    await scan('frame' + version);
    done('after preview', true);
  }
  if (samples.terminal) {
    // 从 Unicode 码点反查八分区。跳过 26 个已有编码的图案，按码点而非 UTF-16 单元计宽。
    const octants = new Map([
      [' ', 0],
      ['\u{1cea8}', 1],
      ['\u{1ceab}', 2],
      ['\u{1fb82}', 3],
      ['▘', 5],
      ['▝', 10],
      ['▀', 15],
      ['\u{1fbe6}', 20],
      ['\u{1fbe7}', 40],
      ['\u{1fb85}', 63],
      ['\u{1cea3}', 64],
      ['▖', 80],
      ['▌', 85],
      ['▞', 90],
      ['▛', 95],
      ['\u{1cea0}', 128],
      ['▗', 160],
      ['▚', 165],
      ['▐', 170],
      ['▜', 175],
      ['▂', 192],
      ['▄', 240],
      ['▙', 245],
      ['▟', 250],
      ['▆', 252],
      ['█', 255],
    ]);
    const predefined = new Set(octants.values());
    let cp = 0x1cd00;
    for (let mask = 0; mask < 256; mask++) {
      if (!predefined.has(mask)) octants.set(String.fromCodePoint(cp++), mask);
    }
    function ansiCanvas(text, mode, scale = 6) {
      const rows = text.replace(/\n$/, '').split('\n');
      const octant = mode === 'octant';
      const w = octant ? 2 : 1;
      const h = octant ? 4 : 2;
      const pixels = document.createElement('canvas');
      pixels.width = ([...rows[0]].length * w + 8) * scale;
      pixels.height = (rows.length * h + 8) * scale;
      const ctx = pixels.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, pixels.width, pixels.height);
      ctx.fillStyle = 'black';
      rows.forEach((row, y) =>
        [...row].forEach((c, x) => {
          const mask = octant ? octants.get(c) : ' ▀▄█'.indexOf(c);
          check(mask >= 0, 'unknown terminal glyph');
          for (let i = 0; i < h * w; i++) {
            if (mask & (1 << i))
              ctx.fillRect(
                scale * (4 + x * w + (i % w)),
                scale * (4 + y * h + Math.floor(i / w)),
                scale,
                scale,
              );
          }
        }),
      );
      return pixels;
    }
    for (const { mode, preview, frame, grid } of samples.terminal) {
      await start();
      await scan(ansiCanvas(preview, mode));
      check(
        r('manifest-card').style.display === 'block' &&
          r('mf-name').textContent === 'sample.txt' &&
          r('mf-layout').textContent.includes(grid ?? '单码') &&
          r('mf-k').textContent === '1',
        'CLI preview ' + mode,
      );
      delivered = undefined;
      await scan(ansiCanvas(frame, mode, grid ? 4 : 6));
      if (grid) {
        const expected = grid === '2×2' ? 4 : 6;
        check(
          r('debug-multi').textContent.includes('识别 ' + expected + ' 码'),
          'CLI alignment ' + grid + ' ' + mode + ' ' + r('debug-multi').textContent,
        );
      }
      check(
        !queue.length && !r('verified').hidden && (await delivered?.text()) === samples.original,
        'CLI ' + mode + ' → XZ → browser: ' + r('status').textContent,
      );
    }
  }
  if (samples.benchmark) {
    // 不对 CI 机器速度设阈值。与审查时相同，测试 v27 的未压缩文件。
    s('qr-size').value = '27';
    drop(new File([new Uint8Array(32 * 1024 * 1024)], 'sample.zip', { type: 'application/zip' }));
    await until(() => s('start-btn').style.display === 'inline-block', 'benchmark load');
    s('start-btn').click();
    const times = [];
    for (let i = 0; i < 12; i++) {
      const before = performance.now();
      tick();
      times.push(performance.now() - before);
    }
    times.sort((a, b) => a - b);
    console.log('WINK_BENCH ' + ((times[5] + times[6]) / 2).toFixed(1) + ' ms');
  }
  check(!errors.length, errors.join(', '));
}

const dir = mkdtempSync(resolve('node_modules', '.wink-browser-'));
try {
  const args = JSON.stringify([
    loadApp('sender-web'),
    loadApp('receiver'),
    await fixtures(dir),
  ]).replaceAll('<', '\\u003c');
  const path = join(dir, 'check.html');
  const source =
    '(' +
    run.toString() +
    ')(...' +
    args +
    ')' +
    '.then(() => console.log("WINK_PASS"), e => console.error("WINK_FAIL " + e.stack))';
  writeFileSync(path, '<!doctype html><meta charset="utf-8"><body><script>' + source + '</script>');
  const chrome =
    process.env.CHROME_BIN ||
    (existsSync('/usr/bin/google-chrome-stable')
      ? '/usr/bin/google-chrome-stable'
      : 'google-chrome');
  const child = spawn(
    chrome,
    [
      '--headless',
      '--enable-logging=stderr',
      '--disable-gpu',
      '--no-first-run',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + join(dir, 'profile'),
      pathToFileURL(path).href,
    ],
    {
      env: { ...process.env, HOME: dir, TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 30000,
    },
  );
  let log = '';
  child.stderr.on('data', (data) => {
    log += data;
    if (/WINK_(PASS|FAIL)/.test(log)) child.kill();
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const error = log.slice(log.indexOf('WINK_FAIL')).slice(0, 800);
  assert.ok(log.includes('WINK_PASS'), log.includes('WINK_FAIL') ? error : log.slice(-800));
  console.log(
    'Offline browser checks passed: file switch, QR settings, jumps, text, tap focus, camera release, interruption, retries, previews.',
  );
  if (process.env.WINK_CLI)
    console.log('Rust CLI → half / octant → ZXing → XZ → SHA-256 and byte comparison passed.');
  if (process.env.WINK_BENCH)
    console.log('32 MiB v27 median:', log.match(/WINK_BENCH ([\d.]+ ms)/)[1]);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
