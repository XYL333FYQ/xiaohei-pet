// 第 5 轮：新用户第一次看到小黑——欢迎气泡和悬停手势提示。
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { PetFSM } from '../src/scene/petFSM';
import { PetDirector } from '../src/scene/petDirector';
import { welcomeMessage } from '../src/scene/welcome';
import { PET_GESTURE_HINT_PAGES } from '../src/ui/petGestureHint';
import MENU_LABELS from '../src/menuLabels.json';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === 'cmd_presence_status') return { quiet: false };
    if (cmd === 'cmd_desktop_scene') return { targets: [], x: 600, y: 800, phase: 'idle', support_id: 'floor-1' };
    return '';
  }),
  listen: vi.fn(async () => () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

async function makeDirector() {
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
      kind: 'humanoid', root: new THREE.Group(), update: vi.fn(), setBaseAnim: vi.fn(), applyPose: vi.fn(),
      setGazeTarget: vi.fn(), setSpeechActive: vi.fn(), getWorldBounds: () => new THREE.Box3(), dispose: vi.fn(),
    }),
  });
  const pet = new PetFSM({ formCoordinator: model, boneController: bones, heixiu });
  const onOpenChat = vi.fn();
  const director = new PetDirector({
    root, pet, bones, model, heixiu, isAvailable: () => true, onOpenChat, onHitboxChange: vi.fn(),
  });
  await director.start();
  const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;
  const dispose = () => {
    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  };
  return { director, bubble, onOpenChat, dispose };
}

describe('新用户第一次见到小黑', () => {
  it('欢迎气泡：整句显示不截断、留足 12 秒读完；点气泡打开聊天；只说一次', async () => {
    const { director, bubble, onOpenChat, dispose } = await makeDirector();
    const message = welcomeMessage({ chat: 'Ctrl+Alt+Shift+C' });
    const shown = vi.fn();
    const start = performance.now();
    // 和 petBootstrap 里首启时说欢迎语的参数一致
    director.speakLocalNotice(message, 12, true, true, shown);
    director.step(0.016, start);
    expect(bubble.style.display).toBe('flex');
    // 最要紧的那句“右键 → 更多 → 入门引导”不能被省略号吃掉
    expect(bubble.textContent).toContain(`「${MENU_LABELS.more} → ${MENU_LABELS.guide}」`);
    expect(bubble.textContent).not.toContain('…');
    expect(shown).toHaveBeenCalledTimes(1);

    // 点小黑本身（会打断动作）不会把欢迎语收掉
    director.interrupt();
    director.step(0.016, start + 11_000);
    expect(bubble.style.display).toBe('flex');

    bubble.click();
    expect(onOpenChat).toHaveBeenCalledOnce();

    director.step(0.016, start + 12_500);
    expect(bubble.style.display).toBe('none');
    // 收起以后不会再冒出来，也不会再记一次“说过了”
    director.step(0.016, start + 13_000);
    director.step(0.016, start + 30_000);
    expect(bubble.style.display).toBe('none');
    expect(shown).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('欢迎语、悬停提示和右键菜单说的是同一套操作', () => {
    const message = welcomeMessage({ chat: 'Ctrl+Alt+Shift+C' });
    expect(message).toContain('双击我');
    expect(PET_GESTURE_HINT_PAGES[0]).toContain('双击聊天');
    expect(PET_GESTURE_HINT_PAGES[0]).toContain('右键菜单');
    expect(message).toContain('右键我');
    // 气泡最多 96 字；快捷键再长一点也放得下
    expect(Array.from(welcomeMessage({ chat: 'Ctrl+Alt+Shift+PageDown' })).length).toBeLessThanOrEqual(96);
  });
});
