// 选文件或粘贴文本 → 静态二维码或喷泉帧流
import * as QRCode from 'qrcode';
import { packFile, packSnippet } from '../../shared/container.ts';
import { MAX_FILE_BYTES } from '../../shared/protocol.ts';
import { smallestQrVersion } from '../../shared/qr-capacity.ts';
import { FrameStream } from './frame-stream.ts';

const $ = (id: string) => document.getElementById(id)!;
const canvas = $('qr') as HTMLCanvasElement;
const fps = $('fps') as HTMLInputElement;
const size = $('qr-size') as HTMLSelectElement;
const fileInput = $('file-input') as HTMLInputElement;
const blockInput = $('block-input') as HTMLInputElement;
const frameInput = $('frame-input') as HTMLInputElement;
const RECEIVER_URL = 'https://tsaitang404.github.io/wink/';

let selection = 0;
let container: Uint8Array | null = null;
let stream: FrameStream | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let seq = 0;

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function drawQr(bytes: Uint8Array, version?: number) {
  return QRCode.toCanvas(canvas, [{ data: bytes, mode: 'byte' }], {
    errorCorrectionLevel: 'L',
    margin: 2,
    width: 400,
    version,
  });
}

function showReceiverQr() {
  void drawQr(new TextEncoder().encode(RECEIVER_URL));
  $('info-text').textContent = '手机扫码打开接收端，启动摄像头后点开始传输';
  $('start-btn').style.display = 'inline-block';
}

function clearTimer() {
  if (timer !== null) clearInterval(timer);
  timer = null;
}

function endStream() {
  clearTimer();
  stream = null;
  fps.disabled = size.disabled = false;
  $('stream-controls').style.display = 'none';
  $('stop-btn').style.display = 'none';
  blockInput.value = frameInput.value = '';
}

// 先作废旧选择，再异步读取。慢文件的回调不能覆盖之后选择的文件或文本。
async function selectPayload(source: File | string) {
  const id = ++selection;
  endStream();
  container = null;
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
        await drawQr(snippet, version);
        if (id !== selection) return;
        $('status').textContent = `单张二维码（v${version}），接收端扫码即可`;
        $('info-text').innerHTML =
          `<a href="${RECEIVER_URL}" target="_blank" rel="noopener">打开接收端</a>`;
        return;
      }
      container = snippet;
    } else {
      $('filename').textContent = `${source.name} · ${fmtSize(source.size)}`;
      if (source.size === 0 || source.size > MAX_FILE_BYTES) {
        throw new Error('请选择非空且不超过 64 MiB 的文件。');
      }
      const bytes = new Uint8Array(await source.arrayBuffer());
      if (id !== selection) return;
      const packed = await packFile(source.name, source.type, bytes);
      if (id !== selection) return;
      container = packed.container;
    }
    showReceiverQr();
    $('status').textContent = '已就绪';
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
  seq = target;
  void drawQr(active.frame(seq), active.qrVersion);
  $('seq-label').textContent = `当前帧 #${seq} · 块号 0–${active.encoder.k - 1}`;
}

function play(active: FrameStream) {
  clearTimer();
  $('status').textContent = '传输中 · 接收完成后请停止发送';
  timer = setInterval(
    () => {
      if (active === stream) renderFrame(active, (seq + 1) >>> 0);
    },
    1000 / Number(fps.value),
  );
}

function start() {
  if (!container || stream) return;
  try {
    const sessionId = crypto.getRandomValues(new Uint16Array(1))[0]!;
    stream = new FrameStream(container, Number(size.value), sessionId);
    fps.disabled = size.disabled = true;
    $('start-btn').style.display = 'none';
    $('stop-btn').style.display = 'inline-block';
    $('stream-controls').style.display = 'block';
    $('info-text').textContent = '点击二维码或按空格暂停和继续';
    blockInput.max = String(stream.encoder.k - 1);
    renderFrame(stream, 0);
    play(stream);
  } catch (error) {
    endStream();
    showReceiverQr();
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
  showReceiverQr();
  $('status').textContent = '已停止，可以调整参数重新开始';
});
fps.addEventListener('input', () => {
  $('fps-label').textContent = fps.value;
});
canvas.addEventListener('click', togglePause);
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !isEditing(e.target) && stream) {
    e.preventDefault();
    togglePause();
  }
});
