import { ensureGray, type Gray } from './image';
import type { Profiler } from './profiler';

/**
 * Frame → grayscale at processing resolution.
 *
 * Three strategies so the profiler can compare them on your machine:
 *  - 'cpu'        : 2D canvas with willReadFrequently (software canvas; drawImage scales on CPU)
 *  - 'gpu'        : 2D canvas without it (GPU drawImage, then a readback in getImageData). The default:
 *                   on 1080p camera input it measured 2.8 ms vs 7.1 ms for 'cpu' (a WebGL shader that
 *                   packs grey pixels was also tried: 4 ms, its readback stalls on the video upload; and
 *                   createImageBitmap with resize: 4.1 ms, reading the bitmap back costs more than it saves)
 *  - 'videoframe' : WebCodecs VideoFrame.copyTo — for NV12/I420 camera frames the Y plane *is*
 *                   grayscale, so no colour conversion; downscale is an integer box filter.
 */
export type CaptureMode = 'cpu' | 'gpu' | 'videoframe';

export class CanvasCapture {
  private canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D;
  private gray: Gray | null = null;
  /** The colour frame read on the last grab (processing size), for anything else that needs colour. */
  lastRGBA: ImageData | null = null;

  constructor(readonly mode: 'cpu' | 'gpu') {
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: mode === 'cpu', alpha: false })!;
  }

  grab(src: CanvasImageSource, w: number, h: number, prof: Profiler): Gray {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    prof.start('draw');
    this.ctx.drawImage(src, 0, 0, w, h);
    prof.end();
    prof.start('read');
    const id = (this.lastRGBA = this.ctx.getImageData(0, 0, w, h));
    prof.end();
    prof.start('gray');
    const g = (this.gray = ensureGray(this.gray, w, h));
    const px = new Uint32Array(id.data.buffer);
    const d = g.data;
    for (let i = 0, n = w * h; i < n; i++) {
      const p = px[i];
      d[i] = (77 * (p & 255) + 150 * ((p >>> 8) & 255) + 29 * ((p >>> 16) & 255)) >> 8;
    }
    prof.end();
    return g;
  }
}

export class VideoFrameCapture {
  private buf = new Uint8Array(0);
  private gray: Gray | null = null;
  lastFormat = '';
  static supported(): boolean {
    return typeof VideoFrame !== 'undefined';
  }

  /** Returns null if unsupported for this frame (caller falls back to canvas). */
  async grab(video: HTMLVideoElement, targetW: number, prof: Profiler): Promise<Gray | null> {
    let vf: VideoFrame;
    prof.start('vf-create');
    try {
      vf = new VideoFrame(video);
    } catch {
      prof.end();
      return null;
    }
    prof.end();
    try {
      const fmt = vf.format;
      this.lastFormat = fmt ?? 'null';
      if (!fmt) return null;
      const rect = vf.visibleRect!;
      const W = rect.width, H = rect.height;
      const size = vf.allocationSize();
      if (this.buf.length < size) this.buf = new Uint8Array(size);
      prof.start('vf-copy');
      const layout = await vf.copyTo(this.buf);
      prof.end();
      const f = targetW > 0 ? Math.max(1, Math.round(W / targetW)) : 1;
      const ow = Math.floor(W / f), oh = Math.floor(H / f);
      const g = (this.gray = ensureGray(this.gray, ow, oh));
      const d = g.data, b = this.buf;
      prof.start('vf-gray');
      const isYuv = fmt.startsWith('I4') || fmt.startsWith('NV12');
      const isRgb = fmt === 'RGBA' || fmt === 'RGBX' || fmt === 'BGRA' || fmt === 'BGRX';
      if (isYuv) {
        const off = layout[0].offset, stride = layout[0].stride;
        if (f === 1) {
          for (let y = 0; y < oh; y++) d.set(b.subarray(off + y * stride, off + y * stride + ow), y * ow);
        } else {
          const ff = f * f;
          for (let y = 0; y < oh; y++)
            for (let x = 0; x < ow; x++) {
              let s = 0;
              for (let j = 0; j < f; j++) {
                const r = off + (y * f + j) * stride + x * f;
                for (let i = 0; i < f; i++) s += b[r + i];
              }
              d[y * ow + x] = s / ff;
            }
        }
      } else if (isRgb) {
        const off = layout[0].offset, stride = layout[0].stride;
        const rI = fmt.startsWith('RGB') ? 0 : 2, bI = 2 - rI;
        for (let y = 0; y < oh; y++)
          for (let x = 0; x < ow; x++) {
            const p = off + y * f * stride + x * f * 4;
            d[y * ow + x] = (77 * b[p + rI] + 150 * b[p + 1] + 29 * b[p + bI]) >> 8;
          }
      } else {
        prof.end();
        return null;
      }
      prof.end();
      return g;
    } finally {
      vf.close();
    }
  }
}


