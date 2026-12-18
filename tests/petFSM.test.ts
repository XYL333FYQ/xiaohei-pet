import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import {
  HeadRubDetector,
  PetFSM,
  PetPointerController,
  computeTargetFps,
  projectScreenHitbox,
  unprojectNdcToZ0,
} from '../src/scene/petFSM';
import type {
  HumanoidVariant,
  BaseAnimType,
  PetRigAdapter,
  ResolvedPose,
} from '../src/types/protocol';

afterEach(() => {
  vi.restoreAllMocks();
});

function createSpyAdapter(form: HumanoidVariant): {
  adapter: PetRigAdapter;
  lastPose: () => ResolvedPose | undefined;
  lastAnim: () => BaseAnimType | undefined;
  animHistory: BaseAnimType[];
  updateDts: number[];
} {
  const root = new THREE.Group();
  root.name = `spy-${form}`;
  let latestPose: ResolvedPose | undefined;
  let latestAnim: BaseAnimType | undefined;
  const animHistory: BaseAnimType[] = [];
  const updateDts: number[] = [];

  const adapter: PetRigAdapter = {
    kind: 'humanoid',
    root,
    update: vi.fn((dt: number) => {
      updateDts.push(dt);
    }),
    setBaseAnim: vi.fn((anim: BaseAnimType) => {
      latestAnim = anim;
      animHistory.push(anim);
    }),
    applyPose: vi.fn((pose: ResolvedPose) => {
      latestPose = { ...pose };
    }),
    setGazeTarget: vi.fn(),
    setSpeechActive: vi.fn(),
    getWorldBounds: () =>
      new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(0, 0.495, 0),
        new THREE.Vector3(0.4, 0.99, 0.4)
      ),
    dispose: vi.fn(),
  };

  return {
    adapter,
    lastPose: () => latestPose,
    lastAnim: () => latestAnim,
    animHistory,
    updateDts,
  };
}

async function createHarness(
  initialForm: HumanoidVariant = 'black',
  portalDurationSec = 0
): Promise<{
  fsm: PetFSM;
  formCoordinator: FormCoordinator;
  boneController: BoneController;
  heixiu: HeixiuEffect;
  adapters: Map<HumanoidVariant, ReturnType<typeof createSpyAdapter>>;
}> {
  const scene = new THREE.Scene();
  const heixiu = new HeixiuEffect({ transitionDurationSec: portalDurationSec });
  scene.add(heixiu.group);

  const adapters = new Map<HumanoidVariant, ReturnType<typeof createSpyAdapter>>();
  const formCoordinator = new FormCoordinator({
    scene,
    heixiu,
    fetchBuffer: async () => new ArrayBuffer(8),
    loadAdapter: async (form) => {
      const spy = createSpyAdapter(form);
      adapters.set(form, spy);
      return spy.adapter;
    },
  });

  const initPromise = formCoordinator.setVariant(initialForm);
  if (portalDurationSec > 0) {
    let settled = false;
    void initPromise.then(() => {
      settled = true;
    });
    for (let i = 0; i < 20 && !settled; i++) {
      await Promise.resolve();
      heixiu.update(0.1);
    }
  }
  await initPromise;

  const boneController = new BoneController();
  const fsm = new PetFSM({
    formCoordinator,
    boneController,
    heixiu,
    viewportWidth: 1280,
    viewportHeight: 720,
  });

  return { fsm, formCoordinator, boneController, heixiu, adapters };
}

describe('computeTargetFps', () => {
  it('returns 60 when active (< 10s), 24 when idle (>= 10s), and 0 when hidden', () => {
    expect(computeTargetFps(0, false)).toBe(60);
    expect(computeTargetFps(9.99, false)).toBe(60);
    expect(computeTargetFps(-1, false)).toBe(60);
    expect(computeTargetFps(Number.NaN, false)).toBe(60);

    expect(computeTargetFps(10, false)).toBe(24);
    expect(computeTargetFps(45, false)).toBe(24);

    expect(computeTargetFps(0, true)).toBe(0);
    expect(computeTargetFps(9.5, true)).toBe(0);
    expect(computeTargetFps(120, true)).toBe(0);
  });
});

describe('PetFSM priority arbitration, interactions, and dt clamping', () => {
  it('protects thinking state from petting, keeps active states at 60 FPS, triggers sleepy eye on sleep, and aligns greet duration', async () => {
    const { fsm, boneController, adapters } = await createHarness('black');
    const pet = adapters.get('black')!;
    const initialPos = fsm.getPosition();

    // 空闲超过 10s 应仅降帧至 24 FPS，不会自发位移
    for (let i = 0; i < 120; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('idle');
    expect(fsm.getTargetFps()).toBe(24);
    expect(fsm.getPosition()).toEqual(initialPos);

    // 思考中受保护：摸头不会打断 thinking，且不累计 idleSec 降帧
    fsm.setThinkingActive(true);
    expect(fsm.getTargetFps()).toBe(60);
    fsm.onPetHead();
    expect(fsm.getState()).toBe('idle');
    for (let i = 0; i < 120; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getTargetFps()).toBe(60);
    fsm.setThinkingActive(false);

    // 进入 sleep 态应自动赋予 sleepy 眼型，醒来后恢复 normal
    fsm.setManualBaseAnim('sleep');
    expect(boneController.getCurrentEye()).toBe('sleepy');
    fsm.setCursorPosition(300, 200);
    expect(boneController.getCurrentEye()).toBe('sleepy');
    fsm.setManualBaseAnim('idle');
    expect(boneController.getCurrentEye()).toBe('normal');

    // 单击挥手时长对齐 greet.vrma (3.93s)，不强制叠加 right_arm: 'wave'
    fsm.onClick();
    expect(fsm.getState()).toBe('greeting');
    fsm.step(0.05);
    expect(pet.lastPose()?.right_arm).toBe('relaxed');
    for (let i = 0; i < 20; i++) fsm.step(0.1);
    expect(fsm.getState()).toBe('greeting');
    for (let i = 0; i < 25; i++) fsm.step(0.1);
    expect(fsm.getState()).toBe('idle');

    fsm.dispose();
  });

  it('triggers happy_squint and twitching ears on petting', async () => {
    const { fsm, adapters } = await createHarness('black');
    const pet = adapters.get('black')!;

    fsm.onPetHead();
    expect(fsm.getState()).toBe('petting');

    for (let i = 0; i < 5; i++) {
      fsm.step(0.05);
    }

    const pose = pet.lastPose();
    expect(pose).toBeDefined();
    expect(pose!.eye).toBe('happy_squint');
    expect(pose!.ears).toBe('twitch');

    fsm.dispose();
  });

  it('triggers startled shock + airplane_angry + arched spine on >= 4 rapid clicks', async () => {
    const { fsm, adapters } = await createHarness('black');
    const pet = adapters.get('black')!;

    // 3 次点击尚未触发惊吓
    fsm.onClick();
    fsm.onClick();
    fsm.onClick();
    expect(fsm.getState()).not.toBe('startled');

    // 第 4 次快速连点触发惊吓反馈
    fsm.onClick();
    expect(fsm.getState()).toBe('startled');

    for (let i = 0; i < 12; i++) {
      fsm.step(0.05);
    }

    const pose = pet.lastPose();
    expect(pose).toBeDefined();
    expect(pose!.eye).toBe('shock');
    expect(pose!.ears).toBe('airplane_angry');
    expect(pose!.spine_arch).toBeGreaterThan(0.2);

    // 恢复后间隔较长的点击不会误触发惊吓
    for (let i = 0; i < 30; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('idle');

    for (let i = 0; i < 4; i++) {
      fsm.onClick();
      for (let t = 0; t < 15; t++) {
        fsm.step(0.1);
      }
    }
    expect(fsm.getState()).not.toBe('startled');

    fsm.dispose();
  });

  it('clamps rawDt to <= 0.1s on step and when resuming from hidden state', async () => {
    const { fsm, boneController, heixiu, adapters } =
      await createHarness('black');
    const pet = adapters.get('black')!;

    const boneSpy = vi.spyOn(boneController, 'update');
    const heixiuSpy = vi.spyOn(heixiu, 'update');

    expect(fsm.getTargetFps()).toBe(60);
    for (let i = 0; i < 105; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getIdleSec()).toBeGreaterThanOrEqual(10);
    expect(fsm.getTargetFps()).toBe(24);

    fsm.setHidden(true);
    expect(fsm.getTargetFps()).toBe(0);
    expect(fsm.computeTargetFps(0, true)).toBe(0);

    const updatesBeforeHide = pet.updateDts.length;
    fsm.step(2.0);
    expect(pet.updateDts.length).toBe(updatesBeforeHide);

    boneSpy.mockClear();
    heixiuSpy.mockClear();

    fsm.setHidden(false);
    fsm.step(2.0);

    expect(fsm.getLastStepDt()).toBeGreaterThan(0);
    expect(fsm.getLastStepDt()).toBeLessThanOrEqual(0.1);
    expect(pet.updateDts[pet.updateDts.length - 1]).toBeLessThanOrEqual(0.1);
    expect(boneSpy.mock.calls[0][0]).toBeLessThanOrEqual(0.1);
    expect(heixiuSpy.mock.calls[0][0]).toBeLessThanOrEqual(0.1);

    fsm.dispose();
  });

  it('keeps PetFSM seated when cornerMini is active and restores base pose on exit', async () => {
    const { fsm, adapters } = await createHarness('black');
    const pet = adapters.get('black')!;

    fsm.setCornerMini(true);
    fsm.setPosition(1184, 688);
    expect(fsm.getBaseAnim()).toBe('sit');
    expect(pet.lastAnim()).toBe('sit');

    for (let i = 0; i < 120; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('idle');
    expect(fsm.getBaseAnim()).toBe('sit');
    expect(fsm.getPosition().x).toBeCloseTo(1184, 5);
    expect(fsm.getPosition().y).toBeCloseTo(688, 5);

    fsm.setCornerMini(false);
    expect(fsm.getBaseAnim()).toBe('idle');

    fsm.dispose();
  });

  it('syncs active baseAnim (sit/sleep) onto newly mounted adapter via syncMountedAdapter', async () => {
    const { fsm, formCoordinator, adapters } = await createHarness('black');

    fsm.setManualBaseAnim('sleep');
    expect(fsm.getBaseAnim()).toBe('sleep');

    await formCoordinator.setVariant('black');
    const humanoid = adapters.get('black')!;
    fsm.syncMountedAdapter(humanoid.adapter);
    expect(humanoid.lastAnim()).toBe('sleep');

    await formCoordinator.setVariant('white');
    const humanoidWhite = adapters.get('white')!;
    fsm.syncMountedAdapter(humanoidWhite.adapter);
    expect(humanoidWhite.lastAnim()).toBe('sleep');

    fsm.dispose();
  });

  it('supports hover head rubbing, drag anywhere on the body (>5px), and instant progressive playful left-clicks', async () => {
    const onSound = vi.fn();
    const scene = new THREE.Scene();
    const heixiu = new HeixiuEffect({ transitionDurationSec: 0 });
    scene.add(heixiu.group);
    const spyAdapter = createSpyAdapter('black');
    const playClip = vi.fn(() => true);
    const stopClip = vi.fn();
    spyAdapter.adapter.playClip = playClip;
    spyAdapter.adapter.stopClip = stopClip;

    const formCoordinator = new FormCoordinator({
      scene,
      heixiu,
      fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async () => spyAdapter.adapter,
    });
    await formCoordinator.setVariant('black');
    const boneController = new BoneController();
    const fsm = new PetFSM({
      formCoordinator,
      boneController,
      heixiu,
      viewportWidth: 1280,
      viewportHeight: 720,
      onSound,
    });

    const canvas = document.createElement('canvas');
    const captured = new Set<number>();
    const setPointerCapture = vi.fn((id: number) => {
      captured.add(id);
    });
    const releasePointerCapture = vi.fn((id: number) => {
      captured.delete(id);
    });
    const hasPointerCapture = vi.fn((id: number) => captured.has(id));
    Object.assign(canvas, {
      setPointerCapture,
      releasePointerCapture,
      hasPointerCapture,
    });
    document.body.appendChild(canvas);

    const petHitbox = { id: 'pet', x: 600, y: 500, w: 100, h: 150 };
    const nativeDrags: Array<{ x: number; y: number }> = [];
    const clickSpy = vi.spyOn(fsm, 'onClick');
    let mockNow = 1000;

    const controller = new PetPointerController({
      domElement: canvas,
      petFSM: fsm,
      headRubDetector: new HeadRubDetector(),
      getPetHitbox: () => petHitbox,
      isPointInPetHitbox: (x, y) =>
        x >= petHitbox.x &&
        x <= petHitbox.x + petHitbox.w &&
        y >= petHitbox.y &&
        y <= petHitbox.y + petHitbox.h,
      onNativeDrag: (x, y) => {
        nativeDrags.push({ x, y });
      },
      now: () => mockNow,
    });

    const emitPointer = (
      target: EventTarget,
      type: string,
      opts: { pointerId?: number; clientX: number; clientY: number; buttons?: number }
    ) => {
      const evt = new Event(type, { bubbles: true, cancelable: true }) as Event & {
        pointerId: number;
        clientX: number;
        clientY: number;
        button: number;
        buttons: number;
      };
      evt.pointerId = opts.pointerId ?? 7;
      evt.clientX = opts.clientX;
      evt.clientY = opts.clientY;
      evt.button = 0;
      evt.buttons = opts.buttons ?? (type === 'pointerup' ? 0 : 1);
      target.dispatchEvent(evt);
    };

    // 1. 鼠标未按下时在头部区域来回擦动触发摸头反馈与轻音效
    const stroke = vi.spyOn(fsm, 'onPetHead');
    for (const x of [640, 658, 636, 656]) {
      mockNow += 20;
      emitPointer(window, 'pointermove', { clientX: x, clientY: 526, buttons: 0 });
    }
    expect(stroke).toHaveBeenCalledOnce();
    expect(onSound).toHaveBeenCalledWith('pet');
    expect(nativeDrags).toEqual([]);

    // 2. 在头部及全身任意位置按下并移动 >5px 立刻触发原生拖拽且不误触摸头
    stroke.mockClear();
    emitPointer(canvas, 'pointerdown', { pointerId: 5, clientX: 640, clientY: 526 });
    expect(setPointerCapture).toHaveBeenCalledWith(5);
    emitPointer(window, 'pointermove', { pointerId: 5, clientX: 644, clientY: 528 });
    expect(nativeDrags).toEqual([]);
    emitPointer(window, 'pointermove', { pointerId: 5, clientX: 648, clientY: 526 });
    expect(nativeDrags).toEqual([{ x: 640, y: 526 }]);
    expect(releasePointerCapture).toHaveBeenCalledWith(5);
    expect(stroke).not.toHaveBeenCalled();

    // 3. 摸头恢复后，左键完全归还逗小黑玩：零延迟即时触发，按 1/2/3/4 连点呈现分级趣味互动
    for (let i = 0; i < 20; i++) fsm.step(0.1);
    expect(fsm.getState()).toBe('idle');

    const leftTap = (pointerId: number) => {
      emitPointer(canvas, 'pointerdown', { pointerId, clientX: 640, clientY: 580 });
      emitPointer(window, 'pointerup', { pointerId, clientX: 640, clientY: 580 });
    };

    // 第 1 次点击：立刻打招呼
    mockNow += 2000;
    leftTap(6);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(fsm.getState()).toBe('greeting');
    expect(playClip).toHaveBeenCalledWith('greet', { loop: false });
    expect(heixiu.getSignText()).toBe('你好呀');

    // 第 2 次连击：进入 playful 鼓掌 + 星星眼
    mockNow += 180;
    leftTap(6);
    expect(clickSpy).toHaveBeenCalledTimes(2);
    expect(fsm.getState()).toBe('playful');
    expect(playClip).toHaveBeenCalledWith('clap', { loop: true });
    expect(boneController.getCurrentEye()).toBe('star');
    expect(heixiu.getSignText()).toBe('好开心！');

    // 第 3 次连击：playful 开心小跳 + 眯眼笑
    mockNow += 180;
    leftTap(6);
    expect(clickSpy).toHaveBeenCalledTimes(3);
    expect(fsm.getState()).toBe('playful');
    expect(playClip).toHaveBeenCalledWith('happy_jump', { loop: false });
    expect(boneController.getCurrentEye()).toBe('happy_squint');
    expect(heixiu.getSignText()).toBe('再来一次♪');

    // 第 4 次狂戳：触发惊吓炸毛并中止趣味动作
    mockNow += 180;
    leftTap(6);
    expect(clickSpy).toHaveBeenCalledTimes(4);
    expect(fsm.getState()).toBe('startled');
    expect(stopClip).toHaveBeenCalled();
    expect(boneController.getCurrentEye()).toBe('shock');
    expect(heixiu.getSignText()).toBe('吓了一跳！');

    // 4. pointercancel 与 window.blur 清理捕获，不误触 onClick
    clickSpy.mockClear();
    emitPointer(canvas, 'pointerdown', { pointerId: 8, clientX: 640, clientY: 580 });
    emitPointer(window, 'pointercancel', { pointerId: 8, clientX: 640, clientY: 580 });
    expect(releasePointerCapture).toHaveBeenCalledWith(8);
    expect(clickSpy).not.toHaveBeenCalled();

    emitPointer(canvas, 'pointerdown', { pointerId: 9, clientX: 640, clientY: 580 });
    window.dispatchEvent(new Event('blur'));
    expect(releasePointerCapture).toHaveBeenCalledWith(9);
    expect(clickSpy).not.toHaveBeenCalled();

    // 5. 双击宠物打开聊天窗口，若紧接着第 3 次连点则取消打开（不抢连击逗宠焦点）
    vi.useFakeTimers();
    const onDoubleClick = vi.fn();
    let dblNow = 1000;
    const dblController = new PetPointerController({
      domElement: canvas,
      petFSM: fsm,
      headRubDetector: new HeadRubDetector(),
      getPetHitbox: () => ({ id: 'pet', x: 560, y: 460, w: 160, h: 220 }),
      isPointInPetHitbox: (x, y) => x >= 560 && x <= 720 && y >= 460 && y <= 680,
      onPetDoubleClick: onDoubleClick,
      doubleClickDelayMs: 260,
      now: () => dblNow,
    });
    emitPointer(canvas, 'pointerdown', { pointerId: 10, clientX: 640, clientY: 580 });
    emitPointer(window, 'pointerup', { pointerId: 10, clientX: 640, clientY: 580 });
    dblNow += 150;
    emitPointer(canvas, 'pointerdown', { pointerId: 10, clientX: 642, clientY: 580 });
    emitPointer(window, 'pointerup', { pointerId: 10, clientX: 642, clientY: 580 });
    vi.advanceTimersByTime(300);
    expect(onDoubleClick).toHaveBeenCalledTimes(1);

    // 三连击时应取消双击回调
    dblNow += 1000;
    emitPointer(canvas, 'pointerdown', { pointerId: 11, clientX: 640, clientY: 580 });
    emitPointer(window, 'pointerup', { pointerId: 11, clientX: 640, clientY: 580 });
    dblNow += 120;
    emitPointer(canvas, 'pointerdown', { pointerId: 11, clientX: 640, clientY: 580 });
    emitPointer(window, 'pointerup', { pointerId: 11, clientX: 640, clientY: 580 });
    dblNow += 120;
    emitPointer(canvas, 'pointerdown', { pointerId: 11, clientX: 640, clientY: 580 });
    emitPointer(window, 'pointerup', { pointerId: 11, clientX: 640, clientY: 580 });
    vi.advanceTimersByTime(300);
    expect(onDoubleClick).toHaveBeenCalledTimes(1);
    dblController.dispose();

    // 按平常速度双击（两下隔 0.45 秒）也能开聊天，连着双击两次不会“吓一跳”
    const slowDouble = vi.fn();
    let slowNow = 50_000;
    const slowController = new PetPointerController({
      domElement: canvas,
      petFSM: fsm,
      headRubDetector: new HeadRubDetector(),
      getPetHitbox: () => ({ id: 'pet', x: 560, y: 460, w: 160, h: 220 }),
      isPointInPetHitbox: (x, y) => x >= 560 && x <= 720 && y >= 460 && y <= 680,
      onPetDoubleClick: slowDouble,
      now: () => slowNow,
    });
    expect(slowController.getDoubleClickWindowMs()).toBe(500);
    const tap = (id: number) => {
      emitPointer(canvas, 'pointerdown', { pointerId: id, clientX: 640, clientY: 580 });
      emitPointer(window, 'pointerup', { pointerId: id, clientX: 640, clientY: 580 });
    };
    heixiu.setSignText(undefined);
    tap(20);
    slowNow += 450;
    tap(20);
    vi.advanceTimersByTime(200);
    expect(slowDouble).toHaveBeenCalledTimes(1);
    slowNow += 400;
    tap(21);
    slowNow += 400;
    tap(21);
    vi.advanceTimersByTime(200);
    expect(slowDouble).toHaveBeenCalledTimes(2);
    expect(heixiu.getSignText()).not.toBe('吓了一跳！');
    // 系统里把双击速度调快到 0.3 秒后，隔 0.45 秒就不算双击了
    slowController.setDoubleClickWindowMs(300);
    slowNow += 3000;
    tap(22);
    slowNow += 450;
    tap(22);
    vi.advanceTimersByTime(200);
    expect(slowDouble).toHaveBeenCalledTimes(2);
    slowController.setDoubleClickWindowMs(Number.NaN);
    expect(slowController.getDoubleClickWindowMs()).toBe(500);
    slowController.dispose();
    vi.useRealTimers();

    controller.dispose();
    canvas.remove();
    fsm.dispose();
    formCoordinator.dispose();
    heixiu.dispose();
  });
});

describe('projectScreenHitbox', () => {
  it('projects Box3 corners into logical CSS pixel coordinates and scales with camera distance', () => {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial()
    );
    mesh.position.set(0, 0.5, 0);

    const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
    camera.position.set(0, 0.5, 5);
    camera.lookAt(0, 0.5, 0);
    camera.updateMatrixWorld();

    const rect = projectScreenHitbox(mesh, camera, 1280, 720, 'xiaohei-pet');
    expect(rect.id).toBe('xiaohei-pet');
    expect(rect.w).toBeGreaterThan(20);
    expect(rect.h).toBeGreaterThan(20);
    expect(rect.x).toBeGreaterThan(0);
    expect(rect.y).toBeGreaterThan(0);
    expect(rect.x + rect.w).toBeLessThan(1280);
    expect(rect.y + rect.h).toBeLessThan(720);

    const centerX = rect.x + rect.w * 0.5;
    const centerY = rect.y + rect.h * 0.5;
    expect(centerX).toBeCloseTo(640, 0);
    expect(centerY).toBeCloseTo(360, 0);

    camera.position.set(0, 0.5, 2.5);
    camera.updateMatrixWorld();
    const closerRect = projectScreenHitbox(mesh, camera, 1280, 720);
    expect(closerRect.id).toBe('pet');
    expect(closerRect.w).toBeGreaterThan(rect.w * 1.5);
    expect(closerRect.h).toBeGreaterThan(rect.h * 1.5);

    const empty = new THREE.Group();
    expect(projectScreenHitbox(empty, camera, 1280, 720, 'empty')).toEqual({
      id: 'empty',
      x: 0,
      y: 0,
      w: 0,
      h: 0,
    });

    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });
});

describe('unprojectNdcToZ0, HeadRubDetector, and pointer interactions', () => {
  it('unprojects screen NDC accurately onto z=0 plane so grounded pet feet stay inside viewport', () => {
    const camera = new THREE.PerspectiveCamera(36, 1280 / 720, 0.05, 50);
    camera.position.set(0, 0.36, 2.8);
    camera.lookAt(0, 0.22, 0);
    camera.updateMatrixWorld();

    const worldPos = unprojectNdcToZ0(0.25, -0.72, camera);
    expect(worldPos.z).toBeCloseTo(0, 6);

    const reprojected = worldPos.clone().project(camera);
    expect(reprojected.x).toBeCloseTo(0.25, 4);
    expect(reprojected.y).toBeCloseTo(-0.72, 4);

    // 内部复用临时向量：第二次调用不能改掉第一次的结果
    const first = unprojectNdcToZ0(-0.5, 0.3, camera, new THREE.Vector3());
    const snapshot = first.clone();
    unprojectNdcToZ0(0.9, -0.9, camera, new THREE.Vector3());
    expect(first.equals(snapshot)).toBe(true);

    const catBox = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.45, 0.4),
      new THREE.MeshBasicMaterial()
    );
    catBox.geometry.translate(0, 0.225, 0);
    catBox.position.copy(worldPos);
    const rect = projectScreenHitbox(catBox, camera, 1280, 720, 'black');
    expect(rect.y).toBeGreaterThan(0);
    expect(rect.y + rect.h).toBeLessThan(720);
    expect(rect.y + rect.h).toBeGreaterThanOrEqual(720 * 0.86 - 1);

    catBox.geometry.dispose();
    (catBox.material as THREE.Material).dispose();
  });

  it('accumulates smooth same-direction movement in HeadRubDetector and triggers after >= 2 reversals & >= 24px', () => {
    const detector = new HeadRubDetector();
    const box = { id: 'pet', x: 500, y: 400, w: 200, h: 200 };

    expect(detector.update(596, 430, -4, box, 100)).toBe(false);
    expect(detector.update(592, 430, -4, box, 116)).toBe(false);
    expect(detector.update(588, 430, -4, box, 132)).toBe(false);

    expect(detector.update(592, 430, 4, box, 148)).toBe(false);
    expect(detector.update(596, 430, 4, box, 164)).toBe(false);
    expect(detector.update(600, 430, 4, box, 180)).toBe(false);

    expect(detector.update(596, 430, -4, box, 196)).toBe(true);

    expect(detector.update(450, 430, -10, box, 212)).toBe(false);
    expect(detector.update(590, 430, 4, box, 600)).toBe(false);
  });
});
