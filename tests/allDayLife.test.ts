import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { CompanionController } from '../src/scene/companion';
import { CompanionTimer, type CompanionTimerEvent } from '../src/scene/companionTimer';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { seededRng } from '../src/scene/idleLife';
import { PetFSM } from '../src/scene/petFSM';
import { PetDirector } from '../src/scene/petDirector';
import { SilhouetteReader } from '../src/scene/silhouette';
import type { HumanoidVariant, PetRigAdapter } from '../src/types/protocol';

/**
 * 「开一整天」：睡眠唤醒、几条提醒撞在一起、思考/演出/拖拽/隐藏各种顺序乱来、
 * 切黑白发切到一半反悔、显卡驱动重启。
 */
const tauri = vi.hoisted(() => {
  const listeners = new Map<string, (e: { payload: unknown }) => void>();
  return {
    listeners,
    invoke: vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => {
      if (cmd === 'cmd_presence_status') return { quiet: false, watch: 'off', epoch: 0 };
      if (cmd === 'cmd_desktop_scene') return { targets: [], x: 600, y: 800, phase: 'idle', support_id: 'floor-1' };
      return '';
    }),
    listen: vi.fn(async (event: string, fn: (e: { payload: unknown }) => void) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    }),
    emit: vi.fn(async () => undefined),
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen, emit: tauri.emit }));

let restoreClock: (() => void) | undefined;

afterEach(() => {
  restoreClock?.();
  restoreClock = undefined;
  tauri.listeners.clear();
  document.body.innerHTML = '';
});

interface FakeClip { id: string; loop: boolean }

async function setup() {
  // 时钟自己管：气泡、提醒、吃惊表情都看 performance.now()
  const clock = { now: 1_000 };
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  restoreClock = () => spy.mockRestore();
  tauri.invoke.mockClear();
  const root = document.body.appendChild(document.createElement('div'));
  const scene = new THREE.Scene();
  const heixiu = new HeixiuEffect({ transitionDurationSec: 0 });
  scene.add(heixiu.group);
  const bones = new BoneController();
  const state = { clip: null as FakeClip | null, speaking: false, visible: true, restingCalls: [] as boolean[] };
  const model = new FormCoordinator({
    scene,
    heixiu,
    fetchBuffer: async () => new ArrayBuffer(8),
    loadAdapter: async () => ({
      kind: 'humanoid', root: new THREE.Group(), update: vi.fn(), setBaseAnim: vi.fn(), applyPose: vi.fn(),
      setGazeTarget: vi.fn(),
      setSpeechActive: (on: boolean) => { state.speaking = on; },
      playClip: (id: string, options?: { loop?: boolean }) => {
        state.clip = { id, loop: options?.loop ?? true };
        return true;
      },
      stopClip: () => { state.clip = null; },
      getWorldBounds: () => new THREE.Box3(), dispose: vi.fn(),
    }),
  });
  await model.setVariant('black');
  const pet = new PetFSM({ formCoordinator: model, boneController: bones, heixiu });
  const director = new PetDirector({
    root, pet, bones, model, heixiu,
    isAvailable: () => state.visible,
    onRestingChange: (resting) => state.restingCalls.push(resting),
  });
  await director.start();
  const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;
  const send = (event: string, payload?: unknown): void => tauri.listeners.get(event)?.({ payload });
  const motion = (phase: string, extra: Record<string, unknown> = {}): void =>
    send('evt_desktop_motion', {
      phase, facing: 1, progress: 0, seat_support: null, air_speed: 0, impact: 0, drift: 0,
      active_id: null, result: null, ...extra,
    });
  /** 按 20 FPS 走 seconds 秒 */
  const run = (seconds: number): void => {
    for (let t = 0; t < seconds; t += 0.05) {
      clock.now += 50;
      director.step(0.05, clock.now);
      if (state.visible) pet.step(0.05);
    }
  };
  const setVisible = (visible: boolean): void => {
    state.visible = visible;
    pet.setHidden(!visible);
    director.visibilityChanged();
  };
  const internals = director as unknown as {
    choreography: { running: boolean };
    pending?: unknown;
    heldNotices: unknown[];
    play(action: unknown, direct: boolean): boolean;
  };
  const posed = (): boolean => (pet as unknown as { externalPoseActive: boolean }).externalPoseActive;
  const autonomy = (): unknown =>
    tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_desktop_autonomy').at(-1)?.[1];
  const dispose = (): void => {
    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  };
  return { bubble, send, motion, run, setVisible, internals, posed, autonomy, dispose, state, clock, director, pet, bones, heixiu, model };
}

describe('几条提醒撞在一起', () => {
  it('同时到点的提醒一条条说，不会只剩最后一条', async () => {
    const h = await setup();
    h.director.speakLocalNotice('小黑提醒你：喝水', 5.5, true, true);
    h.director.speakLocalNotice('小黑提醒你：开会', 5.5, true, true);
    h.director.speakLocalNotice('夜深了，早点休息，身体要紧。', 5, false, false, undefined, { keepSec: 120 });
    expect(h.bubble.textContent).toContain('喝水');
    h.run(5.7);
    expect(h.bubble.textContent).toContain('开会');
    h.run(5.7);
    expect(h.bubble.textContent).toContain('夜深了');
    h.run(6);
    expect(h.bubble.style.display).toBe('none');
    h.dispose();
  });

  it('隐藏期间番茄钟响了两次，回来只说最新的那句', async () => {
    const h = await setup();
    h.setVisible(false);
    h.director.speakLocalNotice('专注时间到了！休息 5 分钟，喝口水吧。', 5.5, true, true, undefined, { key: 'pomodoro' });
    h.director.speakLocalNotice('小黑提醒你：开会', 5.5, true, true);
    h.director.speakLocalNotice('休息结束了，准备好就开始下一轮吧。', 5.5, true, true, undefined, { key: 'pomodoro' });
    h.setVisible(true);
    const said: string[] = [];
    for (let i = 0; i < 40; i++) {
      h.run(0.5);
      const text = h.bubble.style.display === 'none' ? '' : h.bubble.textContent ?? '';
      if (text && said.at(-1) !== text) said.push(text);
    }
    expect(said).toHaveLength(2);
    expect(said[0]).toContain('开会');
    expect(said[1]).toContain('休息结束了');
    h.dispose();
  });

  it('提醒刚冒出来就切进全屏，回来会再说一遍；已经读完的不再重复', async () => {
    const h = await setup();
    h.director.speakLocalNotice('小黑提醒你：关火', 5.5, true, true);
    h.run(0.4);
    h.setVisible(false);
    expect(h.bubble.style.display).toBe('none');
    h.setVisible(true);
    h.run(0.1);
    expect(h.bubble.textContent).toContain('关火');
    expect(h.bubble.style.display).toBe('flex');
    h.run(4);
    h.setVisible(false);
    h.setVisible(true);
    h.run(0.1);
    expect(h.bubble.style.display).toBe('none');
    h.dispose();
  });

  it('睡着时来提醒：先醒过来再说，表演收尾也不会把提醒带走', async () => {
    const h = await setup();
    expect(h.internals.play({ base_anim: 'sleep', steps: [{ kind: 'wait', seconds: 3 }] }, false)).toBe(true);
    expect(h.pet.getBaseAnim()).toBe('sleep');
    h.director.speakLocalNotice('小黑提醒你：喝水', 5.5, true, true);
    expect(h.pet.getBaseAnim()).toBe('idle');
    h.run(4);
    expect(h.bubble.style.display).toBe('flex');
    expect(h.bubble.textContent).toContain('喝水');
    h.dispose();
  });
});

describe('思考、拖拽、隐藏的各种撞车', () => {
  it('回复在半空中到了、还没落地就被隐藏：不会一直摆着思考的姿势不走路', async () => {
    const h = await setup();
    h.send('evt_chat_ack', { turn_id: 't1' });
    h.motion('fall');
    h.send('evt_cloud_pet_reply', { turn_id: 't1', speech: '好呀' });
    expect(h.internals.pending).toBeTruthy();
    h.setVisible(false);
    h.motion('idle');
    h.setVisible(true);
    h.run(0.5);
    expect(h.posed()).toBe(false);
    expect(h.pet.getBaseAnim()).toBe('idle');
    expect(h.autonomy()).toEqual({ enabled: true });
    h.dispose();
  });

  it('正在往下掉时按了停止：落地后恢复正常', async () => {
    const h = await setup();
    h.send('evt_chat_ack', { turn_id: 't1' });
    h.motion('fall');
    h.send('evt_chat_cancelled', { turn_id: 't1' });
    h.motion('idle');
    h.run(0.5);
    expect(h.director.isThinking()).toBe(false);
    expect(h.posed()).toBe(false);
    expect(h.pet.getBaseAnim()).toBe('idle');
    expect(h.autonomy()).toEqual({ enabled: true });
    h.dispose();
  });

  it('思考中点它：还是思考的样子，牌子不会变成“你好呀”又消失', async () => {
    const h = await setup();
    h.send('evt_chat_ack', { turn_id: 't1' });
    h.pet.onClick(0);
    h.pet.onClick(100);
    h.run(6);
    expect(h.director.isThinking()).toBe(true);
    expect(h.pet.getBaseAnim()).toBe('thinking');
    expect(h.heixiu.getSignText()).toBe('思考中…');
    h.dispose();
  });

  it('连点拍手时发了消息又取消：不会一直拍下去', async () => {
    const h = await setup();
    h.pet.onClick(0);
    h.pet.onClick(100);
    expect(h.state.clip).toEqual({ id: 'clap', loop: true });
    h.send('evt_chat_ack', { turn_id: 't1' });
    expect(h.state.clip).toBeNull();
    h.send('evt_chat_cancelled', { turn_id: 't1' });
    h.run(1);
    expect(h.state.clip).toBeNull();
    h.dispose();
  });

  it('拖着它的时候回复到了：放下以后再说', async () => {
    const h = await setup();
    h.motion('drag');
    h.send('evt_chat_ack', { turn_id: 't1' });
    h.send('evt_cloud_pet_reply', { turn_id: 't1', speech: '放我下来嘛' });
    h.run(0.5);
    expect(h.bubble.style.display).toBe('none');
    h.motion('fall');
    h.motion('idle');
    h.run(0.1);
    expect(h.bubble.textContent).toContain('放我下来嘛');
    h.dispose();
  });

  it('坐下休息后看全屏再回来还坐着；点它起来时托盘文字跟着变', async () => {
    const h = await setup();
    h.motion('idle', { seat_support: 'floor' });
    h.send('evt_pet_toggle_seat');
    expect(h.state.restingCalls).toEqual([true]);
    h.setVisible(false);
    h.setVisible(true);
    expect(h.director.isResting()).toBe(true);
    expect(h.pet.getBaseAnim()).toBe('sit');
    expect(h.state.restingCalls).toEqual([true]);
    h.director.interrupt(); // 按住小黑
    expect(h.director.isResting()).toBe(false);
    expect(h.state.restingCalls).toEqual([true, false]);
    // 再从托盘点一次，仍然是“坐下”，不会反着来
    h.send('evt_pet_toggle_seat');
    expect(h.director.isResting()).toBe(true);
    expect(h.state.restingCalls).toEqual([true, false, true]);
    h.dispose();
  });

  it('开专注时正说着的番茄钟提示不会被收掉', async () => {
    const h = await setup();
    h.director.speakLocalNotice('开始专注 25 分钟，小黑安静陪你。', 5.5, true, true, undefined, { key: 'pomodoro' });
    h.send('evt_focus_changed', true);
    expect(h.bubble.style.display).toBe('flex');
    h.run(6);
    expect(h.bubble.style.display).toBe('none');
    h.dispose();
  });
});

describe('随机乱来几千步', () => {
  const PHASES = ['idle', 'walk', 'observe', 'sit', 'rise', 'jump', 'fall', 'climb', 'stumble', 'drag'];
  const ACTIONS: unknown[] = [
    { speech: '好呀' },
    { base_anim: 'sleep', steps: [{ kind: 'wait', seconds: 2 }] },
    { clip: 'dance_step', steps: [{ kind: 'say', text: '看我跳', seconds: 2 }] },
    { heixiu: { count: 2, sign_text: '加油' }, steps: [{ kind: 'pose', pose: { left_arm: 'wave' }, seconds: 1 }] },
    { steps: [{ kind: 'jump', target_id: 'win-1', seconds: 1 }, { kind: 'say', text: '到啦' }] },
    { motion_plan: { version: 2, cues: [{ id: 'a', kind: 'clip', clip: 'clap', start_ms: 0, duration_ms: 1500 }] } },
    {},
  ];

  it.each([1, 7, 42, 2026, 31337, 777])('种子 %i：不会卡住、不会留下小牌子、没有坏数', async (seed) => {
    const h = await setup();
    const rng = seededRng(seed);
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rng() * list.length)];
    let turn = 0;
    let quiet = false;
    const turnId = (): string => `t${Math.max(0, turn - Math.floor(rng() * 3))}`;
    const log: string[] = [];

    const check = (): void => {
      const where = `seed ${seed}: ${log.slice(-12).join(' → ')}`;
      for (const value of [h.director.yaw, h.director.tilt, h.director.grabPivot]) {
        expect(Number.isFinite(value), where).toBe(true);
      }
      if (!h.state.visible) {
        expect(h.bubble.style.display, where).toBe('none');
        expect(h.director.isThinking(), where).toBe(false);
      }
      if (h.director.isThinking()) {
        expect(h.pet.getBaseAnim(), where).toBe('thinking');
        expect(h.heixiu.getSignText(), where).toBe('思考中…');
        expect(h.heixiu.getCount(), where).toBe(1);
      } else if (!h.internals.choreography.running && !h.internals.pending) {
        expect(h.pet.getBaseAnim(), where).not.toBe('thinking');
        expect(h.heixiu.getSignText(), where).not.toBe('思考中…');
        expect(h.heixiu.getCount(), where).toBe(0);
        expect(h.posed(), where).toBe(false);
      }
    };

    const ops: Record<string, () => void> = {
      ack: () => h.send('evt_chat_ack', { turn_id: `t${++turn}` }),
      cancel: () => h.send('evt_chat_cancelled', { turn_id: turnId() }),
      reply: () => h.send('evt_cloud_pet_reply', { turn_id: turnId(), speech: rng() < 0.7 ? '收到' : undefined, action: pick(ACTIONS) }),
      ambient: () => { h.internals.play(pick(ACTIONS), false); },
      motion: () => h.motion(pick(PHASES), {
        seat_support: rng() < 0.4 ? 'floor' : null, impact: rng() * 100, drift: rng() * 200 - 100, facing: rng() < 0.5 ? -1 : 1,
      }),
      settleDown: () => h.motion('idle'),
      visibility: () => h.setVisible(!h.state.visible),
      seat: () => h.send('evt_pet_toggle_seat'),
      quiet: () => { quiet = !quiet; h.send('evt_focus_changed', quiet); },
      press: () => {
        if (!h.state.visible) return;
        if (!h.director.isThinking()) h.director.interrupt();
        h.pet.onClick(h.clock.now);
      },
      headRub: () => { if (h.state.visible) h.pet.onPetHead(); },
      reminder: () => h.director.speakLocalNotice(`小黑提醒你：${Math.floor(rng() * 5)}`, 5.5, true, true),
      care: () => h.director.speakLocalNotice('夜深了', 5, false, false, undefined, { keepSec: 120 }),
      office: () => h.send('office-companion', { status: pick(['working', 'waiting', 'completed', 'failed']) }),
      short: () => h.run(0.15),
      long: () => h.run(rng() * 6),
    };
    const names = Object.keys(ops);
    for (let i = 0; i < 500; i++) {
      const name = pick(names);
      log.push(name);
      ops[name]();
      if (i % 5 === 0) await Promise.resolve();
      check();
    }

    // 收场：回到桌面、最后一轮对话结束，过一会儿一切都该归位
    if (!h.state.visible) h.setVisible(true);
    h.motion('idle');
    h.send('evt_chat_cancelled', { turn_id: `t${turn}` });
    for (let i = 0; i < 20; i++) {
      h.run(6);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const where = `seed ${seed} 收场`;
    expect(h.director.isThinking(), where).toBe(false);
    expect(h.internals.choreography.running, where).toBe(false);
    expect(h.internals.heldNotices, where).toHaveLength(0);
    expect(h.bubble.style.display, where).toBe('none');
    expect(h.heixiu.getCount(), where).toBe(0);
    expect(h.heixiu.getSignText(), where).toBeUndefined();
    expect(h.posed(), where).toBe(false);
    expect(h.state.speaking, where).toBe(false);
    expect(h.state.clip?.loop ?? false, where).toBe(false);
    expect(h.autonomy(), where).toEqual({ enabled: !quiet && !h.director.isResting() });
    h.dispose();
    expect(tauri.listeners.size, '监听都取消了').toBe(0);
  });
});

describe('睡眠唤醒与系统时间', () => {
  const at = new Date(2026, 5, 1, 14, 0, 0);

  it('电脑睡过了整轮番茄钟：只说一句结束，不再叫人休息 5 分钟', () => {
    let nowMs = 0;
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ now: () => nowMs, onEvent: (e) => events.push(e) });
    const ctx = { quiet: false, hidden: false, nowDate: at };
    timer.tick(ctx);
    timer.startPomodoro(25, 5);
    nowMs += 3 * 3600_000;
    timer.tick(ctx);
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'idle', remainingSec: 0 });
    expect(events).toHaveLength(2);
    expect(events[1].message).toContain('已经结束了');
    nowMs += 10 * 60_000;
    timer.tick(ctx);
    expect(events).toHaveLength(2);
  });

  it('晚了几秒才发现专注到点，休息时间不会跟着往后拖', () => {
    let nowMs = 0;
    const timer = new CompanionTimer({ now: () => nowMs, onEvent: () => {} });
    const ctx = { quiet: false, hidden: true, nowDate: at };
    timer.tick(ctx);
    timer.startPomodoro(25, 5);
    nowMs += 25 * 60_000 + 12_000;
    timer.tick(ctx);
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'break', remainingSec: 288 });
  });

  it('睡醒后几条提醒一起到点：先到点的先说，久坐和深夜不凑热闹', () => {
    let nowMs = 0;
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ now: () => nowMs, onEvent: (e) => events.push(e) });
    const ctx = { quiet: false, hidden: false, nowDate: new Date(2026, 5, 1, 23, 50, 0) };
    timer.tick(ctx);
    timer.addReminder('开会', 60);
    timer.addReminder('喝水', 5);
    timer.addReminder('明早的事', 600);
    nowMs += 4 * 3600_000;
    timer.tick(ctx);
    expect(events.map((e) => e.message)).toEqual(['小黑提醒你：喝水', '小黑提醒你：开会']);
    expect(timer.listReminders().map((r) => r.label)).toEqual(['明早的事']);
  });

  it('系统时间往回调几个小时：陪看照样两分钟内会再开口', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 5, 1, 14, 0, 0));
      const request = vi.fn(async () => ({}));
      const companion = new CompanionController({
        isVisible: () => true, getScene: () => null, onReply: vi.fn(), request,
        capture: async () => ({ image: 'x', x: 0, y: 0, width: 1, height: 1 }),
      });
      await companion.start();
      companion.setPresence({ watch: 'active', epoch: 1, quiet: false });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(request).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(2026, 5, 1, 6, 0, 0));
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(request.mock.calls.length).toBeGreaterThan(1);
      companion.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('切黑白发切到一半反悔', () => {
  it('变身特效演到一半又切回来：最后留在用户选的那个，另一个模型释放掉', async () => {
    const scene = new THREE.Scene();
    const made = new Map<HumanoidVariant, PetRigAdapter>();
    let finishEffect: () => Promise<void> = async () => {};
    const coordinator = new FormCoordinator({
      scene,
      heixiu: {
        isTransitionActive: () => false,
        playPortalTransition: async () => {},
        // 模拟特效：到一半才换模型
        playTransformTransition: (mid) => new Promise<void>((resolve) => {
          finishEffect = async () => { await mid(); resolve(); };
        }),
      },
      fetchBuffer: async () => new ArrayBuffer(8),
      loadAdapter: async (variant) => {
        const adapter = {
          kind: 'humanoid', root: new THREE.Group(), update: vi.fn(), setBaseAnim: vi.fn(), applyPose: vi.fn(),
          setGazeTarget: vi.fn(), setSpeechActive: vi.fn(), getWorldBounds: () => new THREE.Box3(), dispose: vi.fn(),
        } as unknown as PetRigAdapter;
        made.set(variant, adapter);
        return adapter;
      },
    });
    await coordinator.setVariant('black');
    const toWhite = coordinator.setVariant('white');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(made.has('white')).toBe(true);
    await coordinator.setVariant('black');
    await finishEffect();
    await toWhite;
    expect(coordinator.getVariant()).toBe('black');
    expect(made.get('white')!.dispose).toHaveBeenCalledTimes(1);
    expect(made.get('black')!.dispose).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(1);
    coordinator.dispose();
  });
});

describe('显卡驱动重启（WebGL 上下文丢失再恢复）', () => {
  it('恢复后重新建缓冲，点得到的范围不会停在旧轮廓上', () => {
    let lost = false;
    let generation = 0;
    const gl = {
      PIXEL_PACK_BUFFER: 1, STREAM_READ: 2, RGBA: 3, UNSIGNED_BYTE: 4, SYNC_GPU_COMMANDS_COMPLETE: 5,
      TIMEOUT_EXPIRED: 6, WAIT_FAILED: 7, DRAW_FRAMEBUFFER_BINDING: 8, READ_FRAMEBUFFER: 9,
      isContextLost: () => lost, createBuffer: vi.fn(() => ({ generation })), deleteBuffer: vi.fn(),
      bindBuffer: vi.fn(), bufferData: vi.fn(), getParameter: () => ({}), bindFramebuffer: vi.fn(),
      readPixels: vi.fn(), fenceSync: () => ({}), clientWaitSync: () => 0, deleteSync: vi.fn(), flush: vi.fn(),
      getBufferSubData: vi.fn(),
    };
    const renderer = {
      autoClear: true, getContext: () => gl, getRenderTarget: () => null, setRenderTarget: vi.fn(),
      getClearColor: (out: THREE.Color) => out, getClearAlpha: () => 0, setClearColor: vi.fn(),
      clear: vi.fn(), render: vi.fn(),
    } as unknown as THREE.WebGLRenderer;
    const reader = new SilhouetteReader(renderer, 0.25);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    reader.read(0, scene, camera, 360, 440);
    expect(gl.createBuffer).toHaveBeenCalledTimes(1);

    lost = true;
    reader.contextLost();
    expect(reader.read(100, scene, camera, 360, 440)).toBeNull();
    lost = false;
    generation = 1;
    reader.read(200, scene, camera, 360, 440);
    expect(gl.createBuffer).toHaveBeenCalledTimes(2);
    expect(gl.bufferData).toHaveBeenCalledTimes(2);
    expect(gl.bindBuffer).toHaveBeenCalledWith(gl.PIXEL_PACK_BUFFER, { generation: 1 });
    reader.dispose();
  });
});
