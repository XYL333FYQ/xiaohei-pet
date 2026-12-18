import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  ChevronDown,
  ChevronRight,
  Clapperboard,
  FolderOpen,
  KeyRound,
  Keyboard,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { getSettings, saveSettings, setVariant } from '../../bridge/tauriBridge';
import {
  BUILTIN_VRMA_CLIPS,
  type CustomAnimationInfo,
} from '../../scene/animationRegistry';
import {
  readCompanionPreferences,
  writeCompanionPreferences,
  type CompanionPreferences,
  type CompanionSignal,
} from '../../scene/companion';
import { interactionSoundDescription, isSoundMuted, setSoundMuted } from '../../scene/soundEffects';
import { memoryCapacityInfo } from './memoryCapacity';
import { MAX_PET_SCALE, MIN_PET_SCALE } from '../desktopOverlayUtils';
import {
  isTtsEnabled,
  isTtsSupported,
  setTtsEnabled,
} from '../../scene/tts';
import type {
  AppSettings,
  FullscreenMode,
  HumanoidVariant,
  RoamFrequency,
  RoamRange,
} from '../../types/protocol';
import {
  DEEPSEEK_PRESET_MODELS,
  DEFAULT_DEEPSEEK_BASE_URL,
  type CloudStatus,
  type PresenceState,
  type SavedMemory,
  type SettingsTab,
} from '../chatTypes';
import {
  AppleSelect,
  AppleSwitch,
  ModalSheet,
  SegmentedControl,
} from '../components/ApplePrimitives';
import { readLocal, writeLocal } from '../localPreferences';
import {
  REMEMBER_PREFS_KEY,
  SHORTCUT_NAMES,
  SIGNAL_FIELDS,
} from './shared';
/* ------------------ 3. 设置与记忆弹层 ------------------ */

interface SettingsSheetProps {
  open: boolean;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  cloud: CloudStatus;
  onCloudChange: (status: CloudStatus) => void;
  presence: PresenceState;
  onPresenceUpdate: (state: PresenceState) => void;
  shortcuts: Record<string, string | null>;
  onShortcutsUpdate: (next: Record<string, string | null>) => void;
  memoryRefreshToken: number;
  onClose: () => void;
  onOpenOnboarding: () => void;
}

export const SettingsSheet: React.FC<SettingsSheetProps> = ({
  open,
  activeTab,
  onTabChange,
  cloud,
  onCloudChange,
  presence,
  onPresenceUpdate,
  shortcuts,
  onShortcutsUpdate,
  memoryRefreshToken,
  onClose,
  onOpenOnboarding,
}) => {
  const [statusMsg, setStatusMsg] = useState('');

  // 桌面与系统设置
  const [settings, setSettings] = useState<AppSettings>({
    humanoid_variant: 'black',
    fullscreen_mode: 'hide',
    pet_scale: 1,
    roam_range: 'normal',
    roam_frequency: 'medium',
    window_interaction: true,
  });
  const [scaleDraft, setScaleDraft] = useState(1);
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(!isSoundMuted());
  const [ttsEnabled, setTtsEnabledState] = useState(isTtsEnabled);
  const ttsSupported = isTtsSupported();
  const [shortcutsExpanded, setShortcutsExpanded] = useState(false);
  const [shortcutDrafts, setShortcutDrafts] = useState<Record<string, string>>({});
  const [shortcutBusyKey, setShortcutBusyKey] = useState<string | null>(null);
  const [customAnimations, setCustomAnimations] = useState<CustomAnimationInfo[]>([]);
  const [animBusy, setAnimBusy] = useState(false);

  // 模型配置
  const [baseUrlInput, setBaseUrlInput] = useState(cloud.base_url || DEFAULT_DEEPSEEK_BASE_URL);
  const [modelInput, setModelInput] = useState(cloud.model || 'deepseek-flash');
  const [keyInput, setKeyInput] = useState('');
  const [cloudBusy, setCloudBusy] = useState(false);

  // 陪伴偏好
  const [prefs, setPrefs] = useState<CompanionPreferences>(() => readCompanionPreferences());

  // 记忆管理
  const [rememberEnabled, setRememberEnabled] = useState(() => readLocal(REMEMBER_PREFS_KEY) !== 'false');
  const [memories, setMemories] = useState<SavedMemory[]>([]);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [editingMemoryId, setEditingMemoryId] = useState<number | undefined>(undefined);
  const [memoryBusy, setMemoryBusy] = useState(false);

  const loadVersionRef = useRef(0);

  useEffect(() => {
    setBaseUrlInput(cloud.base_url || DEFAULT_DEEPSEEK_BASE_URL);
    setModelInput(cloud.model || 'deepseek-flash');
  }, [cloud.base_url, cloud.model]);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const key of Object.keys(SHORTCUT_NAMES)) {
      next[key] = shortcuts[key] || '';
    }
    setShortcutDrafts(next);
  }, [shortcuts]);

  const loadGeneralData = async () => {
    const rev = ++loadVersionRef.current;
    setPrefs(readCompanionPreferences());
    setSoundEnabled(!isSoundMuted());
    setTtsEnabledState(isTtsEnabled());
    await Promise.all([
      getSettings()
        .then((v) => {
          if (rev === loadVersionRef.current && v) {
            setSettings(v);
            setScaleDraft(Math.min(MAX_PET_SCALE, v.pet_scale));
          }
        })
        .catch(() => undefined),
      invoke<boolean>('cmd_get_autostart')
        .then((v) => {
          if (rev === loadVersionRef.current) setAutostart(v === true);
        })
        .catch(() => undefined),
      invoke<PresenceState>('cmd_presence_status')
        .then((p) => {
          if (rev === loadVersionRef.current && p) onPresenceUpdate(p);
        })
        .catch(() => undefined),
      invoke<CustomAnimationInfo[]>('cmd_list_custom_animations', { notify: false })
        .then((items) => {
          if (rev === loadVersionRef.current && Array.isArray(items)) {
            setCustomAnimations(items);
          }
        })
        .catch(() => undefined),
    ]);
  };

  const loadMemories = async () => {
    try {
      const items = await invoke<SavedMemory[]>('cmd_chat_memories');
      if (Array.isArray(items)) setMemories(items);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!open) return;
    setStatusMsg('');
    void loadGeneralData();
  }, [open]);

  useEffect(() => {
    let cancelled = false;
    const unlistenFns: UnlistenFn[] = [];
    const own = (stop: UnlistenFn) => {
      if (cancelled) stop();
      else unlistenFns.push(stop);
    };

    void listen('evt_variant_changed', () => {
      if (open) void loadGeneralData();
    })
      .then(own)
      .catch(() => undefined);

    void listen('evt_companion_preferences', () => {
      setPrefs(readCompanionPreferences());
    })
      .then(own)
      .catch(() => undefined);

    void listen<CustomAnimationInfo[]>('evt_animations_updated', ({ payload }) => {
      if (Array.isArray(payload)) {
        setCustomAnimations(payload);
      }
    })
      .then(own)
      .catch(() => undefined);

    return () => {
      cancelled = true;
      for (const stop of unlistenFns) stop();
    };
  }, [open]);

  useEffect(() => {
    if (open && activeTab === 'memory') {
      void loadMemories();
    }
  }, [open, activeTab, memoryRefreshToken]);

  const handleRescanAnimations = async () => {
    setAnimBusy(true);
    setStatusMsg('');
    try {
      const items = await invoke<CustomAnimationInfo[]>('cmd_list_custom_animations', {
        notify: true,
      });
      const list = Array.isArray(items) ? items : [];
      setCustomAnimations(list);
      setStatusMsg(
        `动作库已刷新：内置 ${BUILTIN_VRMA_CLIPS.length} 个，自定义 ${list.length} 个。`
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setAnimBusy(false);
    }
  };

  const handleOpenLogDir = async () => {
    setStatusMsg('');
    try {
      await invoke<string>('cmd_open_log_dir');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenAnimationsDir = async () => {
    setStatusMsg('');
    try {
      await invoke<string>('cmd_open_animations_dir');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const applyAppearanceChange = async (request: Promise<AppSettings>) => {
    try {
      const next = await request;
      setSettings(next);
      setScaleDraft(Math.min(MAX_PET_SCALE, next.pet_scale));
      await emit('evt_settings_applied', next);
    } catch (err) {
      await loadGeneralData();
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveCloud = async (e: React.FormEvent) => {
    e.preventDefault();
    setCloudBusy(true);
    setStatusMsg('');
    try {
      const trimmedKey = keyInput.trim();
      const next = await invoke<CloudStatus>('cmd_cloud_configure', {
        settings: {
          base_url: baseUrlInput.trim() || DEFAULT_DEEPSEEK_BASE_URL,
          model: modelInput.trim() || 'deepseek-flash',
          chat_key: trimmedKey || undefined,
        },
      });
      setKeyInput('');
      onCloudChange(next);
      setStatusMsg('已保存模型配置。');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleTestCloud = async () => {
    setCloudBusy(true);
    setStatusMsg('正在连接模型服务…');
    try {
      const msg = await invoke<string>('cmd_cloud_test_connection');
      setStatusMsg(msg);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleClearCloudKey = async () => {
    setCloudBusy(true);
    setStatusMsg('');
    try {
      const next = await invoke<CloudStatus>('cmd_cloud_configure', {
        settings: { chat_key: '' },
      });
      setKeyInput('');
      onCloudChange(next);
      setStatusMsg('密钥已清除。');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const updateCompanion = (patch: Partial<CompanionPreferences>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    void writeCompanionPreferences(next).catch((err) =>
      setStatusMsg(err instanceof Error ? err.message : String(err))
    );
  };

  const toggleSignal = (group: 'signals' | 'sharing', signal: CompanionSignal) => {
    const currentList = group === 'sharing' ? prefs.sharing ?? SIGNAL_FIELDS.map((s) => s.key) : prefs.signals;
    const exists = currentList.includes(signal);
    const nextList = exists ? currentList.filter((s) => s !== signal) : [...currentList, signal];
    updateCompanion(group === 'sharing' ? { sharing: nextList } : { signals: nextList });
  };

  const handleSaveMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = memoryDraft.trim();
    if (!text) return;
    setMemoryBusy(true);
    setStatusMsg('');
    try {
      await invoke('cmd_save_chat_memory', { memory: { id: editingMemoryId, text } });
      setEditingMemoryId(undefined);
      setMemoryDraft('');
      await loadMemories();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setMemoryBusy(false);
    }
  };

  const handleDeleteMemory = async (memId: number) => {
    setMemoryBusy(true);
    setStatusMsg('');
    try {
      await invoke('cmd_delete_chat_memory', { id: memId });
      if (editingMemoryId === memId) {
        setEditingMemoryId(undefined);
        setMemoryDraft('');
      }
      await loadMemories();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setMemoryBusy(false);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      panelName="settings"
      title="设置与记忆"
      wide
      footer={
        statusMsg ? (
          <p role="status" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {statusMsg}
          </p>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <SegmentedControl
          ariaLabel="设置分类"
          dataPrefix="tab"
          value={activeTab}
          onChange={(tab) => {
            setStatusMsg('');
            onTabChange(tab);
          }}
          options={[
            { value: 'general', label: '桌面' },
            { value: 'cloud', label: '模型' },
            { value: 'companion', label: '陪伴' },
            { value: 'memory', label: '记忆' },
          ]}
        />

        {/* -------- 桌面页 -------- */}
        {activeTab === 'general' && (
          <section data-page="general" className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-[12.5px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>小黑的发色</span>
              <SegmentedControl
                ariaLabel="小黑的发色"
                dataPrefix="variant"
                value={settings.humanoid_variant}
                onChange={(nextVariant) =>
                  void applyAppearanceChange(setVariant(nextVariant as HumanoidVariant))
                }
                options={[
                  { value: 'black', label: '黑发小黑' },
                  { value: 'white', label: '白发小黑' },
                ]}
              />
            </div>

            <div className="flex flex-col gap-1.5 text-[12.5px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>全屏时</span>
              <SegmentedControl
                ariaLabel="全屏行为"
                dataPrefix="fullscreen"
                value={settings.fullscreen_mode}
                onChange={(mode) =>
                  void applyAppearanceChange(
                    saveSettings({ fullscreen_mode: mode as FullscreenMode })
                  )
                }
                options={[
                  { value: 'hide', label: '隐藏小黑' },
                  { value: 'corner_mini', label: '缩到角落' },
                  { value: 'keep', label: '保持显示' },
                ]}
              />
            </div>

            <div
              className="rounded-[12px] border px-3 py-2.5"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
            >
              <div className="flex items-center justify-between text-[12.5px] font-medium">
                <span>角色大小</span>
                <output data-field="scale-value" className="tabular-nums" style={{ color: 'var(--accent)' }}>
                  {Math.round(scaleDraft * 100)}%
                </output>
              </div>
              <input
                data-field="scale"
                type="range"
                min={MIN_PET_SCALE}
                max={MAX_PET_SCALE}
                step={0.05}
                value={scaleDraft}
                onChange={(e) => setScaleDraft(Number(e.target.value))}
                onMouseUp={() => void applyAppearanceChange(saveSettings({ pet_scale: scaleDraft }))}
                onPointerUp={() => void applyAppearanceChange(saveSettings({ pet_scale: scaleDraft }))}
                onKeyUp={() => void applyAppearanceChange(saveSettings({ pet_scale: scaleDraft }))}
                onBlur={() => {
                  if (scaleDraft !== settings.pet_scale) {
                    void applyAppearanceChange(saveSettings({ pet_scale: scaleDraft }));
                  }
                }}
                className="mt-2 w-full accent-[var(--accent)]"
              />
            </div>

            {/* 行为风格预设与自定义自由度 */}
            {(() => {
              const range = settings.roam_range ?? 'normal';
              const freq = settings.roam_frequency ?? 'medium';
              const winInteract = settings.window_interaction !== false;
              const currentPreset =
                range === 'compact' && freq === 'low' && !winInteract && prefs.mode === 'manual'
                  ? 'quiet_buddy'
                  : range === 'normal' && freq === 'medium' && winInteract && prefs.mode === 'events'
                    ? 'daily'
                    : range === 'wide' && freq === 'high' && winInteract && prefs.mode === 'occasional'
                      ? 'lively'
                      : 'custom';
              const applyBehaviorPreset = (preset: 'quiet_buddy' | 'daily' | 'lively') => {
                if (preset === 'quiet_buddy') {
                  void applyAppearanceChange(
                    saveSettings({ roam_range: 'compact', roam_frequency: 'low', window_interaction: false })
                  );
                  updateCompanion({ mode: 'manual' });
                } else if (preset === 'daily') {
                  void applyAppearanceChange(
                    saveSettings({ roam_range: 'normal', roam_frequency: 'medium', window_interaction: true })
                  );
                  updateCompanion({ mode: 'events' });
                } else {
                  void applyAppearanceChange(
                    saveSettings({ roam_range: 'wide', roam_frequency: 'high', window_interaction: true })
                  );
                  updateCompanion({ mode: 'occasional' });
                }
              };

              return (
                <div
                  data-section="behavior-freedom"
                  className="flex flex-col gap-2.5 rounded-[12px] border p-3"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium">活动自由度与桌面互动</span>
                    <span
                      className="rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        background: currentPreset === 'custom' ? 'var(--bg-subtle)' : 'var(--accent-soft)',
                        color: currentPreset === 'custom' ? 'var(--text-secondary)' : 'var(--accent)',
                      }}
                    >
                      {currentPreset === 'quiet_buddy'
                        ? '安静伴读'
                        : currentPreset === 'daily'
                          ? '日常陪伴'
                          : currentPreset === 'lively'
                            ? '活泼探索'
                            : '自定义'}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    {[
                      { id: 'quiet_buddy' as const, title: '安静伴读', hint: '不爬窗少打扰' },
                      { id: 'daily' as const, title: '日常陪伴', hint: '适度逛逛窗口' },
                      { id: 'lively' as const, title: '活泼探索', hint: '全屏跑酷常互动' },
                    ].map((preset) => {
                      const active = currentPreset === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-preset={preset.id}
                          onClick={() => applyBehaviorPreset(preset.id)}
                          className="flex flex-col items-start rounded-[10px] border px-2.5 py-2 text-left transition-colors"
                          style={{
                            borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                            background: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                          }}
                        >
                          <span
                            className="text-[12px] font-semibold"
                            style={{ color: active ? 'var(--accent)' : 'var(--text-primary)' }}
                          >
                            {preset.title}
                          </span>
                          <span className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-secondary)' }}>
                            {preset.hint}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col gap-1 text-[12px] font-medium">
                    <span style={{ color: 'var(--text-secondary)' }}>活动范围</span>
                    <SegmentedControl
                      ariaLabel="活动范围"
                      dataPrefix="roam-range"
                      value={range}
                      onChange={(val) =>
                        void applyAppearanceChange(saveSettings({ roam_range: val as RoamRange }))
                      }
                      options={[
                        { value: 'compact', label: '留守附近' },
                        { value: 'normal', label: '常规桌面' },
                        { value: 'wide', label: '全屏漫游' },
                      ]}
                    />
                  </div>

                  <div className="flex flex-col gap-1 text-[12px] font-medium">
                    <span style={{ color: 'var(--text-secondary)' }}>走动与探索频率</span>
                    <SegmentedControl
                      ariaLabel="走动与探索频率"
                      dataPrefix="roam-freq"
                      value={freq}
                      onChange={(val) =>
                        void applyAppearanceChange(saveSettings({ roam_frequency: val as RoamFrequency }))
                      }
                      options={[
                        { value: 'low', label: '安静少动' },
                        { value: 'medium', label: '适中' },
                        { value: 'high', label: '活泼好动' },
                      ]}
                    />
                  </div>

                  <AppleSwitch
                    label="爬上 / 跳上桌面窗口"
                    description="允许小黑自主攀爬或传送至其他应用窗口顶边坐着陪你，窗口移走后自动落回"
                    checked={winInteract}
                    dataField="window-interaction"
                    onChange={(enabled) =>
                      void applyAppearanceChange(saveSettings({ window_interaction: enabled }))
                    }
                  />

                  <div className="flex items-center justify-between pt-0.5 text-[11.5px]">
                    <span style={{ color: 'var(--text-tertiary)' }}>
                      还想调节看屏感知与主动交流？
                    </span>
                    <button
                      type="button"
                      data-action="goto-companion-tab"
                      onClick={() => onTabChange('companion')}
                      className="font-medium hover:underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      去「陪伴」细调 ›
                    </button>
                  </div>
                </div>
              );
            })()}

            <div className="flex flex-col gap-1.5 text-[12.5px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>专注模式</span>
              <SegmentedControl
                ariaLabel="专注模式"
                dataPrefix="focus"
                value={presence.focus ?? 'auto'}
                onChange={(mode) => {
                  void invoke<PresenceState>('cmd_set_focus', { mode })
                    .then(onPresenceUpdate)
                    .catch((err) => setStatusMsg(err instanceof Error ? err.message : String(err)));
                }}
                options={[
                  { value: 'auto', label: '自动判断' },
                  { value: 'quiet', label: '手动专注' },
                  { value: 'normal', label: '手动恢复' },
                ]}
              />
              {presence.quiet && (
                <p data-field="focus-state" className="text-[11.5px]" style={{ color: 'var(--accent)' }}>
                  当前正在安静陪伴
                </p>
              )}
            </div>

            <AppleSwitch
              label="交互轻音效"
              description={interactionSoundDescription()}
              checked={soundEnabled}
              dataField="sound-enabled"
              onChange={(enabled) => {
                setSoundEnabled(enabled);
                setSoundMuted(!enabled);
              }}
            />

            <AppleSwitch
              label="语音朗读回复（实验）"
              description={
                ttsSupported
                  ? '气泡开口时同步驱动口型与本地系统语音（默认关闭）'
                  : '当前环境不支持 Web Speech 语音合成'
              }
              checked={ttsEnabled}
              disabled={!ttsSupported}
              dataField="tts-enabled"
              onChange={(enabled) => {
                setTtsEnabledState(enabled);
                setTtsEnabled(enabled);
              }}
            />

            <AppleSwitch
              label="登录 Windows 时启动"
              checked={autostart}
              disabled={autostartBusy}
              dataField="login"
              onChange={(enabled) => {
                setAutostartBusy(true);
                setAutostart(enabled);
                void invoke<boolean>('cmd_set_autostart', { enabled })
                  .then((v) => setAutostart(v))
                  .catch((err) => {
                    setAutostart(!enabled);
                    setStatusMsg(err instanceof Error ? err.message : String(err));
                  })
                  .finally(() => setAutostartBusy(false));
              }}
            />

            <div
              data-section="animations"
              className="flex flex-col gap-2.5 rounded-[12px] border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-[13px] font-medium">
                  <Clapperboard className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                  <span>动作库</span>
                </span>
                <span
                  data-field="anim-counts"
                  className="rounded-full px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums"
                  style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
                >
                  内置 {BUILTIN_VRMA_CLIPS.length} 个 · 自定义 {customAnimations.length} 个
                </span>
              </div>
              {customAnimations.length > 0 ? (
                <div className="flex flex-wrap gap-1.5" data-field="custom-anim-list">
                  {customAnimations.slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      data-action={`preview-anim-${item.id}`}
                      title={`点击让小黑试跳「${item.label}」`}
                      onClick={() => {
                        void emit('evt_preview_animation', { clipId: item.id }).catch(() => undefined);
                        setStatusMsg(`已发送动作预览：${item.label}`);
                      }}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] transition-colors hover:opacity-80"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--bg-elevated)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Play className="h-2.5 w-2.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      <span>{item.label}</span>
                      <code className="font-mono text-[10.5px]" style={{ color: 'var(--text-secondary)' }}>
                        {item.id}
                      </code>
                    </button>
                  ))}
                  {customAnimations.length > 6 && (
                    <span className="px-1.5 py-0.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      +{customAnimations.length - 6} 个
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  将 <code className="font-mono">.vrma</code> 动作文件放入目录并点击「重新扫描」，即可直接在聊天中让小黑表演。
                </p>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-action="open-animations-dir"
                  onClick={() => void handleOpenAnimationsDir()}
                  className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>打开动作文件夹</span>
                </button>
                <button
                  type="button"
                  data-action="rescan-animations"
                  disabled={animBusy}
                  onClick={() => void handleRescanAnimations()}
                  className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5${animBusy ? ' animate-spin' : ''}`} />
                  <span>{animBusy ? '扫描中…' : '重新扫描'}</span>
                </button>
              </div>
            </div>

            <div
              className="overflow-hidden rounded-[12px] border"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <button
                type="button"
                onClick={() => setShortcutsExpanded((v) => !v)}
                className="flex w-full items-center justify-between px-3 py-2.5 text-[13px] font-medium"
                style={{ background: 'var(--bg-canvas)' }}
              >
                <span className="inline-flex items-center gap-2">
                  <Keyboard className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                  <span>全局快捷键</span>
                </span>
                {shortcutsExpanded ? (
                  <ChevronDown className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
                ) : (
                  <ChevronRight className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
                )}
              </button>
              {shortcutsExpanded && (
                <div className="flex flex-col gap-2 border-t p-3" style={{ borderColor: 'var(--border-subtle)' }}>
                  {Object.entries(SHORTCUT_NAMES).map(([action, label]) => (
                    <form
                      key={action}
                      className="flex items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        setShortcutBusyKey(action);
                        void invoke<Record<string, string | null>>('cmd_set_shortcut', {
                          action,
                          key: (shortcutDrafts[action] || '').trim(),
                        })
                          .then((next) => {
                            onShortcutsUpdate(next);
                            void emit('evt_shortcuts_updated', next).catch(() => undefined);
                            setStatusMsg('快捷键已更新。');
                          })
                          .catch((err) => setStatusMsg(err instanceof Error ? err.message : String(err)))
                          .finally(() => setShortcutBusyKey(null));
                      }}
                    >
                      <span className="w-20 shrink-0 text-[12.5px]" style={{ color: 'var(--text-secondary)' }}>
                        {label}
                      </span>
                      <input
                        value={shortcutDrafts[action] ?? ''}
                        onChange={(e) =>
                          setShortcutDrafts((prev) => ({ ...prev, [action]: e.target.value }))
                        }
                        placeholder="未绑定"
                        className="apple-input min-w-0 flex-1 px-2.5 py-1 text-[12.5px] font-mono"
                      />
                      <button
                        type="submit"
                        disabled={shortcutBusyKey === action}
                        className="apple-btn-secondary rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
                      >
                        保存
                      </button>
                    </form>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              data-field="guide"
              onClick={onOpenOnboarding}
              className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[11px] px-3 py-2 text-[12.5px] font-medium"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重看入门引导</span>
            </button>

            <button
              type="button"
              data-action="open-log-dir"
              title="包含 crash.log 与办公 Crush 日志，反馈问题时可附上"
              onClick={() => void handleOpenLogDir()}
              className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[11px] px-3 py-2 text-[12.5px] font-medium"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>打开日志目录（反馈问题用）</span>
            </button>
          </section>
        )}

        {/* -------- 模型页 -------- */}
        {activeTab === 'cloud' && (
          <section data-page="cloud" className="flex flex-col gap-3">
            <form data-cloud onSubmit={(e) => void handleSaveCloud(e)} className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  DeepSeek 快捷预设
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setBaseUrlInput(DEFAULT_DEEPSEEK_BASE_URL)}
                    className="apple-btn-secondary rounded-full px-2.5 py-0.5 text-[11.5px]"
                  >
                    官方地址
                  </button>
                  {DEEPSEEK_PRESET_MODELS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setModelInput(preset)}
                      className="rounded-full px-2.5 py-0.5 text-[11.5px] transition-colors"
                      style={{
                        background: modelInput === preset ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                        color: modelInput === preset ? 'var(--accent)' : 'var(--text-secondary)',
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex flex-col gap-1.5 text-[12.5px] font-medium">
                <span style={{ color: 'var(--text-secondary)' }}>API Base URL（OpenAI 兼容）</span>
                <input
                  data-field="base-url"
                  type="url"
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                  placeholder={DEFAULT_DEEPSEEK_BASE_URL}
                  className="apple-input px-3 py-2 text-[13px] font-mono"
                />
              </label>

              <label className="flex flex-col gap-1.5 text-[12.5px] font-medium">
                <span style={{ color: 'var(--text-secondary)' }}>模型 ID</span>
                <input
                  data-field="model"
                  type="text"
                  value={modelInput}
                  onChange={(e) => setModelInput(e.target.value)}
                  placeholder="deepseek-flash"
                  className="apple-input px-3 py-2 text-[13px] font-mono"
                />
              </label>

              <label className="flex flex-col gap-1.5 text-[12.5px] font-medium">
                <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>API 密钥</span>
                </span>
                <input
                  data-field="key"
                  type="password"
                  autoComplete="off"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder={cloud.chat_configured ? '已保存，留空沿用' : '未配置，请粘贴 sk-...'}
                  className="apple-input px-3 py-2 text-[13px]"
                />
              </label>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={cloudBusy}
                  className="apple-btn-primary rounded-[11px] px-4 py-2 text-[13px] font-medium"
                >
                  保存配置
                </button>
                <button
                  type="button"
                  data-field="test"
                  disabled={cloudBusy || !cloud.chat_configured}
                  onClick={() => void handleTestCloud()}
                  className="apple-btn-secondary rounded-[11px] px-3.5 py-2 text-[13px] font-medium"
                >
                  测试连接
                </button>
                <button
                  type="button"
                  data-field="clear"
                  disabled={cloudBusy || !cloud.chat_configured}
                  onClick={() => void handleClearCloudKey()}
                  className="ml-auto rounded-[11px] px-3 py-2 text-[12.5px] font-medium disabled:opacity-45"
                  style={{ color: 'var(--danger)' }}
                >
                  清除密钥
                </button>
              </div>
            </form>
          </section>
        )}

        {/* -------- 陪伴页 -------- */}
        {activeTab === 'companion' && (
          <section data-page="companion" className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-[12.5px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>主动陪伴节奏</span>
              <SegmentedControl
                ariaLabel="主动陪伴节奏"
                dataPrefix="mode"
                value={prefs.mode}
                onChange={(nextMode) =>
                  updateCompanion({ mode: nextMode as CompanionPreferences['mode'] })
                }
                options={[
                  { value: 'events', label: '有事回应' },
                  { value: 'occasional', label: '偶尔主动' },
                  { value: 'manual', label: '仅陪看时' },
                ]}
              />
            </div>

            <fieldset
              className="rounded-[12px] border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
            >
              <legend className="px-1 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                触发主动回应的事件
              </legend>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {SIGNAL_FIELDS.map(({ key, label }) => (
                  <label key={key} className="inline-flex cursor-pointer items-center gap-2 text-[12.5px]">
                    <input
                      type="checkbox"
                      name="trigger"
                      value={key}
                      checked={prefs.signals.includes(key)}
                      onChange={() => toggleSignal('signals', key)}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset
              className="rounded-[12px] border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
            >
              <legend className="px-1 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                允许发给模型的桌面信息
              </legend>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {SIGNAL_FIELDS.map(({ key, label }) => {
                  const activeList = prefs.sharing ?? SIGNAL_FIELDS.map((s) => s.key);
                  return (
                    <label key={key} className="inline-flex cursor-pointer items-center gap-2 text-[12.5px]">
                      <input
                        type="checkbox"
                        name="sharing"
                        value={key}
                        checked={activeList.includes(key)}
                        onChange={() => toggleSignal('sharing', key)}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      <span>{label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="flex flex-col gap-1.5 text-[12.5px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>明确指令时允许</span>
              <AppleSelect
                ariaLabel="明确指令时允许"
                dataField="effects"
                value={prefs.effects}
                onChange={(nextEffects) =>
                  updateCompanion({ effects: nextEffects as CompanionPreferences['effects'] })
                }
                options={[
                  { value: 'performance', label: '仅人物动作', description: '只响应表演、眼神和移动' },
                  { value: 'open', label: '打开或切换应用', description: '允许聚焦或启动桌面应用' },
                  { value: 'files', label: '打开应用或委派办公任务', description: '可向 Crush 转交文件夹工作任务' },
                ]}
              />
            </div>
          </section>
        )}

        {/* -------- 记忆页 -------- */}
        {activeTab === 'memory' && (
          <section data-page="memory" className="flex flex-col gap-3">
            <AppleSwitch
              label="自动记住我的偏好"
              description="仅保存你同意或对话中确认的长期偏好"
              checked={rememberEnabled}
              dataField="remember"
              onChange={(checked) => {
                setRememberEnabled(checked);
                writeLocal(REMEMBER_PREFS_KEY, String(checked));
              }}
            />

            {(() => {
              const capacity = memoryCapacityInfo(memories.length);
              return (
                <div data-field="memory-capacity" className="flex flex-col gap-1">
                  <p className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                    {capacity.count}
                  </p>
                  {capacity.warning && (
                    <p
                      data-field="memory-full-warning"
                      role="status"
                      className="rounded-[10px] px-3 py-2 text-[12.5px] leading-relaxed"
                      style={{ background: 'var(--warning-soft)', color: 'var(--text-secondary)' }}
                    >
                      {capacity.warning}
                    </p>
                  )}
                </div>
              );
            })()}

            <div data-field="memories" className="flex flex-col gap-2">
              {memories.length === 0 ? (
                <p className="py-4 text-center text-[12.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  还没有保存的记忆。
                </p>
              ) : (
                memories.map((item) => (
                  <div
                    key={item.id}
                    className="xchat-memory-row flex items-start justify-between gap-2 rounded-[12px] border px-3 py-2.5"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
                  >
                    <p className="min-w-0 flex-1 text-[13px] leading-relaxed">{item.text}</p>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label="编辑记忆"
                        onClick={() => {
                          setEditingMemoryId(item.id);
                          setMemoryDraft(item.text);
                        }}
                        className="apple-btn-secondary inline-flex h-7 w-7 items-center justify-center rounded-[8px]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="删除记忆"
                        disabled={memoryBusy}
                        onClick={() => void handleDeleteMemory(item.id)}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-[8px] transition-colors"
                        style={{ color: 'var(--danger)', background: 'var(--danger-soft)' }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <form data-memory onSubmit={(e) => void handleSaveMemory(e)} className="flex flex-col gap-2">
              <label className="flex flex-col gap-1.5 text-[12.5px] font-medium">
                <span style={{ color: 'var(--text-secondary)' }}>
                  {editingMemoryId ? '编辑记忆' : '新增记忆'}
                </span>
                <textarea
                  data-field="memory"
                  maxLength={240}
                  rows={2}
                  value={memoryDraft}
                  onChange={(e) => setMemoryDraft(e.target.value)}
                  placeholder="例如：喜欢被叫小雪，偏好简短回复"
                  className="apple-input resize-none px-3 py-2 text-[13px]"
                />
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={memoryBusy || !memoryDraft.trim()}
                  className="apple-btn-primary rounded-[10px] px-3.5 py-1.5 text-[12.5px] font-medium"
                >
                  保存记忆
                </button>
                {editingMemoryId !== undefined && (
                  <button
                    type="button"
                    data-field="cancel-memory"
                    onClick={() => {
                      setEditingMemoryId(undefined);
                      setMemoryDraft('');
                    }}
                    className="apple-btn-secondary rounded-[10px] px-3 py-1.5 text-[12.5px]"
                  >
                    取消编辑
                  </button>
                )}
              </div>
            </form>
          </section>
        )}
      </div>
    </ModalSheet>
  );
};
