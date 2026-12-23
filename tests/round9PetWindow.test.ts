import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 第 9 轮：真的把桌宠窗口跑起来，走一遍“拖文件 → 在聊天中讨论”和默认设置下的久坐提醒。 */

type Listener = { name: string; fn: (e: { payload: unknown }) => void };
const world = vi.hoisted(() => {
  const listeners = new Set<Listener>();
  const handlers: Record<string, (args: any) => unknown> = {};
  const state = { drop: undefined as undefined | ((e: unknown) => void) };
  const fire = (name: string, payload?: unknown) => {
    for (const l of [...listeners]) if (l.name === name) l.fn({ payload: structuredClone(payload) });
  };
  return { listeners, handlers, state, fire };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args?: unknown) => {
    await Promise.resolve();
    return world.handlers[cmd]?.(args);
  },
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: Listener['fn']) => {
    const l = { name, fn };
    world.listeners.add(l);
    return () => world.listeners.delete(l);
  },
  emit: async (name: string, payload?: unknown) => {
    await Promise.resolve();
    world.fire(name, payload);
  },
}));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (cb: (e: unknown) => void) => {
      world.state.drop = cb;
      return () => undefined;
    },
  }),
}));
vi.mock('three', async (original) => ({
  ...(await original<typeof import('three')>()),
  WebGLRenderer: class {
    domElement = document.createElement('canvas');
    info = { render: { triangles: 0 } };
    outputColorSpace = '';
    setPixelRatio() {}
    setClearColor() {}
    setSize() {}
    render() {}
    dispose() {}
    getContext() {
      return {};
    }
  },
}));
vi.mock('../src/scene/silhouette', async (original) => ({
  ...(await original<object>()),
  SilhouetteReader: class {
    read() {
      return [{ id: 'pet', x: 100, y: 100, w: 160, h: 280 }];
    }
    reset() {}
    contextLost() {}
    dispose() {}
  },
}));
vi.mock('../src/scene/vrmRig', async (original) => ({
  ...(await original<object>()),
  loadVrmRig: async () => {
    const THREE = await import('three');
    return {
      kind: 'humanoid', root: new THREE.Group(), update() {}, setBaseAnim() {}, applyPose() {}, setGazeTarget() {},
      setSpeechActive() {}, setExternalSpeechWeight() {}, playClip: () => true, stopClip() {},
      getWorldBounds: () => new THREE.Box3(new THREE.Vector3(-0.3, 0, -0.3), new THREE.Vector3(0.3, 1.4, 0.3)),
      dispose() {},
    };
  },
}));

import { mountChatWindow } from '../src/ui/ChatWindow';

const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let presence: { focus: string; quiet: boolean; watch: string; epoch: number };

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'],
    now: new Date(2026, 11, 22, 14, 0, 0),
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  vi.stubGlobal('fetch', async () => new Response(new ArrayBuffer(8)));
  const settings = {
    humanoid_variant: 'black', fullscreen_mode: 'hide', pet_scale: 1, roam_range: 'compact', roam_frequency: 'low', window_interaction: false,
  };
  presence = { focus: 'auto', quiet: false, watch: 'off', epoch: 0 };
  for (const key of Object.keys(world.handlers)) delete world.handlers[key];
  Object.assign(world.handlers, {
    cmd_get_settings: () => ({ ...settings }),
    cmd_save_settings: () => ({ ...settings }),
    cmd_overlay_ready: () => ({ hidden: false, is_fullscreen: false, settings: { ...settings } }),
    cmd_presence_status: () => ({ ...presence }),
    cmd_list_custom_animations: () => [],
    cmd_shortcut_status: () => ({}),
    cmd_welcome_pending: () => false,
    cmd_input_idle: () => 0,
    cmd_office_badge: () => '',
    cmd_double_click_ms: () => 500,
    cmd_desktop_scene: () => null,
    cmd_desktop_context: () => ({ idle_seconds: 0, music_playing: false }),
    cmd_cloud_status: () => ({ chat_configured: true, model: 'deepseek-flash' }),
    cmd_chat_history: () => ({ conversation_id: null, messages: [] }),
    cmd_chat_conversations: () => [],
    cmd_take_chat_input: () => [],
  });
  localStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
});

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  world.listeners.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function boot() {
  const { bootstrapPetWindow } = await import('../src/petBootstrap');
  const started = bootstrapPetWindow();
  await sleep(3000);
  await started;
  await sleep(500);
}

const bubble = () => {
  const el = document.querySelector<HTMLElement>('button[data-ui="pet-bubble"]');
  return el && el.style.display !== 'none' ? (el.textContent ?? '') : '';
};

describe('拖文件给小黑 → 在聊天中讨论', () => {
  it.each([
    ['聊天窗口没开', false],
    ['聊天窗口已经开着', true],
  ])('%s：文件说明正好放进输入栏一次', async (_name, already) => {
    await boot();
    const chatRoot = document.body.appendChild(document.createElement('div'));
    let close: undefined | (() => void);
    // 照 ui_windows.rs 的样子：内容先排队，再开窗口、通知一声；新窗口加载要时间，准备好了自己来取
    let queue: unknown[] = [];
    world.handlers.cmd_take_chat_input = () => queue.splice(0);
    world.handlers.cmd_open_chat = (args?: { text?: string }) => {
      if (args?.text) queue = [{ kind: 'clipboard', text: args.text }];
      if (!close) setTimeout(() => (close = mountChatWindow(chatRoot)), 300);
      if (args?.text) world.fire('evt_chat_input_pending');
    };
    if (already) {
      (world.handlers.cmd_open_chat as () => void)();
      await sleep(2000);
    }
    world.state.drop!({ payload: { type: 'drop', paths: ['C:\\Users\\me\\作业.docx'] } });
    await sleep(100);
    [...document.querySelectorAll('button')].find((b) => b.textContent === '在聊天中讨论')!.click();
    await sleep(3000);
    expect(chatRoot.querySelector<HTMLTextAreaElement>('[data-ui="text"]')?.value).toBe(
      '我拖给你看这几个本地文件：作业.docx\n路径参考：C:\\Users\\me\\作业.docx',
    );
    close?.();
  });
});

describe('默认的自动专注下，久坐提醒真的会冒出来', () => {
  /** 间隔设 10 分钟，按“同一个窗口停 45 秒就自动专注”跑若干分钟，记下小黑说的久坐提醒 */
  async function run(minutes: number, switchEverySec: number, focus: string): Promise<number[]> {
    localStorage.setItem('xiaohei.care.v1', JSON.stringify({ sedentaryMinutes: 10 }));
    await boot();
    const said: number[] = [];
    let last = '';
    let since = 0;
    for (let s = 0; s < minutes * 60; s++) {
      if (s % switchEverySec === 0) since = s;
      const quiet = focus === 'quiet' || s - since >= 45;
      if (quiet !== presence.quiet || presence.focus !== focus) {
        presence = { ...presence, focus, quiet };
        world.fire('evt_presence_changed', { ...presence });
        world.fire('evt_focus_changed', quiet);
      }
      await sleep(1000);
      const now = bubble();
      if (now !== last && now.includes('伸个懒腰')) said.push(s / 60);
      last = now;
    }
    return said;
  }

  it('每 3 分钟换一次窗口：换窗口那一下说，不在专心的时候插话', async () => {
    const said = await run(26, 180, 'auto');
    expect(said).toHaveLength(2);
    expect(said[0]).toBeGreaterThanOrEqual(12);
    expect(said[0]).toBeLessThan(12.2);
  }, 60_000);

  it('一直不换窗口：多等 10 分钟还没停下来，就轻轻说一句', async () => {
    const said = await run(22, 999_999, 'auto');
    expect(said).toHaveLength(1);
    expect(said[0]).toBeGreaterThan(19);
  }, 60_000);

  it('自己选了“一直专注”：从头安静到尾', async () => {
    expect(await run(45, 180, 'quiet')).toEqual([]);
  }, 60_000);
});
