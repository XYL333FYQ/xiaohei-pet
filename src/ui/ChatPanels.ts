import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  readCompanionPreferences,
  writeCompanionPreferences,
  type CompanionSignal,
} from '../scene/companion';
import { getSettings, saveSettings, setVariant } from '../bridge/tauriBridge';

import { readLocal, writeLocal } from './localPreferences';

export interface CloudStatus {
  chat_configured: boolean;
  model: string;
}
export interface SavedMemory {
  id: number;
  text: string;
}
type Panel = 'settings' | 'history' | 'watch' | 'onboarding';
interface Presence {
  focus: 'auto' | 'quiet' | 'normal';
  quiet: boolean;
  watch: 'off' | 'active' | 'paused';
  scope: 'window' | 'app' | 'foreground';
  target: string;
  reason: string;
  epoch: number;
  comment?: string;
}
interface Target {
  id: string;
  title: string;
  app: string;
}

const fields = { focus: '前台应用与标题', music: '音乐', power: '电源', idle: '空闲时长' } as const;
const shortcutNames = {
  boss: '隐藏 / 显示',
  clipboard: '剪贴板',
  capture: '框选截图',
  watch: '暂停陪看',
  chat: '聊天',
  office: '办公',
  focus: '专注',
};
const guideSteps = [
  ['和小黑打招呼', '点击小黑打个招呼，按住头部轻轻抚摸。拖动身体可以换位置，右键打开快捷菜单。'],
  ['一起看屏幕', '点击聊天顶部的陪看，选好窗口后开始。托盘可以随时暂停，锁屏或进入专注后需手动恢复。'],
  ['连接聊天模型', '填入自己的 DeepSeek 密钥后可以和小黑聊天。以后也可以在设置里连接。'],
];

const signalInputs = (group: string) =>
  Object.entries(fields)
    .map(
      ([key, label]) => `<label><input type="checkbox" name="${group}" value="${key}">${label}</label>`,
    )
    .join('');

export const PANELS = `<dialog class="xchat-sheet" aria-labelledby="panel-title">
  <header><h2 id="panel-title"></h2><button type="button" data-close>关闭</button></header>
  <section data-panel="history" hidden><button type="button" data-ui="new">新对话</button><nav data-ui="conversations" aria-label="对话历史"></nav></section>
  <section data-panel="settings" hidden>
    <nav class="xchat-tabs" aria-label="设置分类">
      <button data-tab="general">桌面</button><button data-tab="cloud">模型</button><button data-tab="companion">陪伴</button><button data-tab="memory">记忆</button>
    </nav>
    <section data-page="general">
      <label>小黑的发色<select data-field="variant"><option value="black">黑发</option><option value="white">白发</option></select></label>
      <label>全屏时<select data-field="fullscreen"><option value="hide">隐藏小黑</option><option value="corner_mini">缩到角落</option><option value="keep">保持显示</option></select></label>
      <label>角色大小 <output data-field="scale-value"></output><input data-field="scale" type="range" min="0.6" max="1.6" step="0.05"></label>
      <label>专注模式<select data-field="focus"><option value="auto">自动判断</option><option value="quiet">手动专注</option><option value="normal">手动恢复</option></select></label>
      <p data-field="focus-state" class="xchat-focus-state"></p>
      <label><input type="checkbox" data-field="login"> 登录 Windows 时启动</label>
      <details><summary>全局快捷键</summary><div data-field="shortcuts"></div></details>
      <button data-field="guide">重看入门引导</button>
    </section>
    <section data-page="cloud" hidden>
      <form data-cloud>
        <label>DeepSeek API 密钥<input data-field="key" type="password" autocomplete="off" placeholder="未配置"></label>
        <label>默认模型<select data-field="model"><option value="deepseek-flash">DeepSeek Flash</option><option value="deepseek-v4-pro">DeepSeek Pro</option></select></label>
        <div class="xchat-actions"><button class="primary" type="submit">保存</button><button type="button" data-field="test">测试已保存的连接</button><button type="button" data-field="clear">清除密钥</button></div>
      </form>
    </section>
    <section data-page="companion" hidden>
      <label>主动陪伴<select data-field="mode"><option value="events">有事才回应</option><option value="occasional">偶尔主动</option><option value="manual">仅在陪看时回应</option></select></label>
      <fieldset><legend>触发主动回应的事件</legend>${signalInputs('trigger')}</fieldset>
      <fieldset><legend>允许发给模型的桌面信息</legend>${signalInputs('sharing')}</fieldset>
      <label>我明确指令时允许<select data-field="effects"><option value="performance">仅人物动作</option><option value="open">打开或切换应用</option><option value="files">打开应用或委派办公任务</option></select></label>
    </section>
    <section data-page="memory" hidden>
      <label><input type="checkbox" data-field="remember"> 自动记住我的偏好</label>
      <div data-field="memories"></div>
      <form data-memory><label>记忆内容<textarea data-field="memory" maxlength="240" rows="2"></textarea></label>
      <div class="xchat-actions"><button type="submit">保存记忆</button><button type="button" data-field="cancel-memory" hidden>取消编辑</button></div></form>
    </section>
  </section>
  <section data-panel="watch" hidden>
    <p data-field="watch-state"></p>
    <section class="xchat-watch-comment" data-field="watch-comment" hidden><h3>最近的陪看回应</h3><p></p></section>
    <label>陪看范围<select data-field="scope"><option value="window">锁定一个窗口</option><option value="app">跟随选定应用</option><option value="foreground">跟随前台窗口</option></select></label>
    <label data-field="target-label">选择目标<select data-field="target"></select></label>
    <div class="xchat-actions"><button class="primary" data-watch="start">开始陪看</button><button data-watch="pause">暂停</button><button data-watch="resume">恢复</button><button data-watch="stop">结束陪看</button></div>
  </section>
  <section data-panel="onboarding" class="xchat-guide" hidden>
    <small data-field="step"></small><h3 data-field="guide-title"></h3><p data-field="guide-text"></p>
    <div class="xchat-actions"><button class="primary" data-field="next">下一步</button><button data-field="skip">跳过</button></div>
  </section>
  <p data-panel-status role="status"></p>
</dialog>`;

export function mountPanels(root: HTMLElement, onCloud: (status: CloudStatus) => void) {
  const dialog = root.querySelector<HTMLDialogElement>('dialog')!;
  const field = <T extends HTMLElement>(key: string) =>
    dialog.querySelector<T>(`[data-field="${key}"]`)!;
  const element = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const status = element('[data-panel-status]');
  const say = (value: unknown) => {
    status.textContent = value instanceof Error ? value.message : String(value ?? '');
  };
  const watchButton = root.querySelector<HTMLButtonElement>('[data-ui="watch"]')!;
  const rememberKey = 'xiaohei.remember-preferences';
  let presence: Presence | undefined;
  let targetVersion = 0,
    guideStep = 0,
    pageVersion = 0;
  let memoryId: number | undefined;
  let closed = false;
  let cloud: CloudStatus | undefined;
  let openPanel: Panel | undefined;
  let focusBefore: HTMLElement | null = null;
  const disposers: UnlistenFn[] = [];

  function close() {
    if (!dialog.open) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    openPanel = undefined;
    focusBefore?.focus();
  }
  function show(panel: Panel) {
    if (!dialog.open) focusBefore = document.activeElement as HTMLElement | null;
    openPanel = panel;
    ++pageVersion;
    say('');
    dialog.querySelectorAll<HTMLElement>('[data-panel]').forEach((e) => {
      e.hidden = e.dataset.panel !== panel;
    });
    element('#panel-title').textContent = {
      history: '对话历史',
      settings: '设置与记忆',
      watch: '桌面陪看',
      onboarding: '初次见面',
    }[panel];
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    if (panel === 'settings') {
      selectTab('general');
      void loadSettings().catch(say);
    }
    if (panel === 'watch') {
      field<HTMLSelectElement>('scope').value = presence?.scope || 'window';
      renderPresence();
      void updateTargets().catch(say);
    }
    if (panel === 'onboarding') {
      guideStep = 0;
      renderGuide();
    }
    element<HTMLButtonElement>('[data-close]').focus();
  }
  function selectTab(name: string) {
    say('');
    dialog
      .querySelectorAll<HTMLButtonElement>('[data-tab]')
      .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === name)));
    dialog.querySelectorAll<HTMLElement>('[data-page]').forEach((p) => {
      p.hidden = p.dataset.page !== name;
    });
    if (name === 'memory') void loadMemories().catch(say);
  }
  function renderGuide() {
    field('step').textContent = `${guideStep + 1} / ${guideSteps.length}`;
    field('guide-title').textContent = guideSteps[guideStep][0];
    field('guide-text').textContent = guideSteps[guideStep][1];
    field('next').textContent = guideStep === 2 ? '打开模型设置' : '下一步';
    field('skip').textContent = guideStep === 2 ? '稍后设置' : '跳过';
  }
  function setCloud(value: CloudStatus) {
    if (!value || closed) return;
    cloud = value;
    field<HTMLSelectElement>('model').value = value.model;
    field<HTMLInputElement>('key').placeholder = value.chat_configured ? '已保存，留空沿用' : '未配置';
    field<HTMLButtonElement>('clear').disabled = !value.chat_configured;
    field<HTMLButtonElement>('test').disabled = !value.chat_configured;
    onCloud(value);
  }
  function renderPresence(value?: Presence) {
    if (value?.watch && (!presence || value.epoch >= presence.epoch)) presence = value;
    const state = presence?.watch ?? 'off';
    const reason = presence?.reason ?? '';
    watchButton.textContent = { off: '陪看', active: '陪看中', paused: '陪看已暂停' }[state];
    watchButton.setAttribute('aria-pressed', String(state === 'active'));
    field<HTMLSelectElement>('focus').value = presence?.focus ?? 'auto';
    field('focus-state').textContent = presence?.quiet ? '当前正在安静陪伴' : '';
    field('watch-state').textContent =
      state === 'off'
        ? '选择想和小黑一起看的窗口。'
        : [watchButton.textContent, presence?.target, reason].filter(Boolean).join(' · ');
    const comment = field('watch-comment');
    comment.hidden = state === 'off' || !presence?.comment?.trim();
    comment.querySelector('p')!.textContent = presence?.comment || '';
    for (const b of dialog.querySelectorAll<HTMLButtonElement>('[data-watch]')) {
      b.hidden =
        b.dataset.watch === 'start'
          ? state !== 'off'
          : b.dataset.watch === 'stop'
            ? state === 'off'
            : b.dataset.watch === 'pause'
              ? state !== 'active'
              : state !== 'paused';
    }
    field<HTMLSelectElement>('scope').disabled = state !== 'off';
    field<HTMLSelectElement>('target').disabled = state !== 'off';
    field('target-label').hidden = field<HTMLSelectElement>('scope').value === 'foreground';
  }
  async function updateTargets() {
    const version = ++targetVersion;
    const scope = field<HTMLSelectElement>('scope').value;
    field('target-label').hidden = scope === 'foreground';
    if (scope === 'foreground') return;
    const target = field<HTMLSelectElement>('target');
    target.replaceChildren(new Option('最近使用的窗口', ''));
    const targets = await invoke<Target[]>('cmd_watch_targets');
    if (closed || version !== targetVersion || !Array.isArray(targets)) return;
    const apps = new Set<string>();
    for (const item of targets) {
      if (scope === 'app' && apps.has(item.app)) continue;
      apps.add(item.app);
      target.add(new Option(scope === 'app' ? item.app || item.title : item.title || item.app, item.id));
    }
  }
  async function watch(action: string) {
    const scope = field<HTMLSelectElement>('scope').value;
    const targetId = field<HTMLSelectElement>('target').value;
    const state = await invoke<Presence>('cmd_watch_control', {
      action,
      ...(action === 'start'
        ? { scope, ...(targetId && scope !== 'foreground' ? { targetId } : {}) }
        : {}),
    });
    renderPresence(state);
    if (action === 'start') close();
  }
  function renderShortcuts(keys: Record<string, string | null>) {
    if (!keys) return;
    const list = field('shortcuts');
    list.replaceChildren();
    for (const [action, name] of Object.entries(shortcutNames)) {
      const row = document.createElement('form'),
        label = document.createElement('label');
      const key = document.createElement('input'),
        button = document.createElement('button');
      row.className = 'xchat-shortcut';
      label.textContent = name;
      key.value = keys[action] || '';
      key.placeholder = '未绑定';
      label.append(key);
      button.textContent = '保存';
      row.append(label, button);
      list.append(row);
      row.onsubmit = (e) => {
        e.preventDefault();
        button.disabled = true;
        void invoke<Record<string, string | null>>('cmd_set_shortcut', { action, key: key.value.trim() })
          .then((next) => {
            renderShortcuts(next);
            say('快捷键已更新。');
          })
          .catch(say)
          .finally(() => {
            button.disabled = false;
          });
      };
    }
    root.querySelector<HTMLElement>('[data-ui="paste"]')!.title = keys.clipboard || '剪贴板';
    root.querySelector<HTMLElement>('[data-ui="select"]')!.title = keys.capture || '框选截图';
    watchButton.title = keys.watch ? `暂停陪看 · ${keys.watch}` : '管理陪看';
  }
  function renderPreferences() {
    const prefs = readCompanionPreferences();
    field<HTMLSelectElement>('mode').value = prefs.mode;
    field<HTMLSelectElement>('effects').value = prefs.effects;
    const sharing = prefs.sharing ?? Object.keys(fields);
    for (const box of dialog.querySelectorAll<HTMLInputElement>('[name="sharing"],[name="trigger"]'))
      box.checked = (box.name === 'sharing' ? sharing : prefs.signals).includes(
        box.value as CompanionSignal,
      );
    field<HTMLInputElement>('remember').checked = readLocal(rememberKey) !== 'false';
  }
  async function loadSettings() {
    renderPreferences();
    const version = pageVersion;
    await Promise.all([
      getSettings().then((v) => {
        if (!closed && v && version === pageVersion) {
          field<HTMLSelectElement>('variant').value = v.humanoid_variant;
          field<HTMLSelectElement>('fullscreen').value = v.fullscreen_mode;
          field<HTMLInputElement>('scale').value = String(v.pet_scale);
          field('scale-value').textContent = Math.round(v.pet_scale * 100) + '%';
        }
      }),
      invoke<boolean>('cmd_get_autostart').then((v) => {
        if (!closed && version === pageVersion) field<HTMLInputElement>('login').checked = v === true;
      }),
      invoke<Presence>('cmd_presence_status').then(renderPresence),
    ]);
  }
  function resetMemory() {
    memoryId = undefined;
    field<HTMLTextAreaElement>('memory').value = '';
    field('cancel-memory').hidden = true;
  }
  async function loadMemories() {
    const items = await invoke<SavedMemory[]>('cmd_chat_memories');
    if (closed || !Array.isArray(items)) return;
    const list = field('memories');
    list.replaceChildren();
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'xchat-memory-row';
      const text = document.createElement('p');
      text.textContent = item.text;
      const edit = document.createElement('button');
      edit.textContent = '编辑';
      edit.onclick = () => {
        memoryId = item.id;
        const input = field<HTMLTextAreaElement>('memory');
        input.value = item.text;
        field('cancel-memory').hidden = false;
        input.focus();
      };
      const remove = document.createElement('button');
      remove.textContent = '删除';
      remove.onclick = () => {
        remove.disabled = true;
        void invoke('cmd_delete_chat_memory', { id: item.id })
          .then(() => {
            if (memoryId === item.id) resetMemory();
            return loadMemories();
          })
          .catch(say)
          .finally(() => {
            remove.disabled = false;
          });
      };
      row.append(text, edit, remove);
      list.append(row);
    }
    if (!items.length) list.textContent = '还没有保存的记忆。';
  }
  element('[data-memory]').onsubmit = (e) => {
    e.preventDefault();
    const text = field<HTMLTextAreaElement>('memory').value.trim();
    if (text)
      void invoke('cmd_save_chat_memory', { memory: { id: memoryId, text } })
        .then(() => {
          resetMemory();
          return loadMemories();
        })
        .catch(say);
  };
  element('[data-cloud]').onsubmit = (e) => {
    e.preventDefault();
    const input = field<HTMLInputElement>('key');
    const value = input.value.trim();
    void invoke<CloudStatus>('cmd_cloud_configure', {
      settings: { model: field<HTMLSelectElement>('model').value, chat_key: value || undefined },
    })
      .then((next) => {
        if (value === input.value.trim()) input.value = '';
        setCloud(next);
        say('已保存模型配置。');
      })
      .catch(say);
  };
  field('test').onclick = async () => {
    const button = field<HTMLButtonElement>('test');
    button.disabled = true;
    say('正在连接 DeepSeek…');
    try {
      say(await invoke<string>('cmd_cloud_test_connection'));
    } catch (e) {
      say(e);
    } finally {
      button.disabled = !cloud?.chat_configured;
    }
  };
  field('clear').onclick = () => {
    void invoke<CloudStatus>('cmd_cloud_configure', { settings: { chat_key: '' } })
      .then((next) => {
        field<HTMLInputElement>('key').value = '';
        setCloud(next);
        say('密钥已清除。');
      })
      .catch(say);
  };
  const syncAppearance = (request: ReturnType<typeof saveSettings>) => {
    void request
      .then((value) => emit('evt_settings_applied', value))
      .catch(async (error) => {
        await loadSettings();
        say(error);
      });
  };
  field('variant').onchange = () =>
    syncAppearance(setVariant(field<HTMLSelectElement>('variant').value as 'black' | 'white'));
  field('fullscreen').onchange = () =>
    syncAppearance(
      saveSettings({
        fullscreen_mode: field<HTMLSelectElement>('fullscreen').value as 'hide' | 'keep' | 'corner_mini',
      }),
    );
  field('scale').oninput = () => {
    field('scale-value').textContent =
      Math.round(Number(field<HTMLInputElement>('scale').value) * 100) + '%';
  };
  field('scale').onchange = () =>
    syncAppearance(saveSettings({ pet_scale: Number(field<HTMLInputElement>('scale').value) }));
  field('focus').onchange = () => {
    void invoke<Presence>('cmd_set_focus', { mode: field<HTMLSelectElement>('focus').value })
      .then(renderPresence)
      .catch((error) => {
        renderPresence();
        say(error);
      });
  };
  field('login').onchange = () => {
    const box = field<HTMLInputElement>('login');
    box.disabled = true;
    void invoke<boolean>('cmd_set_autostart', { enabled: box.checked })
      .then((v) => {
        box.checked = v;
      })
      .catch((e) => {
        box.checked = !box.checked;
        say(e);
      })
      .finally(() => {
        box.disabled = false;
      });
  };
  field('scope').onchange = () => {
    void updateTargets().catch(say);
  };
  field('remember').onchange = () => {
    writeLocal(rememberKey, String(field<HTMLInputElement>('remember').checked));
  };
  element('[data-page="companion"]').onchange = () => {
    const checked = (name: string) =>
      Array.from(
        dialog.querySelectorAll<HTMLInputElement>(`[name="${name}"]:checked`),
        (b) => b.value as CompanionSignal,
      );
    const prefs = readCompanionPreferences();
    const updated = {
      ...prefs,
      mode: field<HTMLSelectElement>('mode').value as typeof prefs.mode,
      effects: field<HTMLSelectElement>('effects').value as typeof prefs.effects,
      signals: checked('trigger'),
      sharing: checked('sharing'),
    };
    void writeCompanionPreferences(updated).catch(say);
  };
  dialog.querySelectorAll<HTMLButtonElement>('[data-watch]').forEach(
    (b) =>
      (b.onclick = () => {
        b.disabled = true;
        void watch(b.dataset.watch!)
          .catch(say)
          .finally(() => {
            b.disabled = false;
          });
      }),
  );
  dialog.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach(
    (b) =>
      (b.onclick = () => {
        selectTab(b.dataset.tab!);
      }),
  );
  element('[data-close]').onclick = close;
  dialog.addEventListener('close', () => {
    openPanel = undefined;
  });
  field('guide').onclick = () => show('onboarding');
  field('skip').onclick = close;
  field('next').onclick = () => {
    if (guideStep < 2) {
      ++guideStep;
      renderGuide();
    } else {
      show('settings');
      selectTab('cloud');
    }
  };
  field('cancel-memory').onclick = resetMemory;
  const own = (release: UnlistenFn) => {
    if (closed) release();
    else disposers.push(release);
  };
  void listen<Presence>('evt_presence_changed', (e) => renderPresence(e.payload))
    .then(own)
    .catch(say);
  void listen('evt_variant_changed', () => {
    if (openPanel === 'settings') void loadSettings().catch(say);
  })
    .then(own)
    .catch(say);
  void listen('evt_companion_preferences', renderPreferences).then(own).catch(say);
  void invoke<Presence>('cmd_presence_status').then(renderPresence).catch(say);
  void invoke<Record<string, string | null>>('cmd_shortcut_status').then(renderShortcuts).catch(say);
  return {
    show,
    close,
    setCloud,
    memoryEnabled: () => readLocal(rememberKey) !== 'false',
    memoryChanged: () => {
      if (openPanel === 'settings' && !element('[data-page="memory"]').hidden)
        void loadMemories().catch(say);
    },
    dispose: () => {
      closed = true;
      for (const stop of disposers) stop();
    },
  };
}
