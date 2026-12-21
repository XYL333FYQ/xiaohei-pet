import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { loadVrmRig } from '../src/scene/vrmRig';

// 红线 1（性能）：桌宠整天开着，每帧骨骼矩阵的重复计算直接变成耗电。
// 这里用真模型数一数 rig.update 里一共算了多少次节点世界矩阵，并确认省掉重复刷新后
// 帧末的世界矩阵和“整棵树老老实实从头算一遍”逐位一致（省的是重复劳动，不是精度）。

function readPublic(path: string): ArrayBuffer {
  const nodeProcess = (
    globalThis as unknown as {
      process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(path: string): Uint8Array } };
    }
  ).process;
  const fs = nodeProcess.getBuiltinModule('node:fs');
  return new Uint8Array(fs.readFileSync(`${nodeProcess.cwd()}/public/${path}`)).slice().buffer;
}

function stubImageLoader(): void {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:mock' });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }
  vi.spyOn(THREE.ImageLoader.prototype, 'load').mockImplementation(function (
    this: THREE.ImageLoader,
    _url: string,
    onLoad?: (img: HTMLImageElement) => void
  ) {
    const dummy = { width: 1, height: 1 } as unknown as HTMLImageElement;
    if (onLoad) queueMicrotask(() => onLoad(dummy));
    return dummy;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('vrmRig per-frame matrix work', () => {
  it('updates each node world matrix at most ~3x per frame and ends the frame fully in sync', async () => {
    stubImageLoader();
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black', {
      vrmaBuffers: {
        idle: readPublic('animations/idle.vrma'),
        greet: readPublic('animations/greet.vrma'),
        clap: readPublic('animations/clap.vrma'),
      },
    });
    // 放进一个会动的“舞台”里，模拟 petBootstrap 每帧改 petStage 的位置/朝向/倾斜
    const scene = new THREE.Scene();
    const stage = new THREE.Group();
    stage.add(rig.root);
    scene.add(stage);
    scene.updateMatrixWorld(true);

    let nodes = 0;
    rig.root.traverse(() => nodes++);

    let visits = 0;
    const umw = THREE.Object3D.prototype.updateMatrixWorld;
    const uwm = THREE.Object3D.prototype.updateWorldMatrix;
    vi.spyOn(THREE.Object3D.prototype, 'updateMatrixWorld').mockImplementation(function (this: THREE.Object3D, force?: boolean) {
      visits++;
      return umw.call(this, force);
    });
    vi.spyOn(THREE.Object3D.prototype, 'updateWorldMatrix').mockImplementation(function (
      this: THREE.Object3D,
      parents: boolean,
      children: boolean
    ) {
      visits++;
      return uwm.call(this, parents, children);
    });

    const frames = 90;
    const snapshot: number[] = [];
    let maxDiff = 0;
    for (let i = 0; i < frames; i++) {
      if (i === 10) expect(rig.playClip?.('greet', { fadeSec: 0.2 })).toBe(true);
      if (i === 50) expect(rig.playClip?.('clap', { fadeSec: 0.2 })).toBe(true);
      // 舞台在两帧之间被挪动/转动，且没有人替它刷新矩阵（真实程序里渲染前才刷）
      stage.position.set(Math.sin(i * 0.1) * 0.3, Math.cos(i * 0.07) * 0.1, 0);
      stage.rotation.set(0, Math.sin(i * 0.05) * 0.8, Math.sin(i * 0.13) * 0.2);
      rig.update(1 / 30);

      // 帧末状态和“从场景根整棵重算一遍”必须完全一致
      snapshot.length = 0;
      rig.root.traverse((o) => snapshot.push(...o.matrixWorld.elements));
      const before = visits;
      scene.updateMatrixWorld(true);
      visits = before;
      let k = 0;
      rig.root.traverse((o) => {
        for (const v of o.matrixWorld.elements) maxDiff = Math.max(maxDiff, Math.abs(v - snapshot[k++]));
      });
    }
    expect(maxDiff).toBe(0);

    // 以前每帧整棵树刷 5 次（三个手臂修正各一次 + 修正后一次 + 帧末一次），
    // 加上每次骨骼世界坐标查询都把父链重算一遍，约 8 次/节点；现在 ≤ 3.5 次/节点
    const perNode = visits / frames / nodes;
    expect(perNode).toBeLessThan(3.5);
    expect(perNode).toBeGreaterThan(1);
  });
});
