// 摄像头 → ZXing → 喷泉解码 → 校验与交付
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { watchCamera } from './camera.ts';
import { enableTapFocus } from './focus.ts';
import { LTDecoder } from '../../shared/fountain.ts';
import {
  classifyPayload,
  fnv1a,
  parseFrame,
  streamIdentity,
  safeFileName,
  type FrameHeader,
} from '../../shared/protocol.ts';
import { unpackFile, unpackSnippet, verifyFile } from '../../shared/container.ts';
import { parseManifest, codesPerScreen, LAYOUT_GRID, type Layout } from '../../shared/manifest.ts';

const $ = (id: string) => document.getElementById(id)!;
$('version').textContent = `v${__APP_VERSION__}`;
const video = $('cam') as HTMLVideoElement;
const startButton = $('start-btn') as HTMLButtonElement;
const stopButton = $('stop-btn') as HTMLButtonElement;
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
const wasmBinary = Uint8Array.from(atob(__ZXING_READER_BASE64__), (c) => c.charCodeAt(0));
let manifest: ReturnType<typeof parseManifest> = null;
let decoder: LTDecoder | null = null;
let currentIdentity = '';
let startTime = 0;
let multiZeroStreak = 0;
const scanStats = $('debug-multi');
const region = document.createElement('canvas');
const regionCtx = region.getContext('2d', { willReadFrequently: true })!;

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function setStatus(msg: string) {
  $('status').textContent = msg;
}

async function startCamera() {
  if (startButton.disabled) return;
  startButton.disabled = true;
  // 每次启动独立管理轨道、回调和正在进行的异步解码。
  const session = new AbortController();
  const { signal } = session;
  let stream: MediaStream | undefined;
  let frameId: number | undefined;
  let noteScan: ((found: boolean) => void) | undefined;

  function finish(message: string, ok: boolean) {
    if (signal.aborted) return;
    session.abort();
    if (frameId !== undefined) cancelAnimationFrame(frameId);
    stream?.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    $('video-wrap').classList.add('hidden');
    stopButton.hidden = true;
    startButton.textContent = ok ? '▶ 继续接收' : '▶ 重新接收';
    startButton.style.display = 'inline-block';
    startButton.disabled = false;
    setStatus(message);
  }

  // 每次只允许一次解码在途。旧会话结束后，异步结果不能再影响新会话。
  async function decodeLoop() {
    if (signal.aborted) return;
    try {
      const container = await scanFrame(signal, noteScan);
      if (signal.aborted) return;
      if (container) {
        await deliver(container, signal);
        finish('✅ 接收完成，可以保存或继续接收', true);
        return;
      }
      frameId = requestAnimationFrame(decodeLoop);
    } catch (error) {
      finish(`❌ 接收失败，${(error as Error).message}`, false);
    }
  }

  try {
    setStatus('正在启动解码器…');
    await prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true });
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 } },
      audio: false,
    });
    $('video-wrap').classList.remove('hidden');
    video.srcObject = stream;
    watchCamera(video, stream, signal, () => finish('⚠️ 摄像头已中断，请重新接收。', false));
    if (signal.aborted) return;
    await video.play();
    if (signal.aborted) return;
    noteScan = enableTapFocus(video, stream.getVideoTracks()[0], signal);
    decoder = null;
    multiZeroStreak = 0;
    scanStats.hidden = true;
    manifest = null;
    currentIdentity = '';
    $('manifest-card').style.display = 'none';
    $('progress-wrap').style.display = 'none';
    $('fps-hint').style.display = 'none';
    $('result').style.display = 'none';
    startButton.style.display = 'none';
    stopButton.hidden = false;
    stopButton.addEventListener('click', () => finish('已停止接收', false), { signal });
    setStatus('等待 wink… 对准发送端的二维码');
    frameId = requestAnimationFrame(decodeLoop);
  } catch (error) {
    finish(`❌ 启动失败，${(error as Error).message}`, false);
  }
}

async function scanFrame(signal: AbortSignal, noteScan?: (found: boolean) => void) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
  // 预览码的版本不决定相机中的二维码位置或占比，始终采集完整画面。
  if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth;
  if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const results = await readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), {
    formats: ['QRCode'],
    tryHarder: true,
  });
  if (signal.aborted) return;
  const batch = results.map((r) => r.bytes).filter((b) => b.length > 0);
  const fullCount = batch.length;
  const layout = manifest?.layout ?? 0;
  if (layout && fullCount < codesPerScreen(layout)) {
    await scanRegions(layout, batch, signal);
    if (signal.aborted) return;
  }
  noteScan?.(batch.length > 0);

  // 同屏只更新一次统计和块网格。首个完整容器立即结束这一批，避免重复交付。
  let lastSeq: number | undefined;
  let complete: Uint8Array | undefined;
  for (const bytes of batch) {
    const result = handleBytes(bytes);
    if (!result) continue;
    if (result.seq !== undefined) lastSeq = Math.max(lastSeq ?? 0, result.seq);
    complete = result.container;
    if (complete) break;
  }
  if (lastSeq !== undefined && decoder) updateProgress(decoder, lastSeq);
  scanStats.hidden = !manifest?.layout && batch.length < 2;
  multiZeroStreak = manifest?.layout && !batch.length ? multiZeroStreak + 1 : 0;
  if (!scanStats.hidden) {
    scanStats.textContent =
      multiZeroStreak >= 10
        ? '连续未识别到二维码，请让所有码和白边入镜并调整对焦'
        : `每帧识别 ${batch.length} 码（整图 ${fullCount}，补扫 ${batch.length - fullCount}）`;
  }
  return complete;
}

// 已知多码布局时，用居中网格分区补扫。各分区留出边缘，整图已读到的码只提交一次。
async function scanRegions(layout: Layout, batch: Uint8Array[], signal: AbortSignal) {
  const { rows, cols } = LAYOUT_GRID[layout];
  const cell = Math.min(canvas.width / cols, canvas.height / rows);
  const side = Math.ceil(cell * 1.12);
  const zoom = Math.min(960, side * 3);
  if (region.width !== zoom) region.width = region.height = zoom;
  regionCtx.imageSmoothingEnabled = false;
  const count = codesPerScreen(layout);
  for (let i = 0; i < count && batch.length < count; i++) {
    const x = (canvas.width - side) / 2 + ((i % cols) - (cols - 1) / 2) * cell;
    const y = (canvas.height - side) / 2 + (Math.floor(i / cols) - (rows - 1) / 2) * cell;
    regionCtx.fillStyle = 'white';
    regionCtx.fillRect(0, 0, zoom, zoom);
    regionCtx.drawImage(canvas, x, y, side, side, 0, 0, zoom, zoom);
    const results = await readBarcodes(regionCtx.getImageData(0, 0, zoom, zoom), {
      formats: ['QRCode'],
      tryHarder: true,
    });
    if (signal.aborted) return;
    for (const { bytes } of results) {
      if (
        bytes.length &&
        !batch.some((b) => b.length === bytes.length && b.every((v, j) => v === bytes[j]))
      ) {
        batch.push(bytes);
      }
    }
  }
}

function handleBytes(bytes: Uint8Array): { seq?: number; container?: Uint8Array } | undefined {
  const kind = classifyPayload(bytes);
  if (kind === 'manifest') {
    const m = parseManifest(bytes);
    if (!m) return;
    manifest = m;
    showManifest(m);
    setStatus('已收到传输预览，等待帧流…');
    return;
  }
  if (kind === 'frame') {
    const parsed = parseFrame(bytes);
    if (!parsed) return;
    const { header, block } = parsed;
    const identity = streamIdentity(header);
    if (!decoder || identity !== currentIdentity) {
      if (
        manifest &&
        (manifest.sessionId !== header.sessionId ||
          manifest.k !== header.k ||
          manifest.blockLen !== header.blockLen ||
          (manifest.payloadFnv && manifest.payloadFnv !== header.payloadFnv))
      ) {
        manifest = null;
        $('manifest-card').style.display = 'none';
      }
      currentIdentity = identity;
      decoder = new LTDecoder(header.k, header.blockLen, header.sessionId, header.totalLen);
      startTime = performance.now();
      showStreamHeader(header);
    }
    decoder.addFrame(header.seq, block);
    const container = decoder.assemble();
    if (!container) return { seq: header.seq };
    // 文件自身的 SHA-256 无法发现「旧文件 + 新帧头」的组合。
    if (fnv1a(container) !== header.payloadFnv) throw new Error('容器校验失败，请重新接收。');
    return { seq: header.seq, container };
  } else if (kind === 'file' || kind === 'text') {
    return { container: bytes };
  }
  return;
}

async function deliver(container: Uint8Array, signal: AbortSignal) {
  if (classifyPayload(container) === 'text') {
    let text: string;
    try {
      text = unpackSnippet(container);
    } catch {
      throw new Error('文本片段不完整，请重新扫码。');
    }
    showResult('文本片段', 'text/plain', new TextEncoder().encode(text), false);
  } else {
    const file = await unpackFile(container);
    if (!(await verifyFile(file))) throw new Error('SHA-256 校验失败，文件损坏！');
    if (signal.aborted) return;
    showResult(file.name, file.type, file.bytes, true);
  }
}

function showManifest(m: NonNullable<ReturnType<typeof parseManifest>>) {
  const card = $('manifest-card');
  card.style.display = 'block';
  $('mf-name').textContent = m.name;
  $('mf-size').textContent = fmtSize(m.originalSize);
  $('mf-k').textContent = String(m.k);
  const { rows, cols } = LAYOUT_GRID[m.layout];
  $('mf-layout').textContent = m.layout === 0 ? '单码' : `${rows}×${cols}（${rows * cols} 码）`;
  $('mf-fps').textContent = `${m.fps} fps`;
  $('mf-est').textContent = fmtDuration(m.estSeconds);
}

function fmtDuration(s: number): string {
  const sec = Math.max(0, Math.round(s));
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${Math.floor(sec / 3600)} 时 ${Math.floor((sec % 3600) / 60)} 分`;
}

// 速率格式化：B/s → KB/s → MB/s
function fmtRate(bps: number): string {
  if (bps >= 1024 * 1024) return `${(bps / 1024 / 1024).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function showStreamHeader(h: FrameHeader) {
  $('progress-wrap').style.display = 'block';
  $('frame-label').textContent = '';
  setStatus('正在接收…');
  // 块网格：真实 K 块，三色状态，点击气泡
  const grid = $('block-grid');
  grid.innerHTML = '';
  const tip = $('blk-tip') as HTMLElement;
  for (let i = 0; i < h.k; i++) {
    const d = document.createElement('div');
    d.className = 'blk';
    d.dataset.idx = String(i);
    d.addEventListener('click', (e) => {
      tip.textContent = `块 #${i}${stateLabel(d.className)}`;
      tip.style.display = 'block';
      tip.style.left = `${e.clientX + 8}px`;
      tip.style.top = `${e.clientY - 30}px`;
    });
    grid.appendChild(d);
  }
  // 点击其他区域隐藏气泡
  grid.onmouseleave = () => {
    tip.style.display = 'none';
  };
}

function stateLabel(cls: string): string {
  if (cls.includes('solved')) return ' · 已解出 ✅';
  if (cls.includes('pending')) return ' · 收到未解出 ⏳';
  return ' · 未收到';
}

// 时间线只表示近期帧的丢失情况。喷泉帧流没有固定的末帧。
function renderFrameTimeline(dec: LTDecoder, seq: number) {
  const timeline = $('frame-timeline');
  const count = 60;
  const first = Math.max(0, seq - count + 1);
  const seen = dec.receivedSeqs();
  const cells = document.createDocumentFragment();
  for (let n = first; n <= seq; n++) {
    const cell = document.createElement('div');
    cell.className = seen.has(n) ? 'ft got' : 'ft';
    cell.title = `帧 #${n}`;
    cell.onclick = () => {
      $('frame-label').textContent = cell.title;
    };
    cells.appendChild(cell);
  }
  timeline.replaceChildren(cells);
}

function updateProgress(dec: LTDecoder, seq: number) {
  const elapsed = (performance.now() - startTime) / 1000;
  const rate = elapsed > 1 ? ` · ${fmtRate((dec.framesNew * dec.blockLen) / elapsed)}` : '';
  $('progress-stats').textContent =
    `已解块 ${dec.solvedCount}/${dec.k} · 有效帧 ${dec.framesNew} · 重复 ${dec.framesDup} · ${elapsed.toFixed(0)}s${rate}`;
  updateFpsHint(dec);
  renderFrameTimeline(dec, seq);
  // 块网格：真实 K 块逐块三色（灰=未收 橙=收到未解出 绿=已解出）
  const grid = $('block-grid');
  const cells = grid.children;
  for (let i = 0; i < cells.length; i++) {
    const st = dec.blockState(i);
    const cls = st === 2 ? 'blk solved' : st === 1 ? 'blk pending' : 'blk';
    if (cells[i]!.className !== cls) cells[i]!.className = cls;
  }
}

// 码率检测：总平均速度 = 有效新帧数 / 总耗时（实时速度波动大，用平均更稳）
function updateFpsHint(dec: LTDecoder) {
  const hint = $('fps-hint');
  const elapsed = (performance.now() - startTime) / 1000;
  if (!manifest?.fps || dec.framesNew < 5 || elapsed < 1) {
    hint.style.display = 'none';
    return;
  }
  const avgFps = dec.framesNew / elapsed / codesPerScreen(manifest.layout);
  const sendFps = manifest.fps;
  if (sendFps > 0 && avgFps < sendFps * 0.7) {
    const recommended = Math.max(1, Math.floor(avgFps * 0.8));
    hint.textContent = `⚠️ 平均解码 ${avgFps.toFixed(1)} fps < 发送 ${sendFps} fps —— 建议发送端降到 ${recommended} fps`;
    hint.style.display = 'block';
  } else if (sendFps > 0) {
    hint.textContent = `平均解码 ${avgFps.toFixed(1)} fps · 发送 ${sendFps} fps · 匹配 ✓`;
    hint.style.display = 'block';
  }
}

function showResult(name: string, type: string, bytes: Uint8Array, verified: boolean) {
  $('verified').hidden = !verified;
  $('result').style.display = 'block';
  $('file-meta').textContent = `${safeFileName(name)} · ${fmtSize(bytes.length)} · ${type}`;
  const textPreview = $('text-preview') as HTMLElement;
  const img = $('media-preview') as HTMLImageElement;
  const vid = $('media-video') as HTMLVideoElement;
  const copyBtn = $('copy-btn') as HTMLButtonElement;
  textPreview.style.display = 'none';
  img.style.display = 'none';
  vid.style.display = 'none';
  copyBtn.style.display = 'none';

  const mime = type.split(';')[0]!.toLowerCase();
  const blob = new Blob([bytes as BlobPart], { type });
  const url = URL.createObjectURL(blob);

  if (mime.startsWith('text/') || mime.includes('javascript') || mime === 'application/json') {
    if (bytes.length < 64 * 1024) {
      textPreview.textContent = new TextDecoder().decode(bytes);
      textPreview.style.display = 'block';
      copyBtn.style.display = 'inline-block';
      copyBtn.onclick = () => navigator.clipboard.writeText(textPreview.textContent!);
    }
  } else if (mime.startsWith('image/')) {
    img.src = url;
    img.style.display = 'block';
  } else if (mime.startsWith('video/')) {
    vid.src = url;
    vid.style.display = 'block';
  } else if (mime.startsWith('audio/')) {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = url;
    audio.style.cssText = 'width:100%;margin-bottom:10px';
    $('result').insertBefore(audio, $('file-meta'));
  }

  const saveBtn = $('save-btn') as HTMLButtonElement;
  const shareBtn = $('share-btn') as HTMLButtonElement;
  saveBtn.onclick = () => {
    const a = document.createElement('a');
    a.href = url;
    a.download = safeFileName(name);
    a.click();
  };
  // Web Share API：移动端直接分享到微信/QQ等
  if (navigator.share) {
    shareBtn.style.display = 'inline-block';
    shareBtn.onclick = async () => {
      try {
        const file = new File([bytes as BlobPart], safeFileName(name), { type });
        await navigator.share({ files: [file] });
      } catch {
        // 用户取消或分享失败，静默
      }
    };
  } else {
    shareBtn.style.display = 'none';
  }

  addFileToList({ name, type, bytes, time: Date.now() });
}

function addFileToList(f: { name: string; type: string; bytes: Uint8Array; time: number }) {
  const list = $('file-list');
  $('file-list-wrap').style.display = 'block';
  const item = document.createElement('div');
  item.className = 'file-item';
  const safe = safeFileName(f.name);
  const mime = f.type.split(';')[0]!.toLowerCase();
  const icon = mime.startsWith('image/')
    ? '🖼'
    : mime.startsWith('video/')
      ? '🎬'
      : mime.startsWith('text/')
        ? '📄'
        : mime.startsWith('audio/')
          ? '🎵'
          : '📦';
  const time = new Date(f.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  item.innerHTML = `
    <span class="fname">${icon} ${safe}</span>
    <span class="fmeta">${fmtSize(f.bytes.length)} · ${time}</span>
    <button>💾</button>
  `;
  item.querySelector('button')!.onclick = () => {
    const blob = new Blob([f.bytes as BlobPart], { type: f.type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = safe;
    a.click();
  };
  list.prepend(item);
}

startButton.addEventListener('click', startCamera);
