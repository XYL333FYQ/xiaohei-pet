import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { BoneController } from '../src/scene/boneController';
import { FormCoordinator } from '../src/scene/formCoordinator';
import { HeixiuEffect } from '../src/scene/heixiuEffect';
import { PetFSM } from '../src/scene/petFSM';
import { ensureBubbleTheme, PetDirector, plainBubbleText, watchErrorNotice } from '../src/scene/petDirector';
import { welcomeMessage } from '../src/scene/welcome';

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

const tts = vi.hoisted(() => ({ speaking: false }));
vi.mock('../src/scene/tts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/scene/tts')>()),
  isTtsSpeaking: () => tts.speaking,
}));

afterEach(() => {
  tts.speaking = false;
  tauri.listeners.clear();
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('PetDirector adaptive clickable bubble', () => {
  it('shows chat markdown as plain words in the head bubble', () => {
    expect(plainBubbleText('**早安**！看看[这篇](https://example.com)，`npm i` 一下\n## 小结\n- 第一点')).toBe(
      '早安！看看这篇，npm i 一下 小结 第一点'
    );
    expect(plainBubbleText('2*3=6，snake_case 保持原样')).toBe('2*3=6，snake_case 保持原样');
    expect(plainBubbleText('这是*重点*，2*3*4 和 a * b 不动')).toBe('这是重点，2*3*4 和 a * b 不动');
    // 颜文字里的星号保留，同一句里的 Markdown 照样去掉
    expect(plainBubbleText('好耶 (*^▽^*) 今天**很开心**')).toBe('好耶 (*^▽^*) 今天很开心');
    expect(plainBubbleText('✧*。٩(ˊᗜˋ*)و✧*。 *加油*')).toBe('✧*。٩(ˊᗜˋ*)و✧*。 加油');
  });

  it('adapts height without a 112px cap, truncates long text gracefully, reports hitbox, and opens chat on click', async () => {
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
    const onOpenChat = vi.fn().mockResolvedValue(undefined);
    const onHitboxChange = vi.fn();

    const director = new PetDirector({
      root,
      pet,
      bones,
      model,
      heixiu,
      isAvailable: () => true,
      onOpenChat,
      onHitboxChange,
    });
    await director.start();

    const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement | null;
    expect(bubble).not.toBeNull();
    // 第 2 轮：保持按钮身份，读屏念气泡里的话，而不是固定的一句说明
    expect(bubble!.getAttribute('role')).toBeNull();
    expect(bubble!.getAttribute('aria-label')).toBeNull();
    expect(bubble!.getAttribute('aria-live')).toBe('polite');
    expect(bubble!.style.maxHeight).toBe('');
    expect(bubble!.style.display).toBe('none');
    expect(director.bubbleHitbox()).toBeNull();

    // 模拟气泡真实渲染尺寸
    vi.spyOn(bubble!, 'getBoundingClientRect').mockImplementation(() => {
      if (bubble!.style.display === 'none') {
        return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { x: 40, y: 12, width: 280, height: 136, top: 12, left: 40, right: 320, bottom: 148, toJSON: () => ({}) } as DOMRect;
    });

    // 触发超长回复气泡
    const longReply = '这是一段超过九十六个字的完整回复内容，用来验证头顶气泡不会写死在112px高度并会在末尾优雅展示省略号以及引导用户点击打开聊天大窗查看完整历史消息。'.repeat(2);
    director.speakLocalNotice(longReply, 5.5, true);

    expect(bubble!.style.display).toBe('flex');
    expect(bubble!.textContent).toContain('…');
    expect(bubble!.textContent).toContain('点击查看完整回复');
    expect(onHitboxChange).toHaveBeenCalled();
    expect(director.bubbleHitbox()).toEqual({
      id: 'pet-bubble',
      x: 40,
      y: 12,
      w: 280,
      h: 136,
    });

    // pointerdown 不冒泡到舞台，click 触发打开聊天
    const parentDown = vi.fn();
    root.addEventListener('pointerdown', parentDown);
    bubble!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(parentDown).not.toHaveBeenCalled();

    bubble!.click();
    expect(onOpenChat).toHaveBeenCalledOnce();

    // 超过气泡显示时长后隐藏并刷新 hitbox
    onHitboxChange.mockClear();
    director.step(0.016, performance.now() + 10_000);
    expect(bubble!.style.display).toBe('none');
    expect(director.bubbleHitbox()).toBeNull();
    expect(onHitboxChange).toHaveBeenCalledOnce();

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  });

  it('keeps the bubble up while the line is still being read aloud, at most 20 seconds longer', async () => {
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
    const director = new PetDirector({
      root, pet, bones, model, heixiu, isAvailable: () => true, onOpenChat: vi.fn(), onHitboxChange: vi.fn(),
    });
    await director.start();
    const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;
    const start = performance.now();

    director.speakLocalNotice('早上好，今天的天气很适合出门走走，记得带伞哦', 5.5, true);
    tts.speaking = true;
    director.step(0.016, start + 6_000);
    expect(bubble.style.display).toBe('flex');
    tts.speaking = false;
    director.step(0.016, start + 6_100);
    expect(bubble.style.display).toBe('none');

    // 本地提示给的时长太短时，也至少留够读完的时间
    tts.speaking = false;
    const notice = '番茄钟结束啦，起来走一走，喝口水，再回来继续写代码吧';
    director.speakLocalNotice(notice, 1);
    const noticeAt = performance.now();
    director.step(0.016, noticeAt + 1_500);
    expect(bubble.style.display).toBe('flex');
    director.step(0.016, noticeAt + Array.from(notice).length * 75 + 100);
    expect(bubble.style.display).toBe('none');

    director.speakLocalNotice('这句一直没念完', 5.5, true);
    tts.speaking = true;
    director.step(0.016, performance.now() + 5_500 + 60_100);
    expect(bubble.style.display).toBe('none');

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  });

  it('holds pomodoro and reminder notices while Xiaohei is hidden and says them once it is back', async () => {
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
    let visible = false;
    const director = new PetDirector({
      root, pet, bones, model, heixiu, isAvailable: () => visible, onOpenChat: vi.fn(), onHitboxChange: vi.fn(),
    });
    await director.start();
    const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;

    // 老板键隐藏期间番茄钟到点：普通关怀直接丢，番茄钟留着
    director.speakLocalNotice('已经连续对着屏幕很久啦', 5, false);
    director.speakLocalNotice('专注时间到啦！休息 5 分钟喝口水吧~', 5.5, true, true);
    director.step(0.016, performance.now());
    expect(bubble.style.display).toBe('none');

    visible = true;
    director.step(0.016, performance.now());
    expect(bubble.style.display).toBe('flex');
    expect(bubble.textContent).toContain('专注时间到啦');
    expect(bubble.textContent).not.toContain('连续对着屏幕');

    // 说完就清掉，不会再说第二遍
    director.step(0.016, performance.now() + 20_000);
    director.step(0.016, performance.now() + 20_100);
    expect(bubble.style.display).toBe('none');

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  });

  it('keeps the first-run welcome until Xiaohei can be seen, and only then marks it as said', async () => {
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
    let visible = false;
    const director = new PetDirector({
      root, pet, bones, model, heixiu, isAvailable: () => visible, onOpenChat: vi.fn(), onHitboxChange: vi.fn(),
    });
    await director.start();
    const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;

    const shown = vi.fn();
    const message = welcomeMessage({ chat: 'Ctrl+Alt+C' });
    expect(message).toContain('按 Ctrl+Alt+C');
    director.speakLocalNotice(message, 6.5, true, true, shown);
    director.step(0.016, performance.now());
    // 全屏或老板键隐藏着：不说，也不记成“说过了”
    expect(bubble.style.display).toBe('none');
    expect(shown).not.toHaveBeenCalled();

    visible = true;
    director.step(0.016, performance.now());
    expect(bubble.textContent).toContain('你好呀，我是小黑');
    expect(shown).toHaveBeenCalledTimes(1);

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  });

  it('positions the frosted office micro-bubble right above Xiaohei head with pointer and dodges speech bubbles', async () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 440 });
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
      root,
      pet,
      bones,
      model,
      heixiu,
      isAvailable: () => true,
    });
    await director.start();

    const buttons = root.querySelectorAll<HTMLButtonElement>('button');
    const speechBubble = buttons[0];
    const officeBadge = buttons[1];
    expect(officeBadge.title).toContain('整理文件');

    vi.spyOn(speechBubble, 'getBoundingClientRect').mockImplementation(() =>
      speechBubble.style.display === 'none'
        ? ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect)
        : ({ x: 40, y: 12, width: 280, height: 220, top: 12, left: 40, right: 320, bottom: 232, toJSON: () => ({}) } as DOMRect),
    );
    vi.spyOn(officeBadge, 'getBoundingClientRect').mockImplementation(() => ({
      x: 100,
      y: 200,
      width: 140,
      height: 28,
      top: 200,
      left: 100,
      right: 240,
      bottom: 228,
      toJSON: () => ({}),
    } as DOMRect));

    tauri.listeners.get('evt_office_badge')?.({ payload: 'waiting' });
    expect(officeBadge.style.display).toBe('inline-flex');
    expect(officeBadge.textContent).toContain('等你确认');
    expect(officeBadge.style.bottom).toBe('212px');
    // 小三角和徽章同一套颜色，深色模式下不会留一个白色尖角
    const pointer = officeBadge.lastElementChild as HTMLElement;
    expect(pointer.style.background).toContain('var(--xh-bubble-bg)');
    expect(officeBadge.style.cssText).not.toMatch(/rgba\(250|rgba\(15, ?23, ?42/);

    // 当超高发言气泡占据顶部 12..232px 时，officeBadge 自动降位避让至发言气泡下方安全位置
    director.speakLocalNotice('这是一段很长的说话内容测试避让逻辑', 5.5, true);
    expect(parseInt(officeBadge.style.bottom, 10)).toBeLessThan(212);

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
    root.remove();
  });
});

describe('bubble theme', () => {
  it('follows the system light and dark mode with one shared style tag', () => {
    ensureBubbleTheme();
    ensureBubbleTheme();
    const tags = document.head.querySelectorAll('#xh-bubble-theme');
    expect(tags.length).toBe(1);
    const css = tags[0].textContent ?? '';
    expect(css).toContain('prefers-color-scheme: dark');
    expect(css).toContain('--xh-bubble-bg');
    // 每个颜色变量在浅色和深色里都要有值（拖文件进来时的提示卡片也用这一套）
    const [light, dark] = css.split('prefers-color-scheme: dark');
    for (const name of ['text', 'muted', 'bg', 'border', 'shadow', 'accent', 'raised']) {
      expect(light).toContain(`--xh-bubble-${name}:`);
      expect(dark).toContain(`--xh-bubble-${name}:`);
    }
  });
});

describe('welcomeMessage', () => {
  it('names the chat shortcut that is really registered, or only double-click when none is', () => {
    expect(welcomeMessage({ chat: 'Alt+C' })).toBe('你好呀，我是小黑！双击我或按 Alt+C 就能聊天。想看怎么玩，右键我，选「更多 → 入门引导」。');
    expect(welcomeMessage({ chat: null })).toBe('你好呀，我是小黑！双击我就能聊天。想看怎么玩，右键我，选「更多 → 入门引导」。');
    expect(welcomeMessage({})).not.toContain('Alt+C');
  });
});

describe('watchErrorNotice', () => {
  it('says watch could not reach the cloud and keeps the reason short', () => {
    expect(watchErrorNotice(new Error('401 API Key 无效'))).toBe('陪看没能连上模型：401 API Key 无效');
    expect(watchErrorNotice(undefined)).toContain('请到「设置 → 模型」看看 API Key');
    expect(Array.from(watchErrorNotice('x'.repeat(500))).length).toBeLessThan(80);
  });

  it('“文件那边要你确认”这类提示，点气泡打开整理文件窗口；之后的普通回复点了还是开聊天', async () => {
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
    const onOpenChat = vi.fn().mockResolvedValue(undefined);
    const director = new PetDirector({
      root, pet, bones, model, heixiu, isAvailable: () => true, onOpenChat, onHitboxChange: vi.fn(),
    });
    await director.start();
    const bubble = root.querySelector('button[data-ui="pet-bubble"]') as HTMLButtonElement;

    tauri.listeners.get('office-companion')!({ payload: { status: 'waiting' } });
    expect(bubble.style.display).toBe('flex');
    expect(bubble.textContent).toContain('文件那边有一步要你确认');
    tauri.invoke.mockClear();
    bubble.click();
    expect(tauri.invoke).toHaveBeenCalledWith('office_open');
    expect(onOpenChat).not.toHaveBeenCalled();

    director.speakLocalNotice('今天也要记得喝水', 3, true);
    bubble.click();
    expect(onOpenChat).toHaveBeenCalledOnce();

    director.dispose();
    pet.dispose();
    model.dispose();
    heixiu.dispose();
  });
});
