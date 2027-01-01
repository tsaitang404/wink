import { codesPerScreen, type Layout } from '../../shared/manifest.ts';
import { LTEncoder } from '../../shared/fountain.ts';
import { fnv1a, HEADER_LEN, packFrame } from '../../shared/protocol.ts';
import { qrCapacity } from '../../shared/qr-capacity.ts';

// 一次播放固定一套编码参数。编码器已经拷贝了容器，帧头只保留长度和一次计算的校验值。
export class FrameStream {
  readonly encoder: LTEncoder;
  private readonly totalLen: number;
  readonly count: number;

  constructor(
    container: Uint8Array,
    readonly qrVersion: number,
    sessionId: number,
    readonly layout: Layout = 0,
    private readonly payloadFnv = fnv1a(container),
  ) {
    const blockLen = qrCapacity(qrVersion) - HEADER_LEN;
    this.encoder = new LTEncoder(container, blockLen, sessionId);
    this.totalLen = container.length;
    this.count = codesPerScreen(layout);
  }

  frame(seq: number): Uint8Array {
    const { k, blockLen, sessionId } = this.encoder;
    return packFrame(
      { sessionId, seq, k, blockLen, totalLen: this.totalLen, payloadFnv: this.payloadFnv },
      this.encoder.encode(seq),
    );
  }
}
