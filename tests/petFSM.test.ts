import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import {
  PetFSM,
  computeTargetFps,
  projectScreenHitbox,
} from '../src/scene/petFSM';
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
