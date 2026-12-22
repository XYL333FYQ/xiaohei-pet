import * as THREE from 'three';
import type { HitboxRect } from '../types/protocol';

export const ACTIVE_SILHOUETTE_INTERVAL_MS = 66;
export const IDLE_SILHOUETTE_INTERVAL_MS = 333;

export function computeSilhouetteIntervalMs(idleLowRate: boolean): number {
  return idleLowRate ? IDLE_SILHOUETTE_INTERVAL_MS : ACTIVE_SILHOUETTE_INTERVAL_MS;
}

export function computeSilhouetteTargetSize(
  logicalWidth: number,
  logicalHeight: number,
  scale = 0.25
): { width: number; height: number } {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 0.25;
  const safeW = Number.isFinite(logicalWidth) && logicalWidth > 0 ? logicalWidth : 1;
  const safeH = Number.isFinite(logicalHeight) && logicalHeight > 0 ? logicalHeight : 1;
  return {
    width: Math.max(1, Math.round(safeW * safeScale)),
    height: Math.max(1, Math.round(safeH * safeScale)),
  };
}

// WebGL 返回的 RGBA 像素自底向上排列，按行合并连续不透明像素段及纵向同宽矩形以控制 IPC 体积。
export function opaqueHitboxes(
  rgba: Uint8Array,
  width: number,
  height: number,
  logicalWidth = width,
  logicalHeight = height
): HitboxRect[] {
  const boxes: HitboxRect[] = [];
  let previous = new Map<number, HitboxRect>();
  for (let y = 0; y < height; y++) {
    const row = (height - 1 - y) * width * 4 + 3;
    const current = new Map<number, HitboxRect>();
    let x = 0;
    while (x < width) {
      if (rgba[row + x * 4] < 16) {
        x++;
        continue;
      }
      const start = x++;
      while (x < width && rgba[row + x * 4] >= 16) x++;
      const w = x - start;
      let box = previous.get(start);
      if (box && box.w === w) {
        box.h++;
      } else {
        box = { id: 'pet', x: start, y, w, h: 1 };
        boxes.push(box);
      }
      current.set(start, box);
    }
    previous = current;
  }

  if (
    !Number.isFinite(logicalWidth) ||
    !Number.isFinite(logicalHeight) ||
    logicalWidth <= 0 ||
    logicalHeight <= 0 ||
    (logicalWidth === width && logicalHeight === height)
  ) {
    return boxes;
  }

  const scaleX = logicalWidth / width;
  const scaleY = logicalHeight / height;
  const mapped: HitboxRect[] = [];
  for (const box of boxes) {
    const x = Math.max(0, Math.floor(box.x * scaleX));
    const y = Math.max(0, Math.floor(box.y * scaleY));
    const x2 = Math.min(logicalWidth, Math.ceil((box.x + box.w) * scaleX));
    const y2 = Math.min(logicalHeight, Math.ceil((box.y + box.h) * scaleY));
    const w = x2 - x;
    const h = y2 - y;
    if (w > 0 && h > 0) {
      mapped.push({ id: box.id, x, y, w, h });
    }
  }
  return mapped;
}

export function computeHitboxFromPixels(
  boxes: readonly HitboxRect[],
  id = 'pet'
): HitboxRect | null {
  if (!boxes.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const box of boxes) {
    if (box.w <= 0 || box.h <= 0) continue;
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { id, x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * 独立低分辨率离屏剪影采样器：主画布保留高分屏抗锯齿与 DPR，
 * 离屏目标按约 1/4 尺寸渲染后通过 WebGL2 PBO 异步回读，并等比映射回逻辑像素坐标。
 */
export class SilhouetteReader {
  private readonly gl: WebGL2RenderingContext;
  private readonly tmpColor = new THREE.Color();
  private renderTarget: THREE.WebGLRenderTarget | null = null;
  private buffer: WebGLBuffer | null = null;
  private fence: WebGLSync | null = null;
  private pixels = new Uint8Array(0);
  private lastIssueTime = Number.NEGATIVE_INFINITY;
  private pendingWidth = 0;
  private pendingHeight = 0;
  private pendingLogicalWidth = 0;
  private pendingLogicalHeight = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scale = 0.25
  ) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
  }

  reset(): void {
    if (this.fence) {
      this.gl.deleteSync(this.fence);
    }
    this.fence = null;
    this.lastIssueTime = Number.NEGATIVE_INFINITY;
    this.pendingWidth = 0;
    this.pendingHeight = 0;
    this.pendingLogicalWidth = 0;
    this.pendingLogicalHeight = 0;
  }

  /**
   * WebGL 上下文丢了（显卡驱动重启、睡眠唤醒）：旧的缓冲和离屏目标都作废。
   * 不丢掉的话，恢复后会一直往作废的缓冲里读，点得到的范围就停在旧轮廓上。
   */
  contextLost(): void {
    this.reset();
    this.renderTarget?.dispose();
    this.renderTarget = null;
    this.buffer = null;
    this.pixels = new Uint8Array(0);
  }

  private ensureRenderTarget(width: number, height: number): THREE.WebGLRenderTarget {
    if (
      this.renderTarget &&
      this.renderTarget.width === width &&
      this.renderTarget.height === height
    ) {
      return this.renderTarget;
    }
    this.renderTarget?.dispose();
    this.renderTarget = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    });
    return this.renderTarget;
  }

  read(
    now: number,
    scene: THREE.Scene,
    camera: THREE.Camera,
    logicalWidth: number,
    logicalHeight: number,
    idleLowRate = false,
    hiddenObjects: readonly THREE.Object3D[] = [],
    /**
     * 调用方刚用同一场景、同一相机渲染完主画布（世界矩阵都是新的）时传 true：
     * 离屏剪影这一遍就不再让 renderer 把整个场景的世界矩阵重算一遍。
     */
    matricesFresh = false
  ): HitboxRect[] | null {
    const gl = this.gl;
    if (gl.isContextLost()) {
      this.contextLost();
      return null;
    }

    let result: HitboxRect[] | null = null;
    if (this.fence) {
      const status = gl.clientWaitSync(this.fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) {
        return null;
      }
      gl.deleteSync(this.fence);
      this.fence = null;
      const expectedBytes = this.pendingWidth * this.pendingHeight * 4;
      if (
        status !== gl.WAIT_FAILED &&
        expectedBytes > 0 &&
        this.pixels.length === expectedBytes &&
        this.buffer
      ) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.pixels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        result = opaqueHitboxes(
          this.pixels,
          this.pendingWidth,
          this.pendingHeight,
          this.pendingLogicalWidth,
          this.pendingLogicalHeight
        );
      }
    }

    const interval = computeSilhouetteIntervalMs(idleLowRate);
    if (now - this.lastIssueTime < interval) {
      return result;
    }

    const safeLogicalW = Number.isFinite(logicalWidth) && logicalWidth > 0 ? Math.round(logicalWidth) : 1;
    const safeLogicalH = Number.isFinite(logicalHeight) && logicalHeight > 0 ? Math.round(logicalHeight) : 1;
    const { width: rtWidth, height: rtHeight } = computeSilhouetteTargetSize(
      safeLogicalW,
      safeLogicalH,
      this.scale
    );

    const target = this.ensureRenderTarget(rtWidth, rtHeight);
    const prevTarget = this.renderer.getRenderTarget();
    const prevAutoClear = this.renderer.autoClear;
    const prevClearColor = this.renderer.getClearColor(this.tmpColor);
    const prevClearAlpha = this.renderer.getClearAlpha();

    const prevVisibility = hiddenObjects.map((obj) => obj.visible);
    const prevSceneAutoUpdate = scene.matrixWorldAutoUpdate;
    const prevCameraAutoUpdate = camera.matrixWorldAutoUpdate;
    try {
      if (matricesFresh) {
        scene.matrixWorldAutoUpdate = false;
        camera.matrixWorldAutoUpdate = false;
      }
      for (const obj of hiddenObjects) {
        obj.visible = false;
      }
      this.renderer.setRenderTarget(target);
      this.renderer.autoClear = true;
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.clear(true, true, false);
      this.renderer.render(scene, camera);

      const drawFbo = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      if (drawFbo) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
        this.buffer ??= gl.createBuffer();
        if (this.buffer) {
          const size = rtWidth * rtHeight * 4;
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.buffer);
          if (this.pixels.length !== size) {
            this.pixels = new Uint8Array(size);
            gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
          }
          gl.readPixels(0, 0, rtWidth, rtHeight, gl.RGBA, gl.UNSIGNED_BYTE, 0);
          this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          gl.flush();
          this.pendingWidth = rtWidth;
          this.pendingHeight = rtHeight;
          this.pendingLogicalWidth = safeLogicalW;
          this.pendingLogicalHeight = safeLogicalH;
        }
      }
      this.lastIssueTime = now;
    } finally {
      scene.matrixWorldAutoUpdate = prevSceneAutoUpdate;
      camera.matrixWorldAutoUpdate = prevCameraAutoUpdate;
      for (let i = 0; i < hiddenObjects.length; i++) {
        hiddenObjects[i].visible = prevVisibility[i];
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.renderer.setRenderTarget(prevTarget);
      this.renderer.autoClear = prevAutoClear;
      this.renderer.setClearColor(prevClearColor, prevClearAlpha);
    }

    return result;
  }

  dispose(): void {
    this.reset();
    if (this.renderTarget) {
      this.renderTarget.dispose();
      this.renderTarget = null;
    }
    if (this.buffer) {
      this.gl.deleteBuffer(this.buffer);
      this.buffer = null;
    }
    this.pixels = new Uint8Array(0);
  }
}
