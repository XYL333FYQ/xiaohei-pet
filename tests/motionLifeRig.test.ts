import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { loadVrmRig } from '../src/scene/vrmRig';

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

const maxMorph = (root: THREE.Object3D): number => {
  let max = 0;
  root.traverse(o => {
    const m = (o as THREE.Mesh).morphTargetInfluences;
    if (m) for (const v of m) max = Math.max(max, v);
  });
  return max;
};

describe('第 5 轮：真模型上的小动作', () => {
  it('idle.vrma loops every 6 s without the feet twitching inward at the seam', async () => {
    stubImageLoader();
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black', {
      vrmaBuffers: { idle: readPublic('animations/idle.vrma') },
    });
    const foot = rig.root.getObjectByName('footL') ?? rig.root.getObjectByName('foot.L');
    expect(foot).toBeTruthy();
    const p = new THREE.Vector3();
    let prevX: number | undefined;
    let maxStep = 0;
    for (let i = 0; i < 30 * 13; i++) {
      rig.update(1 / 30);
      foot!.getWorldPosition(p);
      // 前 1 秒是动捕淡入，不算
      if (i > 30 && prevX !== undefined) maxStep = Math.max(maxStep, Math.abs(p.x - prevX));
      prevX = p.x;
    }
    // 以前 6 秒、12 秒回绕时脚一帧内往里缩约 6 毫米
    expect(maxStep).toBeLessThan(0.001);
    rig.dispose();
  });

  it('blinks when the gaze jumps far across, not on small cursor moves', async () => {
    stubImageLoader();
    // 随机数固定在接近 1：第一次自然眨眼要到约 2.6 秒后，不干扰
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black');
    rig.setGazeTarget(-0.9, 0);
    for (let i = 0; i < 20; i++) rig.update(1 / 60);
    rig.setGazeTarget(-0.7, 0.1); // 小幅移动：不眨
    let small = 0;
    for (let i = 0; i < 15; i++) {
      rig.update(1 / 60);
      small = Math.max(small, maxMorph(rig.root));
    }
    expect(small).toBeLessThan(0.1);
    rig.setGazeTarget(0.95, 0); // 一下子甩到另一边：顺带眨一下
    let big = 0;
    for (let i = 0; i < 15; i++) {
      rig.update(1 / 60);
      big = Math.max(big, maxMorph(rig.root));
    }
    expect(big).toBeGreaterThan(0.9);
    rig.dispose();
  });

  it('glances around up-aside while thinking instead of staring at the old cursor spot, then follows the cursor again', async () => {
    stubImageLoader();
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black');
    const eye = rig.root.getObjectByName('eye.L') ?? rig.root.getObjectByName('eyeL');
    expect(eye).toBeTruthy();
    rig.setGazeTarget(0.8, -0.3);
    rig.update(1 / 60);
    const cursorGaze = eye!.quaternion.clone();
    rig.setBaseAnim('thinking');
    const seen: THREE.Quaternion[] = [];
    for (let i = 0; i < 60 * 6; i++) {
      rig.update(1 / 60);
      if (i % 30 === 0) seen.push(eye!.quaternion.clone());
    }
    // 进入思考后不久就不再看着鼠标原来的位置（往下方），并且中途换过位置
    expect(seen[2].angleTo(cursorGaze)).toBeGreaterThan(0.05);
    const distinct = seen.slice(2).filter((q, i, all) => i === 0 || q.angleTo(all[i - 1]) > 0.02).length;
    expect(distinct).toBeGreaterThanOrEqual(2);
    rig.setBaseAnim('idle');
    rig.update(1 / 60);
    // 回到跟随鼠标（只差小跳视的 ±1.7°）
    expect(eye!.quaternion.angleTo(cursorGaze)).toBeLessThan(0.035);
    rig.dispose();
  });

  it('nods the head slightly along with speech and comes back up after', async () => {
    stubImageLoader();
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black');
    const head = rig.root.getObjectByName('head') ?? rig.root.getObjectByName('Head');
    expect(head).toBeTruthy();
    for (let i = 0; i < 30; i++) rig.update(1 / 60);
    const quiet = head!.quaternion.clone();
    rig.setSpeechActive(true);
    let maxDip = 0;
    for (let i = 0; i < 120; i++) {
      rig.update(1 / 60);
      maxDip = Math.max(maxDip, head!.quaternion.angleTo(quiet));
    }
    expect(maxDip).toBeGreaterThan(THREE.MathUtils.degToRad(1.2));
    expect(maxDip).toBeLessThan(THREE.MathUtils.degToRad(6));
    rig.setSpeechActive(false);
    for (let i = 0; i < 90; i++) rig.update(1 / 60);
    expect(head!.quaternion.angleTo(quiet)).toBeLessThan(THREE.MathUtils.degToRad(1.5));
    rig.dispose();
  });
});
