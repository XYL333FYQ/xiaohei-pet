import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_SILHOUETTE_INTERVAL_MS,
  IDLE_SILHOUETTE_INTERVAL_MS,
  SilhouetteReader,
  computeSilhouetteIntervalMs,
  computeSilhouetteTargetSize,
  opaqueHitboxes,
} from '../src/scene/silhouette';

describe('silhouette offscreen sampling & coordinate mapping', () => {
  it('keeps transparent gaps click-through and uses top-left logical coordinates', () => {
    const rgba = new Uint8Array(5 * 3 * 4);
    const alphaRows = [
      [0, 255, 2, 0, 0],
      [16, 20, 0, 127, 0],
      [255, 255, 0, 127, 0],
    ];
    alphaRows.flat().forEach((alpha, i) => {
      rgba[i * 4 + 3] = alpha;
    });
    expect(opaqueHitboxes(rgba, 5, 3)).toEqual([
      { id: 'pet', x: 0, y: 0, w: 2, h: 2 },
      { id: 'pet', x: 3, y: 0, w: 1, h: 2 },
      { id: 'pet', x: 1, y: 2, w: 1, h: 1 },
    ]);
  });

  it('scales low-resolution 90x110 silhouette hitboxes proportionally back to 360x440 logical pixels', () => {
    expect(computeSilhouetteTargetSize(360, 440, 0.25)).toEqual({ width: 90, height: 110 });
    expect(computeSilhouetteIntervalMs(false)).toBe(ACTIVE_SILHOUETTE_INTERVAL_MS);
    expect(computeSilhouetteIntervalMs(true)).toBe(IDLE_SILHOUETTE_INTERVAL_MS);
    expect(IDLE_SILHOUETTE_INTERVAL_MS).toBeGreaterThanOrEqual(250);
    expect(IDLE_SILHOUETTE_INTERVAL_MS).toBeLessThanOrEqual(500);

    const width = 90;
    const height = 110;
    const rgba = new Uint8Array(width * height * 4);
    // 在底部区域 (WebGL row 10 => 逻辑低分辨率 y = 99) 放置一个 2x2 的不透明色块 (x=10..11, y=98..99)
    for (const lowY of [98, 99]) {
      const glRow = height - 1 - lowY;
      for (const lowX of [10, 11]) {
        rgba[(glRow * width + lowX) * 4 + 3] = 255;
      }
    }

    const mapped = opaqueHitboxes(rgba, width, height, 360, 440);
    expect(mapped).toEqual([{ id: 'pet', x: 40, y: 392, w: 8, h: 8 }]);
  });

  it('renders into a low-res offscreen target, restores renderer state, and throttles idle reads', () => {
    const syncToken = { id: 1 } as unknown as WebGLSync;
    const pbo = { id: 2 } as unknown as WebGLBuffer;
    const fbo = { id: 3 } as unknown as WebGLFramebuffer;
    let currentTarget: THREE.WebGLRenderTarget | null = null;
    let clearAlpha = 0.5;
    const clearColor = new THREE.Color(0x112233);

    const gl = {
      PIXEL_PACK_BUFFER: 0x88eb,
      STREAM_READ: 0x88e2,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      TIMEOUT_EXPIRED: 0x911b,
      WAIT_FAILED: 0x911d,
      ALREADY_SIGNALED: 0x911a,
      DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
      READ_FRAMEBUFFER: 0x8ca8,
      isContextLost: vi.fn(() => false),
      createBuffer: vi.fn(() => pbo),
      deleteBuffer: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getParameter: vi.fn(() => fbo),
      bindFramebuffer: vi.fn(),
      readPixels: vi.fn(),
      fenceSync: vi.fn(() => syncToken),
      clientWaitSync: vi.fn(() => 0x911a),
      deleteSync: vi.fn(),
      flush: vi.fn(),
      getBufferSubData: vi.fn((_target: number, _offset: number, dst: Uint8Array) => {
        dst.fill(0);
        // 写入 90x110 离屏坐标系顶部左上角 (x=0, y=0 => glRow=109) 1 像素
        dst[109 * 90 * 4 + 3] = 200;
      }),
    } as unknown as WebGL2RenderingContext;

    const renderer = {
      autoClear: false,
      getContext: () => gl,
      getRenderTarget: vi.fn(() => currentTarget),
      setRenderTarget: vi.fn((target: THREE.WebGLRenderTarget | null) => {
        currentTarget = target;
      }),
      getClearColor: vi.fn((out: THREE.Color) => out.copy(clearColor)),
      getClearAlpha: vi.fn(() => clearAlpha),
      setClearColor: vi.fn((c: THREE.ColorRepresentation, a?: number) => {
        clearColor.set(c);
        if (a !== undefined) clearAlpha = a;
      }),
      clear: vi.fn(),
      render: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const reader = new SilhouetteReader(renderer, 0.25);

    // 第 1 帧发起离屏渲染与异步 readPixels，尚未取回结果
    expect(reader.read(100, scene, camera, 360, 440, false)).toBeNull();
    expect(renderer.render).toHaveBeenCalledTimes(1);
    const createdTarget = (renderer.setRenderTarget as ReturnType<typeof vi.fn>).mock.calls[0][0] as THREE.WebGLRenderTarget;
    expect(createdTarget.width).toBe(90);
    expect(createdTarget.height).toBe(110);
    expect(currentTarget).toBeNull();
    expect(renderer.autoClear).toBe(false);
    expect(clearAlpha).toBe(0.5);

    // 活跃期第 2 帧（+70ms >= 66ms）读取到第 1 帧的 PBO 结果并等比映射回 4x4 逻辑像素
    const boxes = reader.read(170, scene, camera, 360, 440, false);
    expect(boxes).toEqual([{ id: 'pet', x: 0, y: 0, w: 4, h: 4 }]);
    expect(renderer.render).toHaveBeenCalledTimes(2);

    // 空闲低帧期（+100ms < 333ms）读取完上一帧 fence 后，不再下发新的离屏渲染
    const idleBoxes = reader.read(270, scene, camera, 360, 440, true);
    expect(idleBoxes).toEqual([{ id: 'pet', x: 0, y: 0, w: 4, h: 4 }]);
    expect(renderer.render).toHaveBeenCalledTimes(2);

    // 超过 333ms 后重新采样
    reader.read(510, scene, camera, 360, 440, true);
    expect(renderer.render).toHaveBeenCalledTimes(3);

    reader.dispose();
    expect(gl.deleteBuffer).toHaveBeenCalledWith(pbo);
  });

  it('skips the redundant scene matrix pass when the main canvas was just rendered', () => {
    const fbo = { id: 3 } as unknown as WebGLFramebuffer;
    const gl = {
      PIXEL_PACK_BUFFER: 0x88eb, STREAM_READ: 0x88e2, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117, TIMEOUT_EXPIRED: 0x911b, WAIT_FAILED: 0x911d,
      DRAW_FRAMEBUFFER_BINDING: 0x8ca6, READ_FRAMEBUFFER: 0x8ca8,
      isContextLost: () => false, createBuffer: () => ({}), deleteBuffer: vi.fn(), bindBuffer: vi.fn(),
      bufferData: vi.fn(), getParameter: () => fbo, bindFramebuffer: vi.fn(), readPixels: vi.fn(),
      fenceSync: () => ({}), clientWaitSync: () => 0x911a, deleteSync: vi.fn(), flush: vi.fn(),
      getBufferSubData: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const seen: boolean[] = [];
    const renderer = {
      autoClear: true,
      getContext: () => gl,
      getRenderTarget: () => null,
      setRenderTarget: vi.fn(),
      getClearColor: (out: THREE.Color) => out,
      getClearAlpha: () => 0,
      setClearColor: vi.fn(),
      clear: vi.fn(),
      // 和 WebGLRenderer 一样：只有 matrixWorldAutoUpdate 为 true 才重算整个场景
      render: vi.fn((s: THREE.Scene, c: THREE.Camera) => {
        seen.push(s.matrixWorldAutoUpdate, c.matrixWorldAutoUpdate);
      }),
    } as unknown as THREE.WebGLRenderer;
    const reader = new SilhouetteReader(renderer, 0.25);
    reader.read(0, scene, camera, 360, 440, false, [], true);
    expect(seen).toEqual([false, false]);
    // 用完恢复，主画布照常自动更新
    expect(scene.matrixWorldAutoUpdate).toBe(true);
    expect(camera.matrixWorldAutoUpdate).toBe(true);
    // 默认（不确定矩阵是否新）仍让 renderer 自己更新
    reader.read(1000, scene, camera, 360, 440, false);
    expect(seen).toEqual([false, false, true, true]);
  });
});
