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
    invoke: vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => {
      if (cmd === 'cmd_presence_status') return { quiet: false };
      if (cmd === 'cmd_desktop_scene') return { targets: [], x: 600, y: 800, phase: 'idle', support_id: 'floor-1' };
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

describe('托盘“坐下休息 / 起来走走”跟着真实状态', () => {
  it('坐着时被拖走，托盘改回“坐下休息”，下次点击不会反过来', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    const scene = new THREE.Scene();
    const heixiu = new HeixiuEffect({ transitionDurationSec: 0 });
    scene.add(heixiu.group);
    const bones = new BoneController();
    const model = new FormCoordinator({
      scene,
      heixiu,
      fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async () => ({
        kind: 'humanoid',
        root: new THREE.Group(),
        update: vi.fn(),
        setBaseAnim: vi.fn(),
        applyPose: vi.fn(),
        setGazeTarget: vi.fn(),
        setSpeechActive: vi.fn(),
        getWorldBounds: () => new THREE.Box3(),
        dispose: vi.fn(),
      }),
    });
    const pet = new PetFSM({ formCoordinator: model, boneController: bones, heixiu });
    const director = new PetDirector({
      root, pet, bones, model, heixiu,
      isAvailable: () => true,
      onOpenChat: vi.fn().mockResolvedValue(undefined),
      onHitboxChange: vi.fn(),
      // 和 petBootstrap 里的接法一样
      onRestingChange: (resting) => void tauri.invoke('cmd_tray_rest', { resting }),
    });
    await director.start();
    const trayCalls = () =>
      tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_tray_rest').map(([, args]) => args);
    const toggle = () => tauri.listeners.get('evt_pet_toggle_seat')!({ payload: undefined });

    toggle();
    expect(director.isResting()).toBe(true);
    // 用户一把拖走，小黑自己站起来了
    director.interrupt();
    expect(director.isResting()).toBe(false);
    expect(trayCalls()).toEqual([{ resting: true }, { resting: false }]);
    // 没坐着时再打断，不重复通知托盘
    director.interrupt();
    expect(trayCalls()).toHaveLength(2);
    toggle();
    expect(trayCalls().at(-1)).toEqual({ resting: true });
    expect(director.isResting()).toBe(true);
    director.dispose();
  });
});
