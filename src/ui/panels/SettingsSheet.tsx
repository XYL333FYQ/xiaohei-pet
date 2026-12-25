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
  DEFAULT_SIGNALS,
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
  lacksChineseVoice,
  onVoicesChanged,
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
  SETTINGS_TABS,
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
  BREAK_MINUTE_OPTIONS,
  FOCUS_MINUTE_OPTIONS,
  LATE_NIGHT_OPTIONS,
  SEDENTARY_MINUTE_OPTIONS,
  formatClock,
  parseClock,
  readCareSettings,
  writeCareSettings,
  type CareSettings,
} from '../../scene/careSettings';
import {
  BEHAVIOR_PRESETS,
  behaviorPresetOf,
  type BehaviorPresetId,
  REMEMBER_PREFS_KEY,
  ROAM_FREQUENCY_OPTIONS,
  ROAM_RANGE_OPTIONS,
  SHORTCUT_NAMES,
  shortcutTakenNote,
  SIGNAL_FIELDS,
} from './shared';
/* ------------------ 3. 设置弹层 ------------------ */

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
  const [customBehaviorOpen, setCustomBehaviorOpen] = useState(false);

  // 桌面与系统设置
  const [settings, setSettings] = useState<AppSettings>({
    humanoid_variant: 'black',
    fullscreen_mode: 'hide',
    pet_scale: 1,
    roam_range: 'compact',
    roam_frequency: 'low',
    window_interaction: false,
  });
  const [scaleDraft, setScaleDraft] = useState(1);
  const [autostart, setAutostart] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(!isSoundMuted());
  const [ttsEnabled, setTtsEnabledState] = useState(isTtsEnabled);
  const ttsSupported = isTtsSupported();
  const [noChineseVoice, setNoChineseVoice] = useState(lacksChineseVoice);
  useEffect(() => onVoicesChanged(() => setNoChineseVoice(lacksChineseVoice())), []);
  const [shortcutsExpanded, setShortcutsExpanded] = useState(false);
  const [shortcutDrafts, setShortcutDrafts] = useState<Record<string, string>>({});
  const [shortcutBusyKey, setShortcutBusyKey] = useState<string | null>(null);
  const [customAnimations, setCustomAnimations] = useState<CustomAnimationInfo[]>([]);
  const [animBusy, setAnimBusy] = useState(false);

  // 模型配置
  const [baseUrlInput, setBaseUrlInput] = useState(cloud.base_url || DEFAULT_DEEPSEEK_BASE_URL);
  const [modelInput, setModelInput] = useState(cloud.model || 'deepseek-flash');
  const [keyInput, setKeyInput] = useState('');
  const keyInputRef = useRef<HTMLInputElement>(null);
  const [cloudBusy, setCloudBusy] = useState(false);

  // 陪伴偏好
  const [prefs, setPrefs] = useState<CompanionPreferences>(() => readCompanionPreferences());
  // 关怀提醒与番茄钟（只存本机）
  const [care, setCare] = useState<CareSettings>(() => readCareSettings());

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
    // 上次改了没点保存就关掉的内容不留着：不然再打开看着像已经保存了，
    // 没保存的 API Key 也一直躺在输入框里
    setBaseUrlInput(cloud.base_url || DEFAULT_DEEPSEEK_BASE_URL);
    setModelInput(cloud.model || 'deepseek-flash');
    setKeyInput('');
    setEditingMemoryId(undefined);
    setMemoryDraft('');
    void loadGeneralData();
  }, [open]);

  // 还没连模型时打开「模型」页，光标直接放进 API Key 输入框，粘贴就行
  // （面板自己会先把焦点放到关闭按钮上，这里排在它后面）
  useEffect(() => {
    if (!open || activeTab !== 'cloud' || cloud.chat_configured) return;
    const raf = window.requestAnimationFrame(() => keyInputRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, [open, activeTab]);

  // 换页签时清掉上一页的提示（比如模型页的“连接成功”不该挂在通用页底部）
  useEffect(() => {
    setStatusMsg('');
  }, [activeTab]);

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
      setStatusMsg(cloudSavedMessage(Boolean(trimmedKey), Boolean(next?.chat_configured)));
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudBusy(false);
    }
  };

  const handleTestCloud = async () => {
    setCloudBusy(true);
    setStatusMsg('正在连接模型…');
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
      setStatusMsg('API Key 已清除。');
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

  const updateCare = (patch: Partial<CareSettings>) => {
    const next = { ...care, ...patch };
    setCare(next);
    void writeCareSettings(next).catch(() => undefined);
  };

  const toggleSignal = (group: 'signals' | 'sharing', signal: CompanionSignal) => {
    const currentList = group === 'sharing' ? prefs.sharing ?? [...DEFAULT_SIGNALS] : prefs.signals;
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
      title="设置"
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
          options={SETTINGS_TABS}
        />

        {/* -------- 桌面页 -------- */}
        {activeTab === 'general' && (
          <section data-page="general" className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-[13px] font-medium">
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

            <div className="flex flex-col gap-1.5 text-[13px] font-medium">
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
              className="apple-card px-3 py-2.5"
            >
              <div className="flex items-center justify-between text-[13px] font-medium">
                <span>角色大小</span>
                <output data-field="scale-value" className="tabular-nums" style={{ color: 'var(--accent-text)' }}>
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
                className="mt-2 w-full"
                style={{
                  ['--range-fill' as string]: `${Math.round(
                    ((scaleDraft - MIN_PET_SCALE) / (MAX_PET_SCALE - MIN_PET_SCALE)) * 100
                  )}%`,
                }}
              />
            </div>

            {/* 小黑自己走动的节奏：三档预设，“自定义”里才露出三个细项 */}
            {(() => {
              const range = settings.roam_range ?? 'compact';
              const freq = settings.roam_frequency ?? 'low';
              const winInteract = settings.window_interaction === true;
              const currentPreset = behaviorPresetOf(range, freq, winInteract);
              const customVisible = customBehaviorOpen || currentPreset === 'custom';
              const applyBehaviorPreset = (id: BehaviorPresetId) => {
                const preset = BEHAVIOR_PRESETS.find((p) => p.id === id);
                if (!preset) return;
                setCustomBehaviorOpen(false);
                void applyAppearanceChange(
                  saveSettings({
                    roam_range: preset.range,
                    roam_frequency: preset.frequency,
                    window_interaction: preset.windows,
                  })
                );
              };

              return (
                <div
                  data-section="behavior-freedom"
                  className="apple-card flex flex-col gap-2.5 p-3"
                >
                  <span className="text-[13px] font-medium">走动节奏</span>

                  <div className="grid grid-cols-3 gap-1.5">
                    {BEHAVIOR_PRESETS.map((preset) => {
                      const active = currentPreset === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-preset={preset.id}
                          aria-pressed={active}
                          onClick={() => applyBehaviorPreset(preset.id)}
                          className="flex flex-col items-start rounded-[8px] border px-2.5 py-2 text-left transition-colors"
                          style={{
                            borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                            background: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                          }}
                        >
                          <span
                            className="text-[12px] font-semibold"
                            style={{ color: active ? 'var(--accent-text)' : 'var(--text-primary)' }}
                          >
                            {preset.title}
                          </span>
                          <span className="mt-0.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                            {preset.hint}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    data-action="toggle-custom-behavior"
                    aria-expanded={customVisible}
                    onClick={() => setCustomBehaviorOpen((open) => !open)}
                    className="inline-flex items-center gap-1 self-start text-[12px] font-medium"
                    style={{ color: currentPreset === 'custom' ? 'var(--accent-text)' : 'var(--text-secondary)' }}
                  >
                    {customVisible ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>{currentPreset === 'custom' ? '自定义（正在使用）' : '自定义'}</span>
                  </button>

                  {customVisible && (
                    <div data-section="behavior-custom" className="flex flex-col gap-2.5">
                      <div className="flex flex-col gap-1 text-[12px] font-medium">
                        <span style={{ color: 'var(--text-secondary)' }}>走动范围</span>
                        <SegmentedControl
                          ariaLabel="走动范围"
                          dataPrefix="roam-range"
                          value={range}
                          onChange={(val) =>
                            void applyAppearanceChange(saveSettings({ roam_range: val as RoamRange }))
                          }
                          options={ROAM_RANGE_OPTIONS}
                        />
                      </div>

                      <div className="flex flex-col gap-1 text-[12px] font-medium">
                        <span style={{ color: 'var(--text-secondary)' }}>多久动一次</span>
                        <SegmentedControl
                          ariaLabel="多久动一次"
                          dataPrefix="roam-freq"
                          value={freq}
                          onChange={(val) =>
                            void applyAppearanceChange(saveSettings({ roam_frequency: val as RoamFrequency }))
                          }
                          options={ROAM_FREQUENCY_OPTIONS}
                        />
                      </div>

                      <AppleSwitch
                        label="爬到窗口上坐着"
                        description="打开后小黑偶尔会爬到其他窗口的顶上坐一会儿，窗口挪走她就跳下来"
                        checked={winInteract}
                        dataField="window-interaction"
                        onChange={(enabled) =>
                          void applyAppearanceChange(saveSettings({ window_interaction: enabled }))
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="flex flex-col gap-1.5 text-[13px] font-medium">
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
                  { value: 'auto', label: '自动' },
                  { value: 'quiet', label: '一直专注' },
                  { value: 'normal', label: '不专注' },
                ]}
              />
              {presence.quiet && (
                <p data-field="focus-state" className="text-[12px]" style={{ color: 'var(--accent-text)' }}>
                  专注中：小黑不走动、不主动说话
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
              label="读出回复（试用）"
              description={
                !ttsSupported
                  ? '这台电脑不支持朗读'
                  : noChineseVoice
                    ? '这台电脑还没装中文语音，打开也读不出来。请先打开 Windows 自带的设置，在“时间和语言 → 语音”里添加中文语音'
                    : '用电脑自带的声音读出小黑说的话，小黑会跟着声音动嘴（默认关闭）'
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
              className="apple-card overflow-hidden"
            >
              <button
                type="button"
                onClick={() => setShortcutsExpanded((v) => !v)}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-[13px] font-medium"
                style={{ background: 'var(--bg-card)' }}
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
                  {Object.entries(SHORTCUT_NAMES).map(([action, label]) => {
                    const takenNote = shortcutTakenNote(action, shortcuts);
                    return (
                    <div key={action} className="flex flex-col gap-1">
                    <form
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
                      <span className="w-20 shrink-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>
                        {label}
                      </span>
                      <input
                        value={shortcutDrafts[action] ?? ''}
                        onChange={(e) =>
                          setShortcutDrafts((prev) => ({ ...prev, [action]: e.target.value }))
                        }
                        placeholder="未绑定"
                        className="apple-input min-w-0 flex-1 px-2.5 py-1 text-[13px] font-mono"
                      />
                      <button
                        type="submit"
                        disabled={shortcutBusyKey === action}
                        className="apple-btn-secondary shrink-0 rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
                      >
                        保存
                      </button>
                    </form>
                    {takenNote && (
                      <p data-field={`shortcut-taken-${action}`} className="pl-[88px] text-[11px]" style={{ color: 'var(--warning)' }}>
                        {takenNote}
                      </p>
                    )}
                    </div>
                    );
                  })}
                </div>
              )}
            </div>

            <button
              type="button"
              data-field="guide"
              onClick={onOpenOnboarding}
              className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[12px] px-3 py-2 text-[13px] font-medium"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重看入门引导</span>
            </button>


            <details data-section="desktop-advanced" className="apple-card px-3.5 py-2">
              <summary className="cursor-pointer select-none py-1 text-[13px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                高级（自定义动作、反馈问题时用）
              </summary>
              <div className="mt-2 flex flex-col gap-3">
                <div
                  data-section="animations"
                  className="flex flex-col gap-2.5 rounded-[12px] p-3"
                  style={{ background: 'var(--bg-subtle)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 text-[13px] font-medium">
                      <Clapperboard className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                      <span>动作库</span>
                    </span>
                    <span
                      data-field="anim-counts"
                      className="rounded-full px-2.5 py-0.5 text-[12px] font-medium tabular-nums"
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
                            setStatusMsg(`小黑正在试跳「${item.label}」`);
                          }}
                          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] transition-colors hover:opacity-80"
                          style={{
                            borderColor: 'var(--border-subtle)',
                            background: 'var(--bg-elevated)',
                            color: 'var(--text-primary)',
                          }}
                        >
                          <Play className="h-2.5 w-2.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
                          <span className="min-w-0 truncate">{item.label}</span>
                          <code className="min-w-0 truncate font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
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
                    <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      把 <code className="font-mono">.vrma</code> 动作文件放进「打开动作文件夹」打开的文件夹，再点「重新扫描」，就能在聊天里让小黑跳。
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-action="open-animations-dir"
                      onClick={() => void handleOpenAnimationsDir()}
                      className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>打开动作文件夹</span>
                    </button>
                    <button
                      type="button"
                      data-action="rescan-animations"
                      disabled={animBusy}
                      onClick={() => void handleRescanAnimations()}
                      className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5${animBusy ? ' animate-spin' : ''}`} />
                      <span>{animBusy ? '扫描中…' : '重新扫描'}</span>
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  data-action="open-log-dir"
                  title="遇到问题时，可以把这里的文件发给开发者"
                  onClick={() => void handleOpenLogDir()}
                  className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[12px] px-3 py-2 text-[13px] font-medium"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>打开日志文件夹（反馈问题用）</span>
                </button>
              </div>
            </details>
          </section>
        )}

        {/* -------- 模型页 -------- */}
        {activeTab === 'cloud' && (
          <section data-page="cloud" className="flex flex-col gap-3">
            <form data-cloud onSubmit={(e) => void handleSaveCloud(e)} className="flex flex-col gap-3">
              <label className="flex flex-col gap-1.5 text-[12px] font-medium">
                <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>DeepSeek API Key</span>
                </span>
                <input
                  ref={keyInputRef}
                  data-field="key"
                  type="password"
                  autoComplete="off"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder={cloud.chat_configured ? '已保存，不改就留空' : '粘贴你的 DeepSeek API Key'}
                  className="apple-input px-3 py-2 text-[13px]"
                />
                <span className="text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                  在 DeepSeek 开放平台创建一个 API Key，复制过来粘贴就行。只存在这台电脑里。
                </span>
              </label>

              <details data-field="advanced" className="apple-card px-3.5 py-2">
                <summary className="cursor-pointer text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  高级（换别家模型时才用）
                </summary>
                <div className="mt-2 flex flex-col gap-3">
                  <label className="flex flex-col gap-1.5 text-[12px] font-medium">
                    <span className="flex items-center justify-between gap-2" style={{ color: 'var(--text-secondary)' }}>
                      <span>接口地址</span>
                      <button
                        type="button"
                        data-field="reset-deepseek"
                        onClick={() => {
                          setBaseUrlInput(DEFAULT_DEEPSEEK_BASE_URL);
                          setModelInput(DEEPSEEK_PRESET_MODELS[0]);
                        }}
                        className="apple-btn-secondary rounded-full px-2.5 py-0.5 text-[12px] font-normal"
                      >
                        恢复 DeepSeek 默认
                      </button>
                    </span>
                    <input
                      data-field="base-url"
                      type="url"
                      value={baseUrlInput}
                      onChange={(e) => setBaseUrlInput(e.target.value)}
                      placeholder={DEFAULT_DEEPSEEK_BASE_URL}
                      className="apple-input px-3 py-2 text-[13px] font-mono"
                    />
                  </label>

                  <label className="flex flex-col gap-1.5 text-[12px] font-medium">
                    <span style={{ color: 'var(--text-secondary)' }}>模型名称</span>
                    <input
                      data-field="model"
                      type="text"
                      value={modelInput}
                      onChange={(e) => setModelInput(e.target.value)}
                      placeholder="deepseek-flash"
                      className="apple-input px-3 py-2 text-[13px] font-mono"
                    />
                    <span className="flex flex-wrap gap-1.5">
                      {DEEPSEEK_PRESET_MODELS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          data-field="model-preset"
                          aria-pressed={modelInput === preset}
                          onClick={() => setModelInput(preset)}
                          className="rounded-full px-2.5 py-0.5 text-[12px] font-normal transition-colors"
                          style={{
                            background: modelInput === preset ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                            color: modelInput === preset ? 'var(--accent-text)' : 'var(--text-secondary)',
                          }}
                        >
                          {preset}
                        </button>
                      ))}
                    </span>
                  </label>
                </div>
              </details>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={cloudBusy}
                  className="apple-btn-primary rounded-[12px] px-4 py-2 text-[13px] font-medium"
                >
                  保存
                </button>
                <button
                  type="button"
                  data-field="test"
                  disabled={cloudBusy || !cloud.chat_configured}
                  onClick={() => void handleTestCloud()}
                  className="apple-btn-secondary rounded-[12px] px-3.5 py-2 text-[13px] font-medium"
                >
                  测试连接
                </button>
                <button
                  type="button"
                  data-field="clear"
                  disabled={cloudBusy || !cloud.chat_configured}
                  onClick={() => void handleClearCloudKey()}
                  className="ml-auto rounded-[12px] px-3 py-2 text-[12px] font-medium disabled:opacity-45"
                  style={{ color: 'var(--danger)' }}
                >
                  清除 API Key
                </button>
              </div>
            </form>
          </section>
        )}

        {/* -------- 陪伴页 -------- */}
        {activeTab === 'companion' && (
          <section data-page="companion" className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-[13px] font-medium">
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
              {/* 三个档光看名字分不清，选中哪个就说明哪个 */}
              <span data-field="mode-hint" className="text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
                {companionModeHint(prefs.mode)}
              </span>
            </div>

            <fieldset
              className="apple-card p-3"
            >
              <legend className="px-1 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                小黑会留意这些事
              </legend>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {SIGNAL_FIELDS.map(({ key, label }) => (
                  <label key={key} className="inline-flex cursor-pointer items-center gap-2 text-[13px]">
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
              className="apple-card p-3"
            >
              <legend className="px-1 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                允许发给模型的桌面信息
              </legend>
              <div className="mt-1 grid grid-cols-2 gap-2">
                {SIGNAL_FIELDS.map(({ key, label }) => {
                  const activeList = prefs.sharing ?? [...DEFAULT_SIGNALS];
                  return (
                    <label key={key} className="inline-flex cursor-pointer items-center gap-2 text-[13px]">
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

            <div className="flex flex-col gap-1.5 text-[13px] font-medium">
              <span style={{ color: 'var(--text-secondary)' }}>你交代时小黑能做什么</span>
              <AppleSelect
                ariaLabel="你交代时小黑能做什么"
                dataField="effects"
                value={prefs.effects}
                onChange={(nextEffects) =>
                  updateCompanion({ effects: nextEffects as CompanionPreferences['effects'] })
                }
                options={[
                  { value: 'performance', label: '只做动作', description: '只表演、看你、走动，不碰别的软件' },
                  { value: 'open', label: '打开或切换应用', description: '可以帮你切到或打开桌面上的软件' },
                  { value: 'files', label: '打开应用，或帮你整理文件', description: '还可以让小黑帮你整理文件夹' },
                ]}
              />
            </div>

            <fieldset
              data-group="care"
              className="apple-card flex flex-col gap-3 p-3"
            >
              <legend className="px-1 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                休息提醒和番茄钟
              </legend>
              <AppleSwitch
                label="久坐提醒"
                description="连续用电脑一段时间后，提醒你起来活动一下；开着「一直专注」或番茄钟时，等结束了再说"
                checked={care.sedentaryEnabled}
                dataField="care-sedentary"
                onChange={(checked) => updateCare({ sedentaryEnabled: checked })}
              />
              {care.sedentaryEnabled && (
                <div className="flex items-center justify-between gap-3 text-[12px]">
                  <span style={{ color: 'var(--text-secondary)' }}>多久提醒一次</span>
                  <div className="w-[136px]">
                    <AppleSelect
                      ariaLabel="久坐提醒间隔"
                      dataField="care-sedentary-minutes"
                      value={String(care.sedentaryMinutes)}
                      onChange={(v) => updateCare({ sedentaryMinutes: Number(v) })}
                      options={withCurrent(SEDENTARY_MINUTE_OPTIONS, care.sedentaryMinutes).map((m) => ({
                        value: String(m),
                        label: `${m} 分钟`,
                      }))}
                    />
                  </div>
                </div>
              )}
              <AppleSwitch
                label="深夜提醒"
                description="每晚到点说一次，提醒你早点休息"
                checked={care.lateNightEnabled}
                dataField="care-late-night"
                onChange={(checked) => updateCare({ lateNightEnabled: checked })}
              />
              {care.lateNightEnabled && (
                <div className="flex items-center justify-between gap-3 text-[12px]">
                  <span style={{ color: 'var(--text-secondary)' }}>几点提醒</span>
                  <div className="w-[136px]">
                    <AppleSelect
                      ariaLabel="深夜提醒时间"
                      dataField="care-late-night-time"
                      value={formatClock(care.lateNightHour, care.lateNightMinute)}
                      onChange={(v) => {
                        const clock = parseClock(v);
                        if (clock) updateCare({ lateNightHour: clock.hour, lateNightMinute: clock.minute });
                      }}
                      options={withCurrent(
                        LATE_NIGHT_OPTIONS,
                        formatClock(care.lateNightHour, care.lateNightMinute)
                      ).map((t) => ({ value: t, label: t }))}
                    />
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between gap-3 text-[12px]">
                <span style={{ color: 'var(--text-secondary)' }}>番茄钟专注</span>
                <div className="w-[136px]">
                  <AppleSelect
                    ariaLabel="番茄钟专注时长"
                    dataField="care-focus-minutes"
                    value={String(care.focusMinutes)}
                    onChange={(v) => updateCare({ focusMinutes: Number(v) })}
                    options={withCurrent(FOCUS_MINUTE_OPTIONS, care.focusMinutes).map((m) => ({
                      value: String(m),
                      label: `${m} 分钟`,
                    }))}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 text-[12px]">
                <span style={{ color: 'var(--text-secondary)' }}>番茄钟休息</span>
                <div className="w-[136px]">
                  <AppleSelect
                    ariaLabel="番茄钟休息时长"
                    dataField="care-break-minutes"
                    value={String(care.breakMinutes)}
                    onChange={(v) => updateCare({ breakMinutes: Number(v) })}
                    options={withCurrent(BREAK_MINUTE_OPTIONS, care.breakMinutes).map((m) => ({
                      value: String(m),
                      label: `${m} 分钟`,
                    }))}
                  />
                </div>
              </div>
            </fieldset>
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
                      className="rounded-[12px] px-3 py-2 text-[13px] leading-relaxed"
                      style={{ background: 'var(--warning-soft)', color: 'var(--text-primary)' }}
                    >
                      {capacity.warning}
                    </p>
                  )}
                </div>
              );
            })()}

            <div data-field="memories" className="flex flex-col gap-2">
              {memories.length === 0 ? (
                <p className="py-4 text-center text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
                  还没有保存的记忆。
                </p>
              ) : (
                memories.map((item) => (
                  <div
                    key={item.id}
                    className="apple-card xchat-memory-row flex items-start justify-between gap-2 px-3 py-2.5"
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
              <label className="flex flex-col gap-1.5 text-[13px] font-medium">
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
                  className="apple-btn-primary rounded-[12px] px-3.5 py-1.5 text-[13px] font-medium"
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
                    className="apple-btn-secondary rounded-[12px] px-3 py-1.5 text-[13px]"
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

/** 下拉选项里补上当前值（比如以前存了 40 分钟，列表里没有也要能显示） */
function withCurrent<T extends string | number>(options: readonly T[], current: T): T[] {
  if (options.includes(current)) return [...options];
  const list = [...options, current];
  return typeof current === 'number' ? (list as number[]).sort((a, b) => a - b) as T[] : list;
}

/**
 * 点「保存」以后底部那句话。新用户填完 API Key 最想知道的是“然后呢”；
 * 没填 Key 就点保存时，以前也说“已保存”，可聊天还是发不出去。
 */
export function cloudSavedMessage(keyEntered: boolean, configured: boolean): string {
  if (!configured) return '接口和模型名称已保存，但还没填 API Key，小黑现在还回不了消息。';
  if (keyEntered) return 'API Key 已保存。关掉设置，就能和小黑聊天了。';
  return '模型设置已保存。';
}

/** 「主动陪伴节奏」每一档到底会怎样 */
export function companionModeHint(mode: 'events' | 'occasional' | 'manual'): string {
  if (mode === 'occasional') return '有事时说一句，没事时也会隔一阵主动找你聊两句。';
  if (mode === 'manual') return '平时不主动说话，只有开着陪看时才会说。';
  return '桌面上有事时才说一句，比如你换了软件、放了音乐、电量变低。';
}
