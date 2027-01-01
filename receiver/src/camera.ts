// 只监测摄像头是否还在送画面，扫码结果、帧号和二维码内容都不参与判定。
const STALL_MS = 5000;

export function watchCamera(
  video: HTMLVideoElement,
  stream: MediaStream,
  signal: AbortSignal,
  interrupt: () => void,
) {
  const tracks = stream.getVideoTracks();
  const ended = () => !stream.active || !tracks.some((track) => track.readyState === 'live');
  if (ended()) return interrupt();

  for (const track of tracks) track.addEventListener('ended', interrupt, { signal });
  stream.addEventListener('inactive', interrupt, { signal });
  video.addEventListener('ended', interrupt, { signal });
  video.addEventListener('error', interrupt, { signal });

  // 一些 WebView 在相机断开后仍保留最后一帧，readyState 也可能保持不变。
  let lastFrame = performance.now();
  let lastTime = video.currentTime;
  let frameId: number | undefined;
  const recordFrame = () => {
    if (tracks.some((track) => !track.muted)) lastFrame = performance.now();
  };
  const noteFrame = () => {
    if (signal.aborted) return;
    recordFrame();
    frameId = video.requestVideoFrameCallback(noteFrame);
  };
  if (typeof video.requestVideoFrameCallback === 'function') noteFrame();
  document.addEventListener(
    'visibilitychange',
    () => {
      lastFrame = performance.now();
    },
    { signal },
  );

  const timer = window.setInterval(() => {
    if (ended()) return interrupt();
    if (document.hidden) return;
    if (frameId === undefined && video.currentTime !== lastTime) {
      lastTime = video.currentTime;
      recordFrame();
    }
    if (performance.now() - lastFrame >= STALL_MS) interrupt();
  }, 1000);
  signal.addEventListener('abort', () => {
    clearInterval(timer);
    if (frameId !== undefined) video.cancelVideoFrameCallback(frameId);
  });
}
