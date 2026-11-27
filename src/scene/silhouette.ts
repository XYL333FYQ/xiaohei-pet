import type { HitboxRect } from '../types/protocol';

// WebGL returns RGBA bottom row first. Merge vertically identical spans to keep IPC small.
export function opaqueHitboxes(rgba: Uint8Array, width: number, height: number): HitboxRect[] {
  const boxes: HitboxRect[] = [];
  let previous = new Map<number, HitboxRect>();
  for (let y = 0; y < height; y++) {
    const row = (height - 1 - y) * width * 4 + 3;
    const current = new Map<number, HitboxRect>();
    let x = 0;
    while (x < width) {
      if (rgba[row + x * 4] < 16) { x++; continue; }
      const start = x++;
      while (x < width && rgba[row + x * 4] >= 16) x++;
      const w = x - start;
      let box = previous.get(start);
      if (box && box.w === w) box.h++;
      else {
        box = { id: 'pet', x: start, y, w, h: 1 };
        boxes.push(box);
      }
      current.set(start, box);
    }
    previous = current;
  }
  return boxes;
}

/** Native uses a pixel ratio of one, so each drawing-buffer pixel maps to one logical pixel. */
export class SilhouetteReader {
  private buffer: WebGLBuffer | null = null;
  private fence: WebGLSync | null = null;
  private pixels = new Uint8Array(0);
  private nextRead = 0;

  constructor(private readonly gl: WebGL2RenderingContext) {}

  reset(): void {
    if (this.fence) this.gl.deleteSync(this.fence);
    this.fence = null;
    this.nextRead = 0;
  }

  read(now: number): HitboxRect[] | null {
    const gl = this.gl;
    if (gl.isContextLost()) {
      this.dispose();
      return null;
    }
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (!width || !height) return null;
    let result: HitboxRect[] | null = null;
    if (this.fence) {
      const status = gl.clientWaitSync(this.fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return null;
      gl.deleteSync(this.fence);
      this.fence = null;
      if (status !== gl.WAIT_FAILED && this.pixels.length === width * height * 4) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.pixels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        result = opaqueHitboxes(this.pixels, width, height);
      }
    }
    if (now >= this.nextRead) {
      this.nextRead = now + 66;
      this.buffer ??= gl.createBuffer();
      if (!this.buffer) return result;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.buffer);
      const size = width * height * 4;
      if (this.pixels.length !== size) {
        this.pixels = new Uint8Array(size);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
      }
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.flush();
    }
    return result;
  }

  dispose(): void {
    this.reset();
    if (this.buffer) this.gl.deleteBuffer(this.buffer);
    this.buffer = null;
    this.pixels = new Uint8Array(0);
  }
}
