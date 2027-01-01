// 选文件或粘贴文本 → 静态二维码或喷泉帧流
import * as QRCode from 'qrcode';
import { packFile, packSnippet } from '../../shared/container.ts';
import { version } from '../../package.json';
import { buildManifest, packManifest, type Layout, LAYOUT_GRID } from '../../shared/manifest.ts';
import { HEADER_LEN, MAX_FILE_BYTES, fnv1a } from '../../shared/protocol.ts';
import { qrCapacity, smallestQrVersion } from '../../shared/qr-capacity.ts';
import { FrameStream } from './frame-stream.ts';

const $ = (id: string) => document.getElementById(id)!;
$('version').textContent = 'v' + version;
const layoutInput = $('qr-layout') as HTMLSelectElement;
const previewToggle = $('preview-toggle');
const tile = document.createElement('canvas');
const canvas = $('qr') as HTMLCanvasElement;
const fps = $('fps') as HTMLInputElement;
const size = $('qr-size') as HTMLSelectElement;
const fileInput = $('file-input') as HTMLInputElement;
const blockInput = $('block-input') as HTMLInputElement;
const frameInput = $('frame-input') as HTMLInputElement;
const RECEIVER_URL = 'https://tsaitang404.github.io/wink/';

let selection = 0;
let payload: {
  container: Uint8Array;
  name: string;
  payloadType: 0 | 1;
  originalSize: number;
  compression: 0 | 3;
  payloadFnv: number;
} | null = null;
let layout: Layout = 0;
let preview = false;
let sessionId = 0;
let singleSize = size.value;
let singleFps = fps.value;
let stream: FrameStream | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let seq = 0;

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function drawQr(bytes: Uint8Array, version?: number, target = canvas) {
  // qrcode 的回调接口在当前任务内同步绘制，整屏画完后浏览器才会重绘。
  QRCode.toCanvas(
    target,
    [{ data: bytes, mode: 'byte' }],
    {
      errorCorrectionLevel: 'L',
      margin: target === tile ? 4 : 2,
      width: 400,
      version,
    },
    (error) => {
      if (error) throw error;
    },
  );
}

function showPreview() {
  if (!payload || stream) return;
  previewToggle.hidden = false;
  previewToggle.textContent = preview ? '显示接收端地址' : '显示传输预览';
  try {
    if (preview) {
      const qrVersion = Number(size.value);
      const info = buildManifest({
        ...payload,
        layout,
        sessionId,
        qrVersion,
        codec: 0,
        fps: Number(fps.value),
        transmittedSize: payload.container.length,
        blockLen: qrCapacity(qrVersion) - HEADER_LEN,
      });
      drawQr(packManifest(info));
      $('info-text').textContent = '用 Wink 扫码查看传输信息，再点开始传输';
    } else {
      drawQr(new TextEncoder().encode(RECEIVER_URL));
      $('info-text').textContent = '手机扫码打开接收端，启动摄像头后点开始传输';
    }
    $('start-btn').style.display = 'inline-block';
    $('status').textContent = '已就绪';
  } catch (error) {
    canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height);
    $('start-btn').style.display = 'none';
    $('status').textContent = '⚠️ ' + (error as Error).message;
  }
}

function resetPreview() {
  sessionId = crypto.getRandomValues(new Uint16Array(1))[0]!;
  preview = layout !== 0;
  showPreview();
}

previewToggle.addEventListener('click', () => {
  preview = !preview;
  showPreview();
});

layoutInput.addEventListener('change', () => {
  if (stream) return;
  if (layout === 0) {
    singleSize = size.value;
    singleFps = fps.value;
  }
  layout = Number(layoutInput.value) as Layout;
  const maxVersion = layout === 0 ? 40 : LAYOUT_GRID[layout].rows === 1 ? 20 : 15;
  for (const option of Array.from(size.options))
    option.disabled = Number(option.value) > maxVersion;
  fps.max = layout === 0 ? '60' : '15';
  size.value = layout === 0 ? singleSize : String(Math.min(maxVersion, Number(size.value)));
  fps.value = layout === 0 ? singleFps : String(Math.min(15, Number(fps.value)));
  $('fps-label').textContent = fps.value;
  $('layout-hint').textContent =
    layout === 0
      ? '块长自动优化，无需设置'
      : `每码最高 v${maxVersion}，每秒最多刷新 15 次。请将所有码和白边一起放入取景框。`;
  preview = layout !== 0;
  showPreview();
});
size.addEventListener('change', showPreview);

function clearTimer() {
  if (timer !== null) clearInterval(timer);
  timer = null;
}

function endStream() {
  clearTimer();
  stream = null;
  layoutInput.disabled = fps.disabled = size.disabled = false;
  $('stream-controls').style.display = 'none';
  $('stop-btn').style.display = 'none';
  blockInput.value = frameInput.value = '';
}

// 先作废旧选择，再异步读取。慢文件的回调不能覆盖之后选择的文件或文本。
async function selectPayload(source: File | string) {
  const id = ++selection;
  endStream();
  payload = null;
  previewToggle.hidden = true;
  $('start-btn').style.display = 'none';
  $('info-text').textContent = '';
  $('status').textContent = '正在准备…';
  canvas.getContext('2d')!.clearRect(0, 0, canvas.width, canvas.height);
  try {
    if (typeof source === 'string') {
      $('filename').textContent = '文本片段';
      const snippet = packSnippet(source);
      $('filename').textContent = `文本片段 · ${fmtSize(snippet.length - 8)}`;
      const version = smallestQrVersion(snippet.length);
      if (version !== null) {
        drawQr(snippet, version);
        if (id !== selection) return;
        $('status').textContent = `单张二维码（v${version}），接收端扫码即可`;
        $('info-text').innerHTML =
          `<a href="${RECEIVER_URL}" target="_blank" rel="noopener">打开接收端</a>`;
        return;
      }
      payload = {
        container: snippet,
        payloadType: 1,
        name: '文本片段',
        originalSize: snippet.length - 8,
        compression: 0,
        payloadFnv: fnv1a(snippet),
      };
    } else {
      $('filename').textContent = `${source.name} · ${fmtSize(source.size)}`;
      if (source.size === 0 || source.size > MAX_FILE_BYTES) {
        throw new Error('请选择非空且不超过 64 MiB 的文件。');
      }
      const bytes = new Uint8Array(await source.arrayBuffer());
      if (id !== selection) return;
      const packed = await packFile(source.name, source.type, bytes);
      if (id !== selection) return;
      payload = {
        container: packed.container,
        payloadType: 0,
        name: source.name,
        originalSize: source.size,
        compression: packed.compression === 'xz' ? 3 : 0,
        payloadFnv: fnv1a(packed.container),
      };
    }
    resetPreview();
  } catch (error) {
    if (id === selection) $('status').textContent = `⚠️ ${(error as Error).message}`;
  }
}

$('pick-btn').addEventListener('click', () => {
  fileInput.value = '';
  fileInput.click();
});
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void selectPayload(file);
});
$('paste-btn').addEventListener('click', () => {
  const text = prompt('粘贴要发送的文本（≤ 4 MiB）');
  if (text) void selectPayload(text);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file) void selectPayload(file);
});

function isEditing(target: EventTarget | null): boolean {
  const el = target as HTMLElement;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

document.addEventListener('paste', (e) => {
  if (isEditing(e.target) || !e.clipboardData) return;
  for (const item of e.clipboardData.items) {
    const file = item.kind === 'file' && item.getAsFile();
    if (file) {
      void selectPayload(file);
      return;
    }
  }
  const text = e.clipboardData.getData('text');
  if (text) void selectPayload(text);
});

function renderFrame(active: FrameStream, target: number) {
  seq = target - (target % active.count);
  if (active.layout === 0) {
    drawQr(active.frame(seq), active.qrVersion);
  } else {
    const { cols, rows } = LAYOUT_GRID[active.layout];
    const side = 400;
    if (canvas.width !== cols * side) canvas.width = cols * side;
    if (canvas.height !== rows * side) canvas.height = rows * side;
    // 清除单码绘图库设置的固定 CSS 宽高，保持矩形网格的原始宽高比。
    canvas.style.width = canvas.style.height = '';
    const ctx = canvas.getContext('2d')!;
    for (let i = 0; i < active.count; i++) {
      drawQr(active.frame((seq + i) >>> 0), active.qrVersion, tile);
      ctx.drawImage(tile, (i % cols) * side, Math.floor(i / cols) * side);
    }
  }
  const range = active.count === 1 ? '' : '–#' + ((seq + active.count - 1) >>> 0);
  $('seq-label').textContent = `当前帧 #${seq}${range} · 块号 0–${active.encoder.k - 1}`;
}

function play(active: FrameStream) {
  clearTimer();
  $('status').textContent = '传输中 · 接收完成后请停止发送';
  timer = setInterval(
    () => {
      if (active === stream) renderFrame(active, (seq + active.count) >>> 0);
    },
    1000 / Number(fps.value),
  );
}

function start() {
  if (!payload || stream) return;
  try {
    stream = new FrameStream(
      payload.container,
      Number(size.value),
      sessionId,
      layout,
      payload.payloadFnv,
    );
    previewToggle.hidden = true;
    layoutInput.disabled = fps.disabled = size.disabled = true;
    $('start-btn').style.display = 'none';
    $('stop-btn').style.display = 'inline-block';
    $('stream-controls').style.display = 'block';
    $('info-text').textContent = '点击二维码或按空格暂停和继续';
    blockInput.max = String(stream.encoder.k - 1);
    renderFrame(stream, 0);
    play(stream);
  } catch (error) {
    endStream();
    showPreview();
    $('status').textContent = `⚠️ ${(error as Error).message}`;
  }
}

function togglePause() {
  if (!stream) return;
  if (timer === null) {
    play(stream);
  } else {
    clearTimer();
    $('status').textContent = '已暂停 · 点击二维码或按空格继续';
  }
}

function jump(input: HTMLInputElement) {
  if (!stream) return;
  const n = input.valueAsNumber;
  if (!Number.isInteger(n) || n < 0 || n > Number(input.max)) {
    $('status').textContent = `请输入 0–${input.max} 之间的整数`;
    return;
  }
  const { encoder } = stream;
  const target =
    input === frameInput ? n : (encoder.findDeg1Seq(n, seq) ?? encoder.findAnySeq(n, seq, 65536));
  if (target === null) {
    $('status').textContent = `未找到含块 #${n} 的帧`;
    return;
  }
  clearTimer();
  renderFrame(stream, target);
  $('status').textContent =
    `已暂停在帧 #${target}${input === blockInput ? `（包含块 #${n}）` : ''}`;
}

for (const [input, button] of [
  [blockInput, 'block-start'],
  [frameInput, 'frame-start'],
] as const) {
  $(button).addEventListener('click', () => jump(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') jump(input);
  });
}

$('start-btn').addEventListener('click', start);
$('stop-btn').addEventListener('click', () => {
  if (!stream) return;
  endStream();
  resetPreview();
  $('status').textContent = '已停止，可以调整参数重新开始';
});
fps.addEventListener('input', () => {
  showPreview();
  $('fps-label').textContent = fps.value;
});
canvas.addEventListener('click', togglePause);
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !isEditing(e.target) && stream) {
    e.preventDefault();
    togglePause();
  }
});
