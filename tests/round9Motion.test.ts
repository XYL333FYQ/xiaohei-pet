import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController, clampPoseInput } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { PetFSM } from '../src/scene/petFSM';
import { PetDirector } from '../src/scene/petDirector';
import { loadVrmRig } from '../src/scene/vrmRig';
import type { PetPoseInput } from '../src/types/protocol';

const tauri = vi.hoisted(() => {
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  return {
    listeners,
    invoke: vi.fn(async (cmd: string) => {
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
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const FRAME = 1 / 60;

async function setup() {
  let now = 100_000;
  // 模拟的时间走多少，导演看到的钟就走多少
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const root = document.body.appendChild(document.createElement('div'));
  const scene = new THREE.Scene();
  const heixiu = new HeixiuEffect({ transitionDurationSec: 0 });
  scene.add(heixiu.group);
  const bones = new BoneController();
  let clip: string | null = null;
  const playClip = vi.fn((id: string) => { clip = id; return true; });
  const stopClip = vi.fn(() => { clip = null; });
  let anim = 'idle';
  const model = new FormCoordinator({
    scene,
    heixiu,
    fetchBuffer: async () => new ArrayBuffer(8),
    loadAdapter: async () => ({
      kind: 'humanoid',
      root: new THREE.Group(),
      update: vi.fn(),
      setBaseAnim: (next) => { anim = next; },
      applyPose: vi.fn(),
      setGazeTarget: vi.fn(),
      setSpeechActive: vi.fn(),
      playClip,
      stopClip,
      getActiveClip: () => clip ?? 'idle',
      getWorldBounds: () => new THREE.Box3(),
      dispose: vi.fn(),
    }),
  });
  await model.setVariant('black');
  const pet = new PetFSM({ formCoordinator: model, boneController: bones, heixiu });
  const resting: boolean[] = [];
  const director = new PetDirector({
    root, pet, bones, model, heixiu, isAvailable: () => true, onRestingChange: (v) => resting.push(v),
  });
  await director.start();
  const emit = (event: string, payload: unknown = null) => tauri.listeners.get(event)?.({ payload });
  const motion = (phase: string, seat: string | null = 'floor') =>
    emit('evt_desktop_motion', { phase, facing: 1, progress: 0, seat_support: seat, air_speed: 0, impact: 0 });
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds / FRAME); i++) {
      now += FRAME * 1000;
      director.step(FRAME, now);
      pet.step(FRAME);
    }
  };
  motion('idle');
  return {
    heixiu, bones, pet, director, playClip, stopClip, emit, motion, run,
    ack: (id: string) => emit('evt_chat_ack', { turn_id: id }),
    reply: (id: string, action?: unknown) => emit('evt_cloud_pet_reply', { turn_id: id, speech: '今天多云，出门带把伞吧。', action }),
    shown: () => anim,
    menuResting: () => resting.at(-1) ?? false,
    end: () => { director.dispose(); pet.dispose(); },
  };
}

const plan = (...cues: unknown[]) => ({ motion_plan: { version: 2, cues } });
const wave = { id: 'g', kind: 'gesture', side: 'left', gesture: 'wave', start_ms: 0, duration_ms: 1500 };
const dance = { id: 'd', kind: 'clip', clip: 'dance_step', start_ms: 0, duration_ms: 4000 };

describe('第 9 轮：回答一出来就把托腮的手放下', () => {
  it('只有文字的回答：气泡出来时已经不在托腮，歪着的头也摆正', async () => {
    const h = await setup();
    h.ack('a');
    expect(h.shown()).toBe('thinking');
    h.reply('a');
    expect((document.querySelector('[data-ui="pet-bubble"]') as HTMLElement).style.display).toBe('flex');
    expect(h.shown()).toBe('idle');
    expect((h.bones as unknown as { targets: { head_roll: number } }).targets.head_roll).toBe(0);
    h.run(1);
    expect(h.shown()).toBe('idle');
    h.end();
  });

  it('带挥手的回答：另一只手也不再托腮', async () => {
    const h = await setup();
    h.ack('a');
    h.reply('a', plan(wave));
    expect(h.shown()).toBe('idle');
    expect((h.bones as unknown as { targets: { left_arm: string } }).targets.left_arm).toBe('wave');
    h.end();
  });

  it('连着问两次：第二个问题照样托腮想，答了再放下', async () => {
    const h = await setup();
    h.ack('a');
    h.reply('a');
    h.run(0.3);
    h.ack('b');
    expect(h.shown()).toBe('thinking');
    h.reply('a'); // 迟到的旧回答不算
    expect(h.shown()).toBe('thinking');
    h.reply('b');
    expect(h.shown()).toBe('idle');
    h.end();
  });

  it('坐着休息时问：说话时坐回去；要跳舞就站着跳完再坐', async () => {
    const h = await setup();
    h.emit('evt_pet_toggle_seat');
    expect(h.shown()).toBe('sit');
    h.ack('a');
    h.reply('a');
    expect(h.shown()).toBe('sit');
    h.run(3);
    h.ack('b');
    h.reply('b', plan(dance));
    expect(h.shown()).toBe('idle');
    expect(h.playClip).toHaveBeenLastCalledWith('dance_step', { loop: undefined });
    h.run(6);
    expect(h.shown()).toBe('sit');
    expect(h.menuResting()).toBe(true);
    h.end();
  });

  it('坐着休息时问，点停止或出错：坐回去，菜单也还是“起来走走”', async () => {
    const h = await setup();
    h.emit('evt_pet_toggle_seat');
    h.ack('a');
    h.emit('evt_chat_cancelled', { turn_id: 'a' });
    expect(h.shown()).toBe('sit');
    expect(h.menuResting()).toBe(true);
    h.end();
  });

  it('在空中时回答到了：落地后不会先托一下腮再说话', async () => {
    const h = await setup();
    h.ack('a');
    h.motion('fall', null);
    h.reply('a', plan(wave));
    h.motion('idle');
    expect(h.shown()).toBe('idle');
    h.run(0.1);
    expect((document.querySelector('[data-ui="pet-bubble"]') as HTMLElement).style.display).toBe('flex');
    h.end();
  });

  it('想的时候被拎起来：松手后不再托腮', async () => {
    const h = await setup();
    h.ack('a');
    h.motion('drag', null);
    expect(h.shown()).toBe('drag');
    h.motion('idle');
    expect(h.shown()).toBe('idle');
    h.end();
  });
});

describe('第 9 轮：摸头不打断它正在做的事', () => {
  it('坐着休息时摸头：摸完继续坐，和菜单一致', async () => {
    const h = await setup();
    h.emit('evt_pet_toggle_seat');
    h.pet.onPetHead();
    expect(h.bones.getCurrentEye()).toBe('happy_squint');
    h.run(2);
    expect(h.pet.getState()).toBe('idle');
    expect(h.shown()).toBe('sit');
    expect(h.menuResting()).toBe(true);
    expect(h.heixiu.getSignText()).toBeUndefined();
    h.end();
  });

  it('摸到一半点了坐下或起来：听最后点的', async () => {
    const h = await setup();
    h.pet.onPetHead();
    h.run(0.5);
    h.emit('evt_pet_toggle_seat');
    h.run(2);
    expect(h.shown()).toBe('sit');
    h.pet.onPetHead();
    h.run(0.5);
    h.emit('evt_pet_toggle_seat');
    h.run(2);
    expect(h.shown()).toBe('idle');
    h.end();
  });

  it('自己跳舞时摸头：舞照跳，但会眯眼抖耳朵', async () => {
    const h = await setup();
    (h.director as unknown as { play(a: unknown, d: boolean): boolean }).play(plan(dance), false);
    h.run(0.5);
    h.stopClip.mockClear();
    h.pet.onPetHead();
    expect(h.bones.getCurrentEye()).toBe('happy_squint');
    h.run(2);
    expect(h.bones.getCurrentEye()).toBe('normal');
    expect(h.stopClip).not.toHaveBeenCalled();
    h.end();
  });

  it('在设置里预览动作时摸头：动作不停', async () => {
    const h = await setup();
    h.playClip('dance_cheer');
    h.pet.onPetHead();
    expect(h.bones.getCurrentEye()).toBe('happy_squint');
    h.run(2);
    expect(h.stopClip).not.toHaveBeenCalled();
    h.end();
  });

  it('睡着时摸头：眯眼笑一下接着睡', async () => {
    const h = await setup();
    h.pet.setPerformanceBase('sleep');
    h.pet.onPetHead();
    expect(h.bones.getCurrentEye()).toBe('happy_squint');
    h.run(2);
    expect(h.shown()).toBe('sleep');
    expect(h.bones.getCurrentEye()).toBe('sleepy');
    // 摸着的时候被叫醒：睡眼要一起收掉
    h.pet.onPetHead();
    h.pet.setPerformanceBase('idle');
    expect(h.bones.getCurrentEye()).toBe('normal');
    h.end();
  });

  it('摸到一半被拎起来：“好舒服”马上收掉，只剩吃惊', async () => {
    const h = await setup();
    h.pet.onPetHead();
    h.run(1.2);
    h.motion('drag', null);
    expect(h.heixiu.getSignText()).toBeUndefined();
    expect(h.bones.getCurrentEye()).toBe('shock');
    // 以前摸头的计时还在走，0.4 秒后把吃惊的表情也清掉了
    h.run(0.6);
    expect(h.bones.getCurrentEye()).toBe('shock');
    h.end();
  });

  it('走路时摸头：继续走', async () => {
    const h = await setup();
    h.motion('walk');
    h.pet.onPetHead();
    h.run(2);
    expect(h.shown()).toBe('walk');
    h.motion('idle');
    expect(h.shown()).toBe('idle');
    h.end();
  });
});

function readPublic(path: string): ArrayBuffer {
  const nodeProcess = (
    globalThis as unknown as {
      process: { cwd(): string; getBuiltinModule(name: 'node:fs'): { readFileSync(path: string): Uint8Array } };
    }
  ).process;
  const fs = nodeProcess.getBuiltinModule('node:fs');
  return new Uint8Array(fs.readFileSync(`${nodeProcess.cwd()}/public/${path}`)).slice().buffer;
}

async function realRig() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:mock' });
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} });
  }
  vi.spyOn(THREE.ImageLoader.prototype, 'load').mockImplementation(function (
    this: THREE.ImageLoader, _url: string, onLoad?: (img: HTMLImageElement) => void
  ) {
    const dummy = { width: 1, height: 1 } as unknown as HTMLImageElement;
    if (onLoad) queueMicrotask(() => onLoad(dummy));
    return dummy;
  });
  const rig = await loadVrmRig(readPublic('models/xiaohei-black.vrm'), 'black', {
    vrmaBuffers: {
      idle: readPublic('animations/idle.vrma'),
      clap: readPublic('animations/clap.vrma'),
      dance_step: readPublic('animations/dance_step.vrma'),
    },
  });
  // 有地面能坐（没给椅子模型，用窗沿）
  rig.setDesktopMotion?.({ progress: 0, seatSupport: 'window', airSpeed: 0, impact: 0, facing: 1 });
  const node = (name: string) => rig.root.getObjectByName(name)!;
  const pos = (name: string) => node(name).getWorldPosition(new THREE.Vector3());
  /** 走 seconds 秒，返回这段时间里手一帧最多挪多远（米）、上臂一帧最多转几度 */
  const run = (seconds: number, pose?: PetPoseInput) => {
    let hand = 0;
    let arm = 0;
    const last = { L: { h: pos('handL'), d: new THREE.Vector3() }, R: { h: pos('handR'), d: new THREE.Vector3() } };
    const dir = (s: 'L' | 'R') => pos(`lower_arm${s}`).sub(pos(`upper_arm${s}`)).normalize();
    last.L.d = dir('L');
    last.R.d = dir('R');
    for (let i = 0; i < Math.round(seconds / FRAME); i++) {
      rig.applyPose(clampPoseInput(pose));
      rig.update(FRAME);
      for (const s of ['L', 'R'] as const) {
        const h = pos(`hand${s}`);
        const d = dir(s);
        hand = Math.max(hand, h.distanceTo(last[s].h));
        arm = Math.max(arm, THREE.MathUtils.radToDeg(d.angleTo(last[s].d)));
        last[s] = { h, d };
      }
    }
    return { hand, arm };
  };
  return { rig, run, pos };
}

describe('第 9 轮：真模型上手臂抬起、放下都不跳', () => {
  it('挥手、敬礼：抬起来和放下去，每一帧上臂转不到 10°；姿势照样到位', async () => {
    const { rig, run, pos } = await realRig();
    run(1);
    for (const pose of [{ left_arm: 'wave' }, { right_arm: 'salute' }] as PetPoseInput[]) {
      const side = pose.left_arm ? 'L' : 'R';
      const up = run(1, pose);
      expect(up.arm).toBeLessThan(10); // 以前第一帧就是 34°
      expect(up.hand).toBeLessThan(0.04); // 以前一帧 0.16
      expect(pos(`hand${side}`).y).toBeGreaterThan(pos(`upper_arm${side}`).y + 0.05);
      const down = run(1);
      expect(down.arm).toBeLessThan(10);
      expect(down.hand).toBeLessThan(0.04);
      expect(pos(`hand${side}`).y).toBeLessThan(pos(`upper_arm${side}`).y - 0.08);
    }
    rig.dispose();
  });

  it('想完了放下手：手离开嘴边，中间不跳', async () => {
    const { rig, run, pos } = await realRig();
    run(1);
    rig.setBaseAnim('thinking');
    run(1.5);
    const chin = pos('handR').y;
    rig.setBaseAnim('idle');
    const step = run(0.5);
    expect(step.hand).toBeLessThan(0.025); // 以前 0.035
    expect(pos('handR').y).toBeLessThan(chin - 0.1);
    rig.dispose();
  });

  it('想完了直接拍手：放手的过渡结束时，手不会突然被压下去', async () => {
    const { rig, run } = await realRig();
    run(1);
    rig.setBaseAnim('thinking');
    run(1.2);
    rig.setBaseAnim('idle');
    rig.playClip?.('clap');
    expect(run(1.2).arm).toBeLessThan(12);
    rig.dispose();
  });

  it('坐着时来了问题：慢慢站起来想，不会一下弹直；马上要跳舞也不会丢', async () => {
    const { rig, run, pos } = await realRig();
    rig.setBaseAnim('sit');
    run(1.5);
    const seatedHead = pos('head').y;
    rig.setBaseAnim('thinking');
    run(0.1);
    const early = Math.abs(pos('head').y - seatedHead);
    expect(early).toBeLessThan(0.03);
    rig.setBaseAnim('idle');
    rig.playClip?.('dance_step');
    run(1.2);
    expect(rig.getActiveClip?.()).toBe('dance_step');
    rig.dispose();
  });
});
