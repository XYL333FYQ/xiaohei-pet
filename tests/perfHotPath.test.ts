import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { loadVrmRig } from '../src/scene/vrmRig';
import {
  advanceNextFrameMs,
  computeFrameWakeDelayMs,
  RAF_WAKE_LEAD_MS,
  shouldSkipFrame,
} from '../src/scene/petFSM';
import { BoneController } from '../src/scene/boneController';
import type { PetRigAdapter } from '../src/types/protocol';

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

// 按 petBootstrap.renderTick 的节拍规则模拟一秒：显示器每 refreshMs 一次垂直同步，
// 渲染循环按 targetFps 出帧；数一数 rAF 回调（每次都会唤醒合成器）一共被叫了几次。
function simulatePacing(
  refreshHz: number,
  targetFps: number | ((nowMs: number) => number),
  useWakeTimer: boolean,
  timerLateMs = 0
) {
  const refreshMs = 1000 / refreshHz;
  const fpsAt = typeof targetFps === 'number' ? () => targetFps : targetFps;
  let lastRenderMs: number | null = null;
  let nextFrameMs = 0;
  let rafCallbacks = 0;
  let rendered = 0;
  let wakeAt: number | null = null; // 定时器到点时间
  let rafPending = true;
  const renderTimes: number[] = [];
  for (let vsync = 0; vsync < 1000; vsync += refreshMs) {
    if (wakeAt !== null && wakeAt <= vsync) {
      wakeAt = null;
      rafPending = true;
    }
    if (!rafPending) continue;
    rafPending = false;
    rafCallbacks++;
    const nowMs = vsync;
    const interval = 1000 / fpsAt(nowMs);
    const schedule = (): void => {
      const delay = useWakeTimer && lastRenderMs !== null ? computeFrameWakeDelayMs(nowMs, nextFrameMs) : 0;
      if (delay > 0) wakeAt = nowMs + delay + timerLateMs;
      else rafPending = true;
    };
    if (shouldSkipFrame(nowMs, lastRenderMs, nextFrameMs, interval)) {
      schedule();
      continue;
    }
    nextFrameMs = advanceNextFrameMs(nowMs, lastRenderMs, nextFrameMs, interval);
    lastRenderMs = nowMs;
    rendered++;
    renderTimes.push(nowMs);
    schedule();
  }
  return { rafCallbacks, rendered, renderTimes };
}

describe('idle frame pacing', () => {
  it('sleeps on a timer between 24 FPS idle frames instead of waking on every vsync', () => {
    expect(computeFrameWakeDelayMs(0, 1000 / 60)).toBe(0); // 60 FPS：直接 rAF
    expect(computeFrameWakeDelayMs(0, 1000 / 24)).toBe(Math.floor(1000 / 24 - RAF_WAKE_LEAD_MS));
    expect(computeFrameWakeDelayMs(0, Number.NaN)).toBe(0);
    expect(computeFrameWakeDelayMs(50, 40)).toBe(0);

    for (const hz of [60, 144]) {
      const before = simulatePacing(hz, 24, false);
      const after = simulatePacing(hz, 24, true);
      // 出帧时刻完全一样（还是对齐同一批垂直同步），只是中间不再空醒
      expect(after.renderTimes).toEqual(before.renderTimes);
      expect(after.rendered).toBeGreaterThanOrEqual(23);
      expect(before.rafCallbacks).toBeGreaterThanOrEqual(hz - 1);
      // 60Hz：每出一帧只醒 2 次（以前 2~3 次）；144Hz：3 次（以前 6 次）——提前量要盖住 Windows 定时器误差，多醒一次换不掉帧
      expect(after.rafCallbacks).toBeLessThanOrEqual(after.rendered * (hz > 100 ? 3 : 2) + 1);
      // Windows 定时器晚到 8ms 也不掉帧
      expect(simulatePacing(hz, 24, true, 8).renderTimes).toEqual(before.renderTimes);
      // 用电池时 Windows 定时器 15.6ms 一跳，最多晚到 15.6ms：也不能掉帧
      expect(simulatePacing(hz, 24, true, 15.6).renderTimes).toEqual(before.renderTimes);
      // 活跃 60 FPS 不受影响
      expect(simulatePacing(hz, 60, true).renderTimes).toEqual(simulatePacing(hz, 60, false).renderTimes);
    }
  });

  it('待机中一有动静（目标变成 60 FPS），不再干等完排好的那一帧 24 FPS 间隔', () => {
    // 稳定 24 FPS 时和以前的规则逐帧一致
    let next = 0;
    let last: number | null = null;
    for (let t = 0; t < 1000; t += 1000 / 60) {
      const old = last !== null && t + 0.75 < next;
      expect(shouldSkipFrame(t, last, next, 1000 / 24)).toBe(old);
      if (!old) {
        next = advanceNextFrameMs(t, last, next, 1000 / 24);
        last = t;
      }
    }
    // 刚出完一帧待机帧，用户就开始拖动（最坏情况）：以前要等满 24 FPS 的间隔（这里 33ms）才出下一帧
    const idleTimes = simulatePacing(60, 24, false).renderTimes;
    const lastIdle = idleTimes.find((t) => t >= 500)!;
    const switchAt = lastIdle + 0.1;
    const fps = (t: number) => (t < switchAt ? 24 : 60);
    const idleNext = idleTimes.find((t) => t > lastIdle)!;
    expect(idleNext - lastIdle).toBeGreaterThan(1000 / 60 + 1);
    // 不用定时器：下一个垂直同步就出帧
    const direct = simulatePacing(60, fps, false).renderTimes;
    expect(direct.find((t) => t > lastIdle)! - lastIdle).toBeLessThan(1000 / 60 + 1);
    // 用定时器：最多晚一个刷新周期，之后每帧都是 60 FPS
    for (const late of [0, 15.6]) {
      const { renderTimes } = simulatePacing(60, fps, true, late);
      const after = renderTimes.filter((t) => t > lastIdle);
      expect(after[0] - lastIdle).toBeLessThanOrEqual(idleNext - lastIdle + 0.01);
      if (late === 0) expect(after[0] - lastIdle).toBeLessThan(idleNext - lastIdle);
      for (let i = 1; i < after.length; i++) expect(after[i] - after[i - 1]).toBeLessThan(1000 / 60 + 1);
    }
  });
});

describe('BoneController hands the pose to the rig without a duplicate full sync', () => {
  function lcg(seed: number): () => number {
    let x = seed >>> 0;
    return () => {
      x = (x * 1664525 + 1013904223) >>> 0;
      return x / 4294967296;
    };
  }

  it('setPose + update gives bit-identical bones and morphs to applyPose + update', async () => {
    stubImageLoader();
    const rngs = [lcg(7), lcg(7)];
    let active = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => rngs[active]());
    const load = async (i: number) => {
      active = i;
      return loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black', {
        vrmaBuffers: { idle: readPublic('animations/idle.vrma'), greet: readPublic('animations/greet.vrma') },
      });
    };
    const fast = await load(0);
    const slow = await load(1);
    expect(typeof fast.setPose).toBe('function');
    // “慢”的那个去掉 setPose，BoneController 就退回老路：每帧 applyPose 完整同步一遍
    const slowAdapter: PetRigAdapter = { ...slow, setPose: undefined } as PetRigAdapter;
    const applySpy = vi.spyOn(fast, 'applyPose');
    const bonesFast = new BoneController();
    const bonesSlow = new BoneController();
    const poses = [
      { head_yaw: 18, ears: 'twitch', eye: 'happy_squint', nod: 0.4 },
      { head_pitch: -8, body_lean: 6, eye: 'star', tail_speed: 1, ears: 'droop' },
      undefined,
    ] as const;
    const snap = (rig: PetRigAdapter): number[] => {
      const out: number[] = [];
      rig.root.traverse((o) => {
        out.push(...o.matrixWorld.elements);
        const m = (o as THREE.Mesh).morphTargetInfluences;
        if (m) out.push(...m);
      });
      return out;
    };
    for (let i = 0; i < 120; i++) {
      if (i % 40 === 5) {
        bonesFast.setTargetPose(poses[(i / 40) | 0] as never);
        bonesSlow.setTargetPose(poses[(i / 40) | 0] as never);
      }
      if (i === 20) {
        fast.playClip?.('greet', { fadeSec: 0.2 });
        slow.playClip?.('greet', { fadeSec: 0.2 });
      }
      active = 0;
      bonesFast.update(1 / 30, fast);
      fast.update(1 / 30);
      active = 1;
      bonesSlow.update(1 / 30, slowAdapter);
      slow.update(1 / 30);
      expect(snap(fast)).toEqual(snap(slow));
    }
    expect(applySpy).not.toHaveBeenCalled();
  });
});

describe('cursor gaze updates', () => {
  it('re-syncs only the eye bones, and nothing at all when the clamped gaze did not change', async () => {
    stubImageLoader();
    const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black');
    rig.update(1 / 30);
    let nodes = 0;
    rig.root.traverse(() => nodes++);
    let visits = 0;
    const uwm = THREE.Object3D.prototype.updateWorldMatrix;
    const umw = THREE.Object3D.prototype.updateMatrixWorld;
    vi.spyOn(THREE.Object3D.prototype, 'updateWorldMatrix').mockImplementation(function (this: THREE.Object3D, p: boolean, c: boolean) {
      visits++;
      return uwm.call(this, p, c);
    });
    vi.spyOn(THREE.Object3D.prototype, 'updateMatrixWorld').mockImplementation(function (this: THREE.Object3D, f?: boolean) {
      visits++;
      return umw.call(this, f);
    });
    const eyeL = rig.root.getObjectByName('eyeL')!;
    const rest = eyeL.quaternion.clone();
    rig.setGazeTarget(0.6, 0.3);
    // 眼睛立刻转过去（不等下一帧）
    expect(eyeL.quaternion.angleTo(rest)).toBeGreaterThan(0.01);
    // 以前每次都整棵树刷一遍矩阵（≥ 节点数），现在只刷眼睛那几支
    expect(visits).toBeLessThan(nodes / 10);
    const turned = eyeL.quaternion.clone();
    visits = 0;
    // 鼠标在远处：目标被夹在 ±1，连续几次一模一样
    rig.setGazeTarget(0.6, 0.3);
    rig.setGazeTarget(0.6, 0.3);
    expect(visits).toBe(0);
    expect(eyeL.quaternion.equals(turned)).toBe(true);
    rig.setGazeTarget(3, -7); // 夹到 (1, -1)
    rig.setGazeTarget(1, -1);
    expect(eyeL.quaternion.angleTo(turned)).toBeGreaterThan(0.01);
    rig.dispose();
  });
});
