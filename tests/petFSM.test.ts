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
import {
  getSettings,
  saveSettings,
  setForm,
} from '../src/bridge/tauriBridge';
import type {
  ActiveForm,
  BaseAnimType,
  PetRigAdapter,
  ResolvedPose,
} from '../src/types/protocol';

afterEach(() => {
  vi.restoreAllMocks();
});

function createSpyAdapter(form: ActiveForm): {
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
    kind: form === 'cat' ? 'cat' : 'humanoid',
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
        new THREE.Vector3(0, form === 'cat' ? 0.225 : 0.495, 0),
        new THREE.Vector3(0.4, form === 'cat' ? 0.45 : 0.99, 0.4)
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
  initialForm: ActiveForm = 'cat',
  portalDurationSec = 0
): Promise<{
  fsm: PetFSM;
  formCoordinator: FormCoordinator;
  boneController: BoneController;
  heixiu: HeixiuEffect;
  adapters: Map<ActiveForm, ReturnType<typeof createSpyAdapter>>;
}> {
  const scene = new THREE.Scene();
  const heixiu = new HeixiuEffect({ transitionDurationSec: portalDurationSec });
  scene.add(heixiu.group);

  const adapters = new Map<ActiveForm, ReturnType<typeof createSpyAdapter>>();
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

  const initPromise = formCoordinator.forceSwitch(initialForm);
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
  it('protects dragging state from autonomous patrol and AI action overrides', async () => {
    const { fsm, adapters } = await createHarness('cat');
    const cat = adapters.get('cat')!;

    fsm.startDrag(640, 360);
    expect(fsm.getState()).toBe('dragging');

    // Simulate > 10s passing during drag; patrol must not take over
    for (let i = 0; i < 120; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('dragging');

    // External AI action must not override active drag
    fsm.applyAiAction({
      speech: '让我看看',
      base_anim: 'sit',
      pose: { eye: 'star', head_yaw: 35, ears: 'alert' },
    });
    expect(fsm.getState()).toBe('dragging');
    expect(cat.animHistory).not.toContain('sit');

    // Horizontal drag produces finite opposite tilt and endDrag rebounds cleanly
    fsm.dragMove(760, 280, 0.05);
    expect(Number.isFinite(fsm.getDragTilt())).toBe(true);
    expect(Math.abs(fsm.getDragTilt())).toBeGreaterThan(0);

    fsm.endDrag();
    expect(fsm.getState()).not.toBe('dragging');

    fsm.dispose();
  });

  it('preserves grab offset on startDrag without teleporting pet to pointer coordinates', async () => {
    const { fsm } = await createHarness('cat');
    const initialPos = fsm.getPosition();

    // Grabbing the head (120px above groundY and 20px left of center) must not teleport pet
    const grabX = initialPos.x - 20;
    const grabY = initialPos.y - 120;
    fsm.startDrag(grabX, grabY);
    expect(fsm.getPosition().x).toBeCloseTo(initialPos.x, 5);
    expect(fsm.getPosition().y).toBeCloseTo(initialPos.y, 5);

    // Moving pointer by (+60, -40) shifts pet by (+60, -40) relative to its initial anchor
    fsm.dragMove(grabX + 60, grabY - 40, 0.05);
    expect(fsm.getPosition().x).toBeCloseTo(initialPos.x + 60, 5);
    expect(fsm.getPosition().y).toBeCloseTo(initialPos.y - 40, 5);

    fsm.endDrag();
    fsm.dispose();
  });

  it('triggers happy_squint and twitching ears on petting', async () => {
    const { fsm, adapters } = await createHarness('cat');
    const cat = adapters.get('cat')!;

    fsm.onPetHead();
    expect(fsm.getState()).toBe('petting');

    for (let i = 0; i < 5; i++) {
      fsm.step(0.05);
    }

    const pose = cat.lastPose();
    expect(pose).toBeDefined();
    expect(pose!.eye).toBe('happy_squint');
    expect(pose!.ears).toBe('twitch');

    fsm.dispose();
  });

  it('triggers startled shock + airplane_angry + arched spine on >= 4 rapid clicks', async () => {
    const { fsm, adapters } = await createHarness('cat');
    const cat = adapters.get('cat')!;

    // 3 clicks should not yet trigger startled
    fsm.onClick();
    fsm.onClick();
    fsm.onClick();
    expect(fsm.getState()).not.toBe('startled');

    // 4th rapid click triggers startled reaction
    fsm.onClick();
    expect(fsm.getState()).toBe('startled');

    for (let i = 0; i < 12; i++) {
      fsm.step(0.05);
    }

    const pose = cat.lastPose();
    expect(pose).toBeDefined();
    expect(pose!.eye).toBe('shock');
    expect(pose!.ears).toBe('airplane_angry');
    expect(pose!.spine_arch).toBeGreaterThan(0.2);

    // Spaced-out clicks after recovery do not false-trigger startled
    for (let i = 0; i < 30; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('idle');

    for (let i = 0; i < 4; i++) {
      fsm.onClick();
      for (let t = 0; t < 15; t++) {
        fsm.step(0.1); // 1.5s apart
      }
    }
    expect(fsm.getState()).not.toBe('startled');

    fsm.dispose();
  });

  it('enters red-dot chase mode in cat form and moves toward target', async () => {
    const { fsm, adapters } = await createHarness('cat');
    const cat = adapters.get('cat')!;
    const startX = fsm.getPosition().x;

    fsm.setRedDotMode(true, startX + 260, 620);
    expect(fsm.getState()).toBe('red_dot');

    for (let i = 0; i < 15; i++) {
      fsm.step(0.05);
    }

    expect(fsm.getState()).toBe('red_dot');
    expect(cat.lastAnim()).toBe('walk');
    expect(fsm.getPosition().x).toBeGreaterThan(startX + 40);

    fsm.setRedDotMode(false);
    expect(fsm.getState()).toBe('idle');

    // Manual base anim sets sit/sleep cleanly and stays safe on humanoid for peek_edge
    fsm.setManualBaseAnim('sit');
    expect(fsm.getBaseAnim()).toBe('sit');
    expect(cat.lastAnim()).toBe('sit');

    fsm.dispose();
  });

  it('clamps rawDt to <= 0.1s on step and when resuming from hidden state', async () => {
    const { fsm, formCoordinator, boneController, heixiu, adapters } =
      await createHarness('cat');
    const cat = adapters.get('cat')!;

    const boneSpy = vi.spyOn(boneController, 'update');
    const heixiuSpy = vi.spyOn(heixiu, 'update');
    const coordSpy = vi.spyOn(formCoordinator, 'tick');

    // Idle accumulation transitions target FPS from 60 to 24 at 10s
    expect(fsm.getTargetFps()).toBe(60);
    for (let i = 0; i < 105; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getIdleSec()).toBeGreaterThanOrEqual(10);
    expect(fsm.getTargetFps()).toBe(24);

    // Hiding sets target FPS to 0 and skips step updates while hidden
    fsm.setHidden(true);
    expect(fsm.getTargetFps()).toBe(0);
    expect(fsm.computeTargetFps(0, true)).toBe(0);

    const updatesBeforeHide = cat.updateDts.length;
    fsm.step(2.0);
    expect(cat.updateDts.length).toBe(updatesBeforeHide);

    // Resuming from hidden with rawDt = 2.0s clamps internal dt <= 0.1s everywhere
    boneSpy.mockClear();
    heixiuSpy.mockClear();
    coordSpy.mockClear();

    fsm.setHidden(false);
    fsm.step(2.0);

    expect(fsm.getLastStepDt()).toBeGreaterThan(0);
    expect(fsm.getLastStepDt()).toBeLessThanOrEqual(0.1);
    expect(cat.updateDts[cat.updateDts.length - 1]).toBeLessThanOrEqual(0.1);
    expect(boneSpy.mock.calls[0][0]).toBeLessThanOrEqual(0.1);
    expect(heixiuSpy.mock.calls[0][0]).toBeLessThanOrEqual(0.1);
    expect(coordSpy.mock.calls[0][0]).toBeLessThanOrEqual(0.1);

    fsm.dispose();
  });

  it('triggers peek_edge at left/right edges for cat, but uses Heixiu portal reposition (never peek_edge) for humanoid', async () => {
    // 1. Cat edge behavior
    const catHarness = await createHarness('cat');
    const catAdapter = catHarness.adapters.get('cat')!;

    catHarness.fsm.startDrag(640, 620);
    catHarness.fsm.dragMove(12, 620, 0.05);
    catHarness.fsm.endDrag();

    expect(catHarness.fsm.getState()).toBe('peek_edge');
    expect(catHarness.fsm.getEdgeSide()).toBe('left');
    expect(catAdapter.lastAnim()).toBe('peek_edge');

    // Right edge for cat
    catHarness.fsm.startDrag(12, 620);
    catHarness.fsm.dragMove(1270, 620, 0.05);
    catHarness.fsm.endDrag();

    expect(catHarness.fsm.getState()).toBe('peek_edge');
    expect(catHarness.fsm.getEdgeSide()).toBe('right');
    expect(catAdapter.lastAnim()).toBe('peek_edge');
    catHarness.fsm.dispose();

    // 2. Humanoid edge behavior: never peek_edge, uses Heixiu portal short-range reposition
    const humanHarness = await createHarness('humanoid_black', 0.4);
    const humanAdapter = humanHarness.adapters.get('humanoid_black')!;
    const portalSpy = vi.spyOn(humanHarness.heixiu, 'playPortalTransition');

    humanHarness.fsm.startDrag(640, 620);
    humanHarness.fsm.dragMove(10, 620, 0.05);
    humanHarness.fsm.endDrag();

    expect(humanHarness.fsm.getState()).not.toBe('peek_edge');
    expect(humanAdapter.animHistory).not.toContain('peek_edge');
    expect(portalSpy).toHaveBeenCalledTimes(1);

    // Advance Heixiu portal closing + opening frames so reposition completes safely inside viewport
    for (let i = 0; i < 8; i++) {
      humanHarness.fsm.step(0.1);
      await Promise.resolve();
    }

    const posAfterPortal = humanHarness.fsm.getPosition();
    expect(posAfterPortal.x).toBeGreaterThanOrEqual(120);
    expect(posAfterPortal.x).toBeLessThanOrEqual(1280 - 120);
    expect(humanAdapter.animHistory).not.toContain('peek_edge');

    humanHarness.fsm.dispose();
  });

  it('aborts portal reposition midpoint teleport if user grabs humanoid during portal closing', async () => {
    const humanHarness = await createHarness('humanoid_black', 0.4);

    humanHarness.fsm.startDrag(640, 620);
    humanHarness.fsm.dragMove(10, 620, 0.05);
    humanHarness.fsm.endDrag();

    // Step 0.1s (before 0.2s midpoint), then user grabs humanoid again and drags to (520, 310)
    humanHarness.fsm.step(0.1);
    humanHarness.fsm.startDrag(10, 620);
    humanHarness.fsm.dragMove(520, 310, 0.05);
    const draggedPos = humanHarness.fsm.getPosition();

    // Advance past 0.2s midpoint -> midpoint callback must NOT overwrite dragged coordinates
    for (let i = 0; i < 6; i++) {
      humanHarness.fsm.step(0.1);
      await Promise.resolve();
    }

    expect(humanHarness.fsm.getState()).toBe('dragging');
    expect(humanHarness.fsm.getPosition().x).toBeCloseTo(draggedPos.x, 5);
    expect(humanHarness.fsm.getPosition().y).toBeCloseTo(draggedPos.y, 5);

    humanHarness.fsm.endDrag();
    humanHarness.fsm.dispose();
  });

  it('keeps PetFSM seated and pauses autonomous patrol when cornerMini is active', async () => {
    const { fsm, adapters } = await createHarness('cat');
    const cat = adapters.get('cat')!;

    fsm.setCornerMini(true);
    fsm.setPosition(1184, 688);
    expect(fsm.getBaseAnim()).toBe('sit');
    expect(cat.lastAnim()).toBe('sit');

    // Advance well past patrolIntervalSec (7.5s): must stay idle/sit in the corner, never patrol
    for (let i = 0; i < 120; i++) {
      fsm.step(0.1);
    }
    expect(fsm.getState()).toBe('idle');
    expect(fsm.getBaseAnim()).toBe('sit');
    expect(fsm.getPosition().x).toBeCloseTo(1184, 5);
    expect(fsm.getPosition().y).toBeCloseTo(688, 5);

    // Exiting cornerMini restores idle and allows normal patrol again
    fsm.setCornerMini(false);
    expect(fsm.getBaseAnim()).toBe('idle');

    fsm.dispose();
  });

  it('syncs active baseAnim (sit/sleep) onto newly mounted adapter via syncMountedAdapter', async () => {
    const { fsm, formCoordinator, adapters } = await createHarness('cat');

    fsm.setManualBaseAnim('sleep');
    expect(fsm.getBaseAnim()).toBe('sleep');

    await formCoordinator.forceSwitch('humanoid_black');
    const humanoid = adapters.get('humanoid_black')!;
    fsm.syncMountedAdapter(humanoid.adapter);
    expect(humanoid.lastAnim()).toBe('sleep');

    // Switching from cat peek_edge to humanoid clamps peek_edge safely to idle
    await formCoordinator.forceSwitch('cat');
    fsm.setManualBaseAnim('peek_edge');
    await formCoordinator.forceSwitch('humanoid_white');
    const humanoidWhite = adapters.get('humanoid_white')!;
    fsm.syncMountedAdapter(humanoidWhite.adapter);
    expect(humanoidWhite.lastAnim()).toBe('idle');

    fsm.dispose();
  });

  it('captures pointer, expands drag hitbox on dragStarted, and cleans up dragging on pointercancel and window.blur', async () => {
    const { fsm } = await createHarness('cat');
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
    const dragEvents: boolean[] = [];
    const clickSpy = vi.spyOn(fsm, 'onClick');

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
      onDragStateChange: (dragging) => {
        dragEvents.push(dragging);
      },
    });

    const emitPointer = (
      target: EventTarget,
      type: string,
      opts: { pointerId?: number; clientX: number; clientY: number }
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
      evt.buttons = type === 'pointerup' ? 0 : 1;
      target.dispatchEvent(evt);
    };

    // 1. pointerdown -> drag move > 4px -> pointercancel cleans up without triggering click
    emitPointer(canvas, 'pointerdown', { pointerId: 7, clientX: 640, clientY: 560 });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(dragEvents).toEqual([]);

    emitPointer(window, 'pointermove', { pointerId: 7, clientX: 720, clientY: 420 });
    expect(fsm.getState()).toBe('dragging');
    expect(dragEvents).toEqual([true]);

    emitPointer(window, 'pointercancel', { pointerId: 7, clientX: 720, clientY: 420 });
    expect(fsm.getState()).not.toBe('dragging');
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(dragEvents).toEqual([true, false]);
    expect(clickSpy).not.toHaveBeenCalled();

    // 2. pointerdown -> drag move > 4px -> window.blur cleans up without triggering click
    emitPointer(canvas, 'pointerdown', { pointerId: 9, clientX: 640, clientY: 560 });
    emitPointer(window, 'pointermove', { pointerId: 9, clientX: 700, clientY: 460 });
    expect(fsm.getState()).toBe('dragging');

    window.dispatchEvent(new Event('blur'));
    expect(fsm.getState()).not.toBe('dragging');
    expect(releasePointerCapture).toHaveBeenCalledWith(9);
    expect(dragEvents).toEqual([true, false, true, false]);
    expect(clickSpy).not.toHaveBeenCalled();

    controller.dispose();
    canvas.remove();
    fsm.dispose();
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

    // Centered mesh projects symmetrically around viewport center
    const centerX = rect.x + rect.w * 0.5;
    const centerY = rect.y + rect.h * 0.5;
    expect(centerX).toBeCloseTo(640, 0);
    expect(centerY).toBeCloseTo(360, 0);

    // Closer camera yields a larger hitbox
    camera.position.set(0, 0.5, 2.5);
    camera.updateMatrixWorld();
    const closerRect = projectScreenHitbox(mesh, camera, 1280, 720);
    expect(closerRect.id).toBe('pet');
    expect(closerRect.w).toBeGreaterThan(rect.w * 1.5);
    expect(closerRect.h).toBeGreaterThan(rect.h * 1.5);

    // Empty Object3D returns zero-sized rect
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

describe('unprojectNdcToZ0, HeadRubDetector, and tauriBridge settings hydration', () => {
  it('unprojects screen NDC accurately onto z=0 plane so grounded cat feet stay inside viewport', () => {
    const camera = new THREE.PerspectiveCamera(36, 1280 / 720, 0.05, 50);
    camera.position.set(0, 0.36, 2.8);
    camera.lookAt(0, 0.22, 0);
    camera.updateMatrixWorld();

    // groundRatioY = 0.86 corresponds to ndcY = -(0.86 * 2 - 1) = -0.72
    const worldPos = unprojectNdcToZ0(0.25, -0.72, camera);
    expect(worldPos.z).toBeCloseTo(0, 6);

    const reprojected = worldPos.clone().project(camera);
    expect(reprojected.x).toBeCloseTo(0.25, 4);
    expect(reprojected.y).toBeCloseTo(-0.72, 4);

    // A 0.45m tall grounded cat placed at unprojected ground position stays inside [0, 720]
    const catBox = new THREE.Mesh(
      new THREE.BoxGeometry(0.4, 0.45, 0.4),
      new THREE.MeshBasicMaterial()
    );
    catBox.geometry.translate(0, 0.225, 0);
    catBox.position.copy(worldPos);
    const rect = projectScreenHitbox(catBox, camera, 1280, 720, 'cat');
    expect(rect.y).toBeGreaterThan(0);
    expect(rect.y + rect.h).toBeLessThan(720);
    expect(rect.y + rect.h).toBeGreaterThanOrEqual(720 * 0.86 - 1);

    catBox.geometry.dispose();
    (catBox.material as THREE.Material).dispose();
  });

  it('accumulates smooth same-direction movement in HeadRubDetector and triggers after >= 2 reversals & >= 24px', () => {
    const detector = new HeadRubDetector();
    const box = { id: 'pet', x: 500, y: 400, w: 200, h: 200 };

    // Smooth slow 4px steps left (4+4+4 = 12px, 0 reversals) -> false
    expect(detector.update(596, 430, -4, box, 100)).toBe(false);
    expect(detector.update(592, 430, -4, box, 116)).toBe(false);
    expect(detector.update(588, 430, -4, box, 132)).toBe(false);

    // Reverse smoothly right (4+4+4 = 12px, 1 reversal, total 24px) -> still < 2 reversals -> false
    expect(detector.update(592, 430, 4, box, 148)).toBe(false);
    expect(detector.update(596, 430, 4, box, 164)).toBe(false);
    expect(detector.update(600, 430, 4, box, 180)).toBe(false);

    // Second reversal back left -> triggers petting!
    expect(detector.update(596, 430, -4, box, 196)).toBe(true);

    // Leaving head zone resets state
    expect(detector.update(450, 430, -10, box, 212)).toBe(false);
    expect(detector.update(590, 430, 4, box, 600)).toBe(false);
  });

  it('hydrates tauriBridge settings cache on getSettings() so saveSettings/setForm preserve loaded Tauri values', async () => {
    let persisted = {
      form_mode: 'humanoid_only' as const,
      humanoid_variant: 'white' as const,
      auto_return_delay_sec: 120,
      fullscreen_mode: 'corner_mini' as const,
      pet_scale: 1.25,
    };

    const invokeSpy = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cmd_get_settings') {
        return { ...persisted };
      }
      if (cmd === 'cmd_save_settings') {
        persisted = { ...(args?.settings as typeof persisted) };
        return undefined;
      }
      if (cmd === 'cmd_set_form') {
        persisted = {
          ...persisted,
          form_mode: args?.form_mode as typeof persisted.form_mode,
          humanoid_variant: args?.humanoid_variant as typeof persisted.humanoid_variant,
        };
        return { ...persisted };
      }
      return undefined;
    });

    const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
    const originalInternals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = { invoke: invokeSpy };

    try {
      const loaded = await getSettings();
      expect(loaded).toEqual(persisted);

      const saved = await saveSettings({ pet_scale: 1.5 });
      expect(saved).toEqual({
        form_mode: 'humanoid_only',
        humanoid_variant: 'white',
        auto_return_delay_sec: 120,
        fullscreen_mode: 'corner_mini',
        pet_scale: 1.5,
      });

      const formUpdated = await setForm('auto');
      expect(formUpdated.form_mode).toBe('auto');
      expect(formUpdated.humanoid_variant).toBe('white');
      expect(formUpdated.fullscreen_mode).toBe('corner_mini');
      expect(formUpdated.auto_return_delay_sec).toBe(120);
      expect(formUpdated.pet_scale).toBe(1.5);
    } finally {
      if (originalInternals === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = originalInternals;
      }
    }
  });
});
