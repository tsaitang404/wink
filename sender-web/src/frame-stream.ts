import { LTEncoder } from '../../shared/fountain.ts';
import { fnv1a, HEADER_LEN, packFrame } from '../../shared/protocol.ts';
import { qrCapacity } from '../../shared/qr-capacity.ts';

// 一次播放固定一套编码参数。编码器已经拷贝了容器，帧头只保留长度和一次计算的校验值。
export class FrameStream {
  readonly encoder: LTEncoder;
  private readonly totalLen: number;
  private readonly payloadFnv: number;

  constructor(
    container: Uint8Array,
    readonly qrVersion: number,
    sessionId: number,
  ) {
    const blockLen = qrCapacity(qrVersion) - HEADER_LEN;
    this.encoder = new LTEncoder(container, blockLen, sessionId);
    this.totalLen = container.length;
    this.payloadFnv = fnv1a(container);
  }

  frame(seq: number): Uint8Array {
    const { k, blockLen, sessionId } = this.encoder;
    return packFrame(
      { sessionId, seq, k, blockLen, totalLen: this.totalLen, payloadFnv: this.payloadFnv },
      this.encoder.encode(seq),
    );
  }
}
