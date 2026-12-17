import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { PetFSM } from '../src/scene/petFSM';
import { PetDirector } from '../src/scene/petDirector';

const tauri = vi.hoisted(() => {
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  return {
    listeners,
    invoke: vi.fn(async (cmd: string) => {
      if (cmd === 'cmd_presence_status') return { quiet: false };
      if (cmd === 'cmd_desktop_scene') {
        return { targets: [], x: 600, y: 800, phase: 'idle', support_id: 'floor-1' };
      }
      return '';
    }),
    listen: vi.fn(async (event: string, fn: (e: { payload: unknown }) => void) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    }),
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

afterEach(() => {
  tauri.listeners.clear();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

async function setupDirector(extra: { onHardLanding?: () => void } = {}) {
  const root = document.body.appendChild(document.createElement('div'));
  const scene = new THREE.Scene();
  const heixiu = new HeixiuEffect({ transitionDurationSec: 0 });
  scene.add(heixiu.group);
  const bones = new BoneController();
  const playClip = vi.fn(() => true);
  const stopClip = vi.fn();
  const setBaseAnim = vi.fn();
  const model = new FormCoordinator({
    scene,
    heixiu,
    fetchBuffer: async () => new ArrayBuffer(8),
    loadAdapter: async () => ({
      kind: 'humanoid',
      root: new THREE.Group(),
      update: vi.fn(),
      setBaseAnim,
      applyPose: vi.fn(),
      setGazeTarget: vi.fn(),
      setSpeechActive: vi.fn(),
      playClip,
      stopClip,
      getWorldBounds: () => new THREE.Box3(),
      dispose: vi.fn(),
    }),
  });
  await model.setVariant('black');
  const pet = new PetFSM({ formCoordinator: model, boneController: bones, heixiu });
  const director = new PetDirector({
    root,
    pet,
    bones,
    model,
    heixiu,
    isAvailable: () => true,
    ...extra,
  });
  await director.start();
  return { root, heixiu, bones, model, pet, director, playClip, stopClip, setBaseAnim };
}

describe('PetDirector thinking state, VRMA clip scheduling, and walk yaw', () => {
  it('enters continuous thinking posture on evt_chat_ack and exits smoothly on reply or cancel', async () => {
    const { heixiu, pet, director, playClip } = await setupDirector();

    tauri.invoke.mockClear();
    tauri.listeners.get('evt_chat_ack')?.({ payload: { turn_id: 'turn-1' } });

    expect(director.isThinking()).toBe(true);
    expect(director.isStationary()).toBe(false);
    expect(pet.getBaseAnim()).toBe('thinking');
    expect(heixiu.getCount()).toBe(1);
    expect(heixiu.getSignText()).toBe('思考中…');
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_desktop_autonomy', { enabled: false });

    // 多帧推进期间思考状态应持续保持，不能超时自动回落
    let now = performance.now();
    for (let i = 0; i < 60; i++) {
      now += 100;
      director.step(0.1, now);
    }
    expect(director.isThinking()).toBe(true);
    expect(pet.getBaseAnim()).toBe('thinking');

    // 其他 turn_id 的回复或取消不得误中断当前思考
    tauri.listeners.get('evt_chat_cancelled')?.({ payload: { turn_id: 'other-turn' } });
    expect(director.isThinking()).toBe(true);

    // 收到匹配回复后退出思考态并按片段 ID 调度舞蹈动捕
    tauri.listeners.get('evt_cloud_pet_reply')?.({
      payload: {
        turn_id: 'turn-1',
        speech: '这就给你跳一段！',
        action: {
          motion_plan: {
            version: 2,
            cues: [{ id: 'd1', kind: 'clip', clip: 'dance_step', start_ms: 0, duration_ms: 4000 }],
          },
        },
      },
    });

    expect(director.isThinking()).toBe(false);
    expect(playClip).toHaveBeenCalledWith('dance_step', { loop: undefined });

    // 再次进入思考并测试 evt_chat_cancelled 退出
    tauri.listeners.get('evt_chat_ack')?.({ payload: { turn_id: 'turn-2' } });
    expect(director.isThinking()).toBe(true);
    expect(pet.getBaseAnim()).toBe('thinking');

    tauri.listeners.get('evt_chat_cancelled')?.({ payload: { turn_id: 'turn-2' } });
    expect(director.isThinking()).toBe(false);
    expect(pet.getBaseAnim()).toBe('idle');
    expect(heixiu.getCount()).toBe(0);
    expect(heixiu.getSignText()).toBeUndefined();

    director.dispose();
    pet.dispose();
  });

  it('exits thinking cleanly when the user drags the pet', async () => {
    const { heixiu, pet, director } = await setupDirector();
    tauri.listeners.get('evt_chat_ack')?.({ payload: { turn_id: 'turn-drag' } });
    expect(director.isThinking()).toBe(true);

    tauri.listeners.get('evt_desktop_motion')?.({
      payload: { phase: 'drag', facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 0 },
    });
    expect(director.isThinking()).toBe(false);
    expect(heixiu.getCount()).toBe(0);

    director.dispose();
    pet.dispose();
  });

  it('swings the body against the drag direction and settles when the pointer stops', async () => {
    const { pet, director } = await setupDirector();
    let now = performance.now();
    const settle = () => {
      for (let i = 0; i < 40; i++) {
        now += 16;
        director.step(0.016, now);
      }
    };
    const drag = (drift?: number) =>
      tauri.listeners.get('evt_desktop_motion')?.({
        payload: { phase: 'drag', facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 0, drift },
      });

    drag(70);
    settle();
    expect(director.tilt).toBeLessThan(-0.1);
    expect(director.grabPivot).toBeGreaterThan(0.95);

    drag(-70);
    settle();
    expect(director.tilt).toBeGreaterThan(0.25);

    // 旧版后端没有 drift 字段时保持原来的轻微歪头
    drag(undefined);
    settle();
    expect(director.tilt).toBeCloseTo(0.08, 2);

    // 松手后支点回到脚底，落地踉跄时脚不会在地上滑
    tauri.listeners.get('evt_desktop_motion')?.({
      payload: { phase: 'stumble', facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 40, drift: 0 },
    });
    settle();
    expect(director.grabPivot).toBeLessThan(0.05);

    director.dispose();
    pet.dispose();
  });

  it('turns the head back after looking around, instead of walking off with it turned', async () => {
    const { pet, bones, director } = await setupDirector();
    const send = (phase: string) =>
      tauri.listeners.get('evt_desktop_motion')?.({
        payload: { phase, facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 0 },
      });
    const headYaw = () => (bones as unknown as { targets: { head_yaw: number } }).targets.head_yaw;

    send('observe');
    expect(headYaw()).toBeGreaterThan(20);
    send('walk');
    expect(headYaw()).toBe(0);

    director.dispose();
    pet.dispose();
  });

  it('looks surprised when picked up, without repeating on quick re-grabs', async () => {
    const { pet, bones, director } = await setupDirector();
    const send = (phase: string) =>
      tauri.listeners.get('evt_desktop_motion')?.({
        payload: { phase, facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 0 },
      });
    let now = performance.now();

    send('drag');
    expect(bones.getCurrentEye()).toBe('shock');
    now += 900;
    director.step(0.016, now);
    expect(bones.getCurrentEye()).not.toBe('shock');

    // 松手又马上拎起来：不再每次都吃惊
    send('fall');
    send('idle');
    send('drag');
    expect(bones.getCurrentEye()).not.toBe('shock');

    director.dispose();
    pet.dispose();
  });

  it('looks dizzy for a moment after a hard landing, but not after a gentle one', async () => {
    const onHardLanding = vi.fn();
    const { pet, bones, director } = await setupDirector({ onHardLanding });
    const land = (impact: number) => {
      tauri.listeners.get('evt_desktop_motion')?.({
        payload: { phase: 'fall', facing: 1, progress: 0, seat_support: null, air_speed: 80, impact: 0 },
      });
      tauri.listeners.get('evt_desktop_motion')?.({
        payload: { phase: 'stumble', facing: 1, progress: 0, seat_support: 'floor', air_speed: 0, impact },
      });
    };
    let now = performance.now();

    land(40);
    expect(bones.getCurrentEye()).not.toBe('dizzy');
    expect(onHardLanding).not.toHaveBeenCalled();

    land(92);
    expect(bones.getCurrentEye()).toBe('dizzy');
    expect(onHardLanding).toHaveBeenCalledTimes(1);
    now += 600;
    director.step(0.016, now);
    expect(bones.getCurrentEye()).toBe('dizzy');
    now += 1000;
    director.step(0.016, now);
    expect(bones.getCurrentEye()).not.toBe('dizzy');

    director.dispose();
    pet.dispose();
  });

  it('turns body ~±80deg towards travel direction while walking to prevent crab-walking', async () => {
    const { pet, director } = await setupDirector();

    tauri.listeners.get('evt_desktop_motion')?.({
      payload: { phase: 'walk', facing: 1, progress: 40, seat_support: null, air_speed: 0, impact: 0 },
    });
    let now = performance.now();
    for (let i = 0; i < 60; i++) {
      now += 16;
      director.step(0.016, now);
    }
    expect(director.yaw).toBeGreaterThanOrEqual(1.3);
    expect(director.yaw).toBeLessThanOrEqual(1.5);

    tauri.listeners.get('evt_desktop_motion')?.({
      payload: { phase: 'walk', facing: -1, progress: 80, seat_support: null, air_speed: 0, impact: 0 },
    });
    for (let i = 0; i < 60; i++) {
      now += 16;
      director.step(0.016, now);
    }
    expect(director.yaw).toBeLessThanOrEqual(-1.3);
    expect(director.yaw).toBeGreaterThanOrEqual(-1.5);

    director.dispose();
    pet.dispose();
  });
});
