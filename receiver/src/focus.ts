// 点击坐标先从 object-fit: cover 的预览框还原到完整视频，再按相机坐标系换算。
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type FocusOptions = MediaTrackConstraintSet & { focusMode: string; pointsOfInterest?: Point[] };

export function focusPoint(
  tap: Point,
  box: Size,
  video: Size,
  sensorAspect?: number,
  angle = 0,
): Point {
  const boxAspect = box.width / box.height;
  const videoAspect = video.width / video.height;
  let x = 0.5 + (tap.x - 0.5) * Math.min(1, boxAspect / videoAspect);
  let y = 0.5 + (tap.y - 0.5) * Math.min(1, videoAspect / boxAspect);
  if (!sensorAspect) return { x, y };

  // Android Chromium 的常见后摄将点直接交给横向传感器。竖屏时视频已经旋转，
  // 例如 4:3 传感器中心裁剪为 16:9，再旋转为 720×1280 的视频。
  const portrait = video.height > video.width;
  if (portrait) [x, y] = [y, 1 - x];
  if (angle === 180 || angle === 270 || angle === -90) [x, y] = [1 - x, 1 - y];
  const aspect = portrait ? video.height / video.width : video.width / video.height;
  return {
    x: 0.5 + (x - 0.5) * Math.min(1, aspect / sensorAspect),
    y: 0.5 + (y - 0.5) * Math.min(1, sensorAspect / aspect),
  };
}

function capabilities(track: MediaStreamTrack) {
  try {
    const caps = track.getCapabilities() as MediaTrackCapabilities & { focusMode?: string[] };
    const settings = track.getSettings() as MediaTrackSettings & { focusMode?: string };
    const modes = caps.focusMode ?? [];
    const mode = modes.includes('continuous') ? 'continuous' : 'single-shot';
    if (!modes.includes(mode) || typeof track.applyConstraints !== 'function') return;
    const supported = navigator.mediaDevices.getSupportedConstraints?.() as
      (MediaTrackSupportedConstraints & { pointsOfInterest?: boolean }) | undefined;
    const width = caps.width?.max;
    const height = caps.height?.max;
    // Via 等 WebView 可以改写 UA，丢失 Android 和 Chrome 标记。
    const androidChromium =
      /Android.*Chrom(e|ium)\//.test(navigator.userAgent) ||
      (navigator.vendor === 'Google Inc.' &&
        /^Linux (?:arm|aarch)/i.test(navigator.platform) &&
        navigator.maxTouchPoints > 0);
    const sensorAspect =
      settings.facingMode === 'environment' && androidChromium && width && height && width > height
        ? width / height
        : undefined;
    return {
      mode,
      current: settings.focusMode,
      sensorAspect,
      points: !!supported?.pointsOfInterest,
    };
  } catch {
    // 部分 WebView 暴露了接口但调用会抛错，扫码仍可继续。
    return;
  }
}

const HINT_AFTER_MS = 3000;

export function enableTapFocus(
  video: HTMLVideoElement,
  track: MediaStreamTrack | undefined,
  signal: AbortSignal,
) {
  if (!track || signal.aborted) return;
  const caps = capabilities(track);
  if (!caps) return;
  const button = document.getElementById('viewfinder') as HTMLButtonElement;
  const ring = document.getElementById('focus-ring')!;
  const hint = document.getElementById('focus-hint')!;
  let usePoint = caps.points;
  let lastSeen = performance.now();
  let hideRing: number | undefined;
  let pending: FocusOptions | undefined;
  let busy = false;

  function reset() {
    pending = undefined;
    clearTimeout(hideRing);
    ring.hidden = hint.hidden = button.disabled = true;
    button.setAttribute('aria-label', '相机画面');
  }

  function setMode() {
    button.setAttribute('aria-label', usePoint ? '点击画面指定对焦位置' : '点击画面重新自动对焦');
    hint.textContent = usePoint ? '画面模糊？点击二维码位置对焦' : '画面模糊？点击画面重新自动对焦';
  }

  // 与扫码循环独立。快速连点只排队最后一次，旧会话返回后不能改动新会话。
  async function request(options: FocusOptions) {
    pending = options;
    if (busy) return;
    busy = true;
    while (pending && !signal.aborted && track?.readyState === 'live') {
      const next: FocusOptions = pending;
      pending = undefined;
      try {
        await track.applyConstraints({ advanced: [next] });
      } catch {
        if (signal.aborted) return;
        if (!next.pointsOfInterest) {
          reset();
          return;
        }
        // 浏览器认识 pointsOfInterest 不代表当前镜头支持它。
        usePoint = false;
        ring.hidden = true;
        setMode();
        pending = { focusMode: next.focusMode };
      }
    }
    busy = false;
  }

  setMode();
  button.disabled = false;
  signal.addEventListener('abort', reset, { once: true });
  if (caps.mode === 'continuous' && caps.current !== 'continuous') {
    void request({ focusMode: caps.mode });
  }

  button.addEventListener(
    'click',
    (event) => {
      if (button.disabled || track.readyState !== 'live') return;
      const box = button.getBoundingClientRect();
      if (!box.width || !box.height || !video.videoWidth || !video.videoHeight) return;
      const options: FocusOptions = { focusMode: caps.mode };
      if (usePoint) {
        const unit = (v: number) => Math.min(1, Math.max(0, v));
        const tap =
          event.detail === 0
            ? { x: 0.5, y: 0.5 }
            : {
                x: unit((event.clientX - box.left) / box.width),
                y: unit((event.clientY - box.top) / box.height),
              };
        options.pointsOfInterest = [
          focusPoint(
            tap,
            box,
            { width: video.videoWidth, height: video.videoHeight },
            caps.sensorAspect,
            screen.orientation?.angle,
          ),
        ];
        ring.style.left = 100 * tap.x + '%';
        ring.style.top = 100 * tap.y + '%';
        ring.hidden = false;
        clearTimeout(hideRing);
        hideRing = window.setTimeout(() => {
          ring.hidden = true;
        }, 900);
      }
      lastSeen = performance.now();
      hint.hidden = true;
      void request(options);
    },
    { signal },
  );

  return (found: boolean) => {
    if (signal.aborted || button.disabled) return;
    const now = performance.now();
    if (found) lastSeen = now;
    hint.hidden = now - lastSeen < HINT_AFTER_MS;
  };
}
