import { emit, listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  CompanionTimer,
  formatReminderMinutes,
  normalizeReminderRequest,
  reminderListItems,
} from './scene/companionTimer';
import { ensureBubbleTheme, PetDirector } from './scene/petDirector';
import * as THREE from 'three';
import {
  adjustSystemVolume,
  getSettings,
  isTauriRuntime,
  onBossToggle,
  onCursorGlobal,
  onVariantChanged,
  dragWindow,
  overlayReady,
  onSystemState,
  saveSettings,
  setVariant,
  updateHitboxes,
  type UnlistenFn,
} from './bridge/tauriBridge';
import {
  SilhouetteReader,
  computeHitboxFromPixels,
  computeSilhouetteIntervalMs,
} from './scene/silhouette';
import { BoneController } from './scene/boneController';
import {
  listVrmaClips,
  replaceCustomVrmaClips,
  type CustomAnimationInfo,
} from './scene/animationRegistry';
import { FormCoordinator } from './scene/formCoordinator';
import { HeixiuEffect } from './scene/heixiuEffect';
import {
  disposeSoundEffects,
  mayPlayPetSound,
  playInteractionSound,
  primeSoundEffects,
  type InteractionSoundKind,
} from './scene/soundEffects';
import { followTtsSetting } from './scene/tts';
import {
  advanceNextFrameMs,
  computeFrameWakeDelayMs,
  HeadRubDetector,
  PetFSM,
  PetPointerController,
  pivotStageOrigin,
  projectScreenHitbox,
  shouldSkipFrame,
  unprojectNdcToZ0,
} from './scene/petFSM';
import { createFlatSceneLights } from './scene/toonMaterial';
import {
  DesktopVisibilityController,
  SettingsSyncCoordinator,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectivePetScale,
  formatVolumeLabel,
  watchDevicePixelRatio,
  wheelVolumeSteps,
} from './ui/desktopOverlayUtils';
import { PetContextMenu } from './ui/petContextMenu';
import { PetEmoteOverlay } from './ui/petEmoteOverlay';
import { PetGestureHintController } from './ui/petGestureHint';
import { PetStatusCapsule } from './ui/petStatusCapsule';
import { welcomeMessage } from './scene/welcome';
import { CARE_SETTINGS_EVENT, normalizeCareSettings, readCareSettings } from './scene/careSettings';
import type {
  HumanoidVariant,
  AppSettings,
  BaseAnimType,
  EyeStyleType,
  HitboxRect,
} from './types/protocol';

const BASE_ANIMS: readonly BaseAnimType[] = [
  'idle',
  'sit',
  'sleep',
  'walk',
  'stretch',
  'thinking',
];

const EYE_STYLES: readonly EyeStyleType[] = [
  'normal',
  'happy_squint',
  'star',
  'half_lidded',
  'shock',
  'dizzy',
  'sleepy',
];

interface OrbitState {
  azimuth: number;
  polar: number;
  distance: number;
  targetY: number;
}

export async function bootstrapPetWindow(): Promise<void> {
  const container = document.getElementById('app') ?? document.body;
  const inTauri = isTauriRuntime();
  const ac = new AbortController();
  const unlistenFns: UnlistenFn[] = [];
  let disposed = false;
  let contextLost = false;
  let teardownRuntime: (() => void) | null = null;
  const triggerDispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    ac.abort();
    while (unlistenFns.length > 0) {
      const unlisten = unlistenFns.pop();
      try {
        unlisten?.();
      } catch {
        // ignore unlisten failure during teardown
      }
    }
    teardownRuntime?.();
  };

  window.addEventListener('pagehide', triggerDispose, { once: true, signal: ac.signal });
  window.addEventListener('beforeunload', triggerDispose, { once: true, signal: ac.signal });
  (import.meta as { hot?: { dispose(cb: () => void): void } }).hot?.dispose(triggerDispose);

  document.documentElement.style.background = inTauri ? 'transparent' : '#2c303a';
  document.body.style.background = inTauri ? 'transparent' : '#2c303a';

  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    powerPreference: 'low-power',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.domElement.style.display = 'block';
  renderer.domElement.style.width = '100vw';
  renderer.domElement.style.height = '100vh';
  renderer.domElement.style.touchAction = 'none';
  container.appendChild(renderer.domElement);

  renderer.domElement.addEventListener(
    'webglcontextlost',
    (evt) => {
      evt.preventDefault();
      contextLost = true;
      petPixels = [];
      silhouette?.contextLost();
    },
    { signal: ac.signal }
  );
  renderer.domElement.addEventListener(
    'webglcontextrestored',
    () => {
      contextLost = false;
      petPixels = [];
      silhouette?.reset();
      lastRenderMs = null;
      scheduleNextFrame();
    },
    { signal: ac.signal }
  );

  const scene = new THREE.Scene();
  scene.add(createFlatSceneLights());

  const petStage = new THREE.Group();
  petStage.name = 'pet-stage';
  scene.add(petStage);

  const camera = new THREE.PerspectiveCamera(
    36,
    Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
    0.05,
    50
  );

  const orbit: OrbitState = {
    azimuth: 0,
    polar: 1.42,
    distance: 1.45,
    targetY: 0.24,
  };

  const applyCameraOrbit = (): void => {
    const sinPolar = Math.sin(orbit.polar);
    const x = orbit.distance * sinPolar * Math.sin(orbit.azimuth);
    const y = orbit.targetY + orbit.distance * Math.cos(orbit.polar);
    const z = orbit.distance * sinPolar * Math.cos(orbit.azimuth);
    camera.position.set(x, y, z);
    camera.lookAt(0, orbit.targetY, 0);
    camera.updateMatrixWorld();
  };

  const heixiu = new HeixiuEffect({
    transitionDurationSec: 0.44,
    onPortalStart: () => {
      playPetSound('portal');
    },
  });
  petStage.add(heixiu.group);

  const statusCapsule = new PetStatusCapsule(container);
  const emoteOverlay = new PetEmoteOverlay(container);

  let currentSettings: AppSettings = await getSettings();
  if (disposed) {
    statusCapsule.dispose();
    emoteOverlay.dispose();
    heixiu.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    return;
  }

  let currentEye: EyeStyleType = 'normal';
  let currentSpeech = false;
  let stage0OrbitMode = !inTauri;
  let stage0GridBackdrop = false;
  let cornerMiniActive = false;
  let preCornerPosition: { x: number; y: number } | null = null;
  let lastReportedHitboxes: HitboxRect[] | null = null;
  const silhouette = inTauri ? new SilhouetteReader(renderer) : null;
  let petPixels: HitboxRect[] = [];
  let director: PetDirector | undefined;
  let menuResting = false;
  let menuQuiet = false;
  /** 专注档位选的是“自动”：这时的安静是小黑自己猜的，不是用户要求的 */
  let focusAuto = false;
  let menuWatch: 'off' | 'active' | 'paused' = 'off';
  let menuBossHidden = false;
  let liveShortcuts: Record<string, string | null> = {};

  const visibility = new DesktopVisibilityController({
    documentHidden: document.hidden,
    bossHidden: false,
    fullscreenActive: false,
    fullscreenMode: currentSettings.fullscreen_mode,
  });

  const isEffectivelyHidden = (): boolean => visibility.isHidden();
  const playPetSound = (kind: InteractionSoundKind): void => {
    if (mayPlayPetSound(kind, { hidden: isEffectivelyHidden(), cornerMini: cornerMiniActive })) {
      playInteractionSound(kind);
    }
  };

  const boneController = new BoneController();
  const formCoordinator = new FormCoordinator({
    scene: petStage,
    heixiu,
    isRenderingPaused: isEffectivelyHidden,
    onVariantChanged: (variant) => {
      syncVariantButtons(variant);
      const nextAdapter = formCoordinator.getAdapter();
      if (nextAdapter) {
        petFSM.syncMountedAdapter(nextAdapter);
        nextAdapter.setSpeechActive(currentSpeech);
        director?.syncMountedRig();
        if (currentEye !== 'normal') {
          boneController.setTargetPose({ eye: currentEye });
        }
      }
      syncPetStageTransform();
      refreshHitboxes(inTauri, performance.now(), true);
    },
  });

  const petFSM = new PetFSM({
    formCoordinator,
    boneController,
    heixiu,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    onSound: (kind) => {
      playPetSound(kind);
    },
  });
  if (inTauri) director = new PetDirector({
    root: container, pet: petFSM, bones: boneController, model: formCoordinator, heixiu,
    isAvailable: () => !isEffectivelyHidden() && !cornerMiniActive,
    onHitboxChange: () => refreshHitboxes(inTauri, performance.now(), true),
    onHardLanding: () => playPetSound('bonk'),
    // 坐下 / 起来（点托盘、点它、拖它）都从这里走，托盘那一项跟着写“坐下休息”或“起来走走”
    onRestingChange: (resting) => {
      menuResting = resting;
      void invoke('cmd_tray_rest', { resting }).catch(() => undefined);
    },
  });

  const resetCamera = (): void => {
    orbit.targetY = 0.46;
    orbit.distance = 2.35;
    if (inTauri) {
      // At maximum scale the entire character still fits above the desktop baseline.
      camera.position.set(0, 0.55, 3.0);
      camera.lookAt(0, 0.55, 0);
      camera.updateMatrixWorld();
    } else {
      applyCameraOrbit();
    }
  };
  resetCamera();

  // Stage 0 Preview Floating Toolbar (only rendered outside Tauri runtime)
  let toolbarEl: HTMLDivElement | null = null;
  let statsEl: HTMLSpanElement | null = null;
  const variantButtons = new Map<HumanoidVariant, HTMLButtonElement>();
  let speechBtn: HTMLButtonElement | null = null;
  let heixiuBtn: HTMLButtonElement | null = null;
  let interactionBtn: HTMLButtonElement | null = null;
  let backdropBtn: HTMLButtonElement | null = null;

  const syncVariantButtons = (form: HumanoidVariant): void => {
    for (const [key, btn] of variantButtons) {
      const active = key === form;
      btn.style.background = active ? '#4f7cff' : '#262b36';
      btn.style.color = active ? '#ffffff' : '#d8dde8';
    }
  };

  if (!inTauri) {
    toolbarEl = document.createElement('div');
    toolbarEl.id = 'stage0-preview-toolbar';
    toolbarEl.style.cssText = [
      'position: fixed',
      'left: 50%',
      'bottom: 16px',
      'transform: translateX(-50%)',
      'display: flex',
      'flex-wrap: wrap',
      'align-items: center',
      'justify-content: center',
      'gap: 8px',
      'max-width: calc(100vw - 24px)',
      'padding: 10px 14px',
      'border-radius: 16px',
      'background: rgba(20, 23, 30, 0.88)',
      'border: 1px solid rgba(255, 255, 255, 0.14)',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45)',
      'backdrop-filter: blur(10px)',
      'color: #e6ebf5',
      'font: 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif',
      'z-index: 30',
    ].join(';');

    const makeBtn = (label: string, onClick: () => void): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.cssText = [
        'border: 1px solid rgba(255,255,255,0.14)',
        'background: #262b36',
        'color: #d8dde8',
        'padding: 5px 10px',
        'border-radius: 8px',
        'cursor: pointer',
        'font: inherit',
        'transition: background 120ms ease',
      ].join(';');
      btn.addEventListener('click', onClick, { signal: ac.signal });
      return btn;
    };

    const formGroup = document.createElement('div');
    formGroup.style.cssText = 'display:flex;gap:4px;align-items:center;';
    const variants: Array<[HumanoidVariant, string]> = [
      ['black', '黑发小黑'],
      ['white', '白发小黑'],
    ];
    for (const [form, label] of variants) {
      const btn = makeBtn(label, () => {
        petFSM.notifyActivity();
        const nextSettings = { ...currentSettings, humanoid_variant: form };
        settingsSync.applyChange(nextSettings);
      });
      variantButtons.set(form, btn);
      formGroup.appendChild(btn);
    }

    const createAppleDropdown = (
      title: string,
      items: ReadonlyArray<{ value: string; label: string }>,
      initialValue: string,
      onChange: (value: string) => void
    ): HTMLElement => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:relative;display:inline-flex;';

      let currentVal = initialValue;
      const trigger = makeBtn('', () => {
        const isOpen = list.style.display === 'flex';
        list.style.display = isOpen ? 'none' : 'flex';
        trigger.setAttribute('aria-expanded', String(!isOpen));
      });
      trigger.title = title;
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.style.display = 'inline-flex';
      trigger.style.alignItems = 'center';
      trigger.style.gap = '6px';

      const textSpan = document.createElement('span');
      const caretSpan = document.createElement('span');
      caretSpan.textContent = '▾';
      caretSpan.style.opacity = '0.7';
      trigger.replaceChildren(textSpan, caretSpan);

      const list = document.createElement('div');
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', title);
      list.style.cssText = [
        'position:absolute',
        'left:0',
        'bottom:calc(100% + 6px)',
        'min-width:154px',
        'max-height:220px',
        'overflow-y:auto',
        'display:none',
        'flex-direction:column',
        'gap:2px',
        'padding:4px',
        'border-radius:12px',
        'background:rgba(28,31,40,0.94)',
        'backdrop-filter:blur(16px)',
        'border:1px solid rgba(255,255,255,0.14)',
        'box-shadow:0 12px 32px rgba(0,0,0,0.45)',
        'z-index:45',
      ].join(';');

      const syncLabel = (): void => {
        const found = items.find((i) => i.value === currentVal) ?? items[0];
        textSpan.textContent = found ? found.label : title;
      };

      const renderItems = (): void => {
        list.replaceChildren();
        for (const item of items) {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.setAttribute('role', 'option');
          const active = item.value === currentVal;
          opt.setAttribute('aria-selected', String(active));
          opt.textContent = active ? `✓ ${item.label}` : item.label;
          opt.style.cssText = [
            'border:none',
            'border-radius:8px',
            'padding:5px 9px',
            'text-align:left',
            'cursor:pointer',
            'font:inherit',
            `background:${active ? 'rgba(79,124,255,0.24)' : 'transparent'}`,
            `color:${active ? '#9dbbff' : '#e6ebf5'}`,
            `font-weight:${active ? '600' : '400'}`,
          ].join(';');
          opt.addEventListener('click', (evt) => {
            evt.stopPropagation();
            currentVal = item.value;
            syncLabel();
            renderItems();
            list.style.display = 'none';
            trigger.setAttribute('aria-expanded', 'false');
            onChange(item.value);
          });
          list.appendChild(opt);
        }
      };

      window.addEventListener(
        'pointerdown',
        (evt) => {
          if (list.style.display === 'flex' && !wrap.contains(evt.target as Node)) {
            list.style.display = 'none';
            trigger.setAttribute('aria-expanded', 'false');
          }
        },
        { signal: ac.signal }
      );
      window.addEventListener(
        'keydown',
        (evt) => {
          if (evt.key === 'Escape' && list.style.display === 'flex') {
            list.style.display = 'none';
            trigger.setAttribute('aria-expanded', 'false');
          }
        },
        { signal: ac.signal }
      );

      syncLabel();
      renderItems();
      wrap.append(trigger, list);
      return wrap;
    };

    const animSelect = createAppleDropdown(
      '基础动作',
      BASE_ANIMS.map((anim) => ({ value: anim, label: `动作：${anim}` })),
      'idle',
      (val) => {
        petFSM.notifyActivity();
        petFSM.setManualBaseAnim(val as BaseAnimType);
      }
    );

    const clipSelect = createAppleDropdown(
      'VRMA 动捕片段',
      [
        { value: '', label: '动捕：默认' },
        ...listVrmaClips().map((clip) => ({ value: clip.id, label: `动捕：${clip.label}` })),
      ],
      '',
      (clipId) => {
        petFSM.notifyActivity();
        const adapter = formCoordinator.getAdapter();
        if (!adapter) return;
        if (!clipId) adapter.stopClip?.();
        else adapter.playClip?.(clipId);
      }
    );

    const eyeSelect = createAppleDropdown(
      '眼部表情',
      EYE_STYLES.map((eye) => ({ value: eye, label: `表情：${eye}` })),
      'normal',
      (val) => {
        petFSM.notifyActivity();
        currentEye = val as EyeStyleType;
        boneController.setTargetPose({ eye: currentEye });
      }
    );

    speechBtn = makeBtn('说话口型：关', () => {
      petFSM.notifyActivity();
      currentSpeech = !currentSpeech;
      formCoordinator.getAdapter()?.setSpeechActive(currentSpeech);
      if (speechBtn) {
        speechBtn.textContent = currentSpeech ? '说话口型：开' : '说话口型：关';
        speechBtn.style.background = currentSpeech ? '#2e7d5b' : '#262b36';
      }
    });

    heixiuBtn = makeBtn('黑咻：0', () => {
      petFSM.notifyActivity();
      const nextCount = (heixiu.getCount() + 1) % 4;
      heixiu.setCount(nextCount);
      heixiu.setSignText(nextCount > 0 ? '在这里！' : undefined);
      if (heixiuBtn) {
        heixiuBtn.textContent = `黑咻：${nextCount}`;
      }
    });

    const portalBtn = makeBtn('传送门', () => {
      petFSM.notifyActivity();
      void heixiu.playPortalTransition(() => undefined);
    });

    interactionBtn = makeBtn('左键：360°视角', () => {
      stage0OrbitMode = !stage0OrbitMode;
      if (interactionBtn) {
        interactionBtn.textContent = stage0OrbitMode
          ? '左键：360°视角'
          : '左键：摸头/互动';
        interactionBtn.style.background = stage0OrbitMode ? '#262b36' : '#6c4fd6';
      }
    });

    backdropBtn = makeBtn('背景：深灰', () => {
      stage0GridBackdrop = !stage0GridBackdrop;
      if (stage0GridBackdrop) {
        document.body.style.background =
          'repeating-conic-gradient(#353b48 0% 25%, #272b35 0% 50%) 50% / 28px 28px';
      } else {
        document.body.style.background = '#2c303a';
      }
      if (backdropBtn) {
        backdropBtn.textContent = stage0GridBackdrop ? '背景：网格' : '背景：深灰';
      }
    });

    const resetViewBtn = makeBtn('重置视角', () => {
      orbit.azimuth = 0;
      orbit.polar = 1.42;
      resetCamera();
      petFSM.setPosition(window.innerWidth * 0.5, window.innerHeight * 0.86);
    });

    statsEl = document.createElement('span');
    statsEl.style.cssText =
      'padding:4px 8px;border-radius:6px;background:rgba(0,0,0,0.35);color:#9be7c4;font-variant-numeric:tabular-nums;';
    statsEl.textContent = 'Tris: 0 | FPS: 60';

    toolbarEl.append(
      formGroup,
      animSelect,
      clipSelect,
      eyeSelect,
      speechBtn,
      heixiuBtn,
      portalBtn,
      interactionBtn,
      backdropBtn,
      resetViewBtn,
      statsEl
    );
    document.body.appendChild(toolbarEl);
    syncVariantButtons(currentSettings.humanoid_variant);
  }

  // Cached screen hitbox (updated at <=15Hz or on discrete layout changes) for O(1) hit tests & Tauri IPC
  let cachedPetHitbox: HitboxRect = { id: 'pet', x: 0, y: 0, w: 0, h: 0 };
  let lastHitboxReportMs = 0;
  let pointerController: PetPointerController | null = null;

  const containsPoint = (box: HitboxRect, x: number, y: number): boolean =>
    x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
  const isPointInCachedHitbox = (x: number, y: number): boolean =>
    silhouette ? petPixels.some(box => containsPoint(box, x, y)) : containsPoint(cachedPetHitbox, x, y);

  // Send only the newest snapshot if native IPC is slower than rendering.
  let queuedHitboxes: HitboxRect[] | null = null;
  let publishing = false;
  const publishHitboxes = async (boxes: HitboxRect[]): Promise<void> => {
    queuedHitboxes = boxes;
    if (publishing) return;
    publishing = true;
    try {
      while (queuedHitboxes && !disposed) {
        const snapshot = queuedHitboxes;
        queuedHitboxes = null;
        await updateHitboxes(snapshot);
      }
    } catch (error) {
      console.warn('Failed to update desktop hitboxes', error);
      lastReportedHitboxes = null;
    } finally {
      publishing = false;
    }
  };

  const refreshHitboxes = (
    reportTauri = false,
    nowMs = performance.now(),
    forceReport = false
  ): void => {
    const hidden = isEffectivelyHidden();
    const adapter = formCoordinator.getAdapter();
    if (hidden || !adapter) {
      cachedPetHitbox = { id: 'pet', x: 0, y: 0, w: 0, h: 0 };
    } else {
      const pixelHitbox =
        silhouette && petPixels.length > 0
          ? computeHitboxFromPixels(petPixels, 'pet')
          : null;
      cachedPetHitbox =
        pixelHitbox ??
        projectScreenHitbox(
          adapter.root,
          camera,
          window.innerWidth,
          window.innerHeight,
          'pet'
        );
    }
    let nextBoxes = buildHitboxes(cachedPetHitbox, null, null);
    if (hidden) nextBoxes = [];
    else if (silhouette) {
      nextBoxes = [...petPixels];
    }
    const bubbleHitbox = hidden ? null : (director?.bubbleHitbox() ?? null);
    if (bubbleHitbox) nextBoxes = [...nextBoxes, bubbleHitbox];
    const officeHitbox = hidden ? null : (director?.officeHitbox() ?? null);
    if (officeHitbox) nextBoxes = [...nextBoxes, officeHitbox];
    const dropBox = hidden ? null : getDropPromptHitbox();
    if (dropBox) nextBoxes = [...nextBoxes, dropBox];
    const menuHitbox = hidden ? null : petContextMenu.hitbox();
    if (menuHitbox) nextBoxes = [...nextBoxes, menuHitbox];
    lastHitboxReportMs = nowMs;

    statusCapsule.updatePosition(cachedPetHitbox, bubbleHitbox);
    emoteOverlay.updateAnchor(cachedPetHitbox);

    if (
      reportTauri &&
      inTauri &&
      (forceReport || !areHitboxesEqual(lastReportedHitboxes, nextBoxes))
    ) {
      lastReportedHitboxes = nextBoxes;
      void publishHitboxes(nextBoxes);
    }
  };

  const settingsSync = new SettingsSyncCoordinator({
    initialSettings: currentSettings,
    setVariant,
    saveSettings,
    getSettings,
    onApplyRuntime: (settings, meta) => {
      currentSettings = { ...settings };
      visibility.setFullscreenMode(currentSettings.fullscreen_mode);
      if (meta.variantChanged) {
        void formCoordinator.setVariant(currentSettings.humanoid_variant);
      }
      if (meta.fullscreenChanged) {
        syncVisibilityAndFullscreen();
      } else if (meta.scaleChanged) {
        syncPetStageTransform();
        refreshHitboxes(inTauri, performance.now(), meta.isRollback);
      }
    },
  });

  const companionTimer = new CompanionTimer({
    onEvent: (event) => {
      if (event.kind === 'pomodoro' || event.kind === 'reminder') {
        petFSM.notifyActivity();
        director?.speakLocalNotice(event.message, 5.5, true, true, undefined, {
          key: event.kind === 'pomodoro' ? 'pomodoro' : undefined,
        });
        if (event.kind === 'reminder') publishReminders();
        else syncTrayPomodoro();
      } else if (event.kind === 'care') {
        // 深夜提醒一晚只有一次：正好在思考、或别的提醒没读完时，等两分钟内有空再说
        director?.speakLocalNotice(event.message, 5.0, event.duringFocus === true, false, undefined, { keepSec: 120 });
      }
    },
  });
  companionTimer.configure(readCareSettings());

  // 桌宠窗口文件拖放感知提示卡片（仅用户确认点击后才打开聊天或办公区，绝不自动改动文件）
  ensureBubbleTheme();
  const dropPromptEl = document.createElement('div');
  dropPromptEl.dataset.ui = 'drop-prompt';
  dropPromptEl.style.cssText = [
    'position:fixed',
    'left:50%',
    'bottom:16px',
    'transform:translateX(-50%)',
    'z-index:55',
    'display:none',
    // 桌宠窗口只有 360px 宽：文件名和叉一行，两个按钮一行。不写死宽度的话，
    // left:50% 会让卡片最宽只有半个窗口，按钮上的字被挤成一列
    'flex-wrap:wrap',
    'box-sizing:border-box',
    'width:min(264px,calc(100vw - 16px))',
    'align-items:center',
    'gap:8px',
    'padding:8px 11px 10px',
    'border-radius:16px',
    'background:var(--xh-bubble-bg)',
    'backdrop-filter:blur(14px)',
    'border:1px solid var(--xh-bubble-border)',
    'box-shadow:var(--xh-bubble-shadow)',
    'font:12px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif',
    'color:var(--xh-bubble-text)',
    'pointer-events:auto',
  ].join(';');
  const dropLabel = document.createElement('span');
  dropLabel.style.cssText = 'flex:1 1 calc(100% - 40px);min-width:0;max-width:calc(100% - 32px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;';
  const dropChatBtn = document.createElement('button');
  dropChatBtn.type = 'button';
  dropChatBtn.textContent = '在聊天中讨论';
  dropChatBtn.style.cssText = 'order:2;flex:1 0 auto;white-space:nowrap;border:none;border-radius:8px;padding:5px 9px;background:var(--xh-bubble-accent);color:#fff;font:inherit;cursor:pointer;';
  const dropOfficeBtn = document.createElement('button');
  dropOfficeBtn.type = 'button';
  dropOfficeBtn.textContent = '交给小黑整理';
  dropOfficeBtn.style.cssText = 'order:2;flex:1 0 auto;white-space:nowrap;border:1px solid var(--xh-bubble-border);border-radius:8px;padding:4px 9px;background:var(--xh-bubble-raised);color:var(--xh-bubble-text);font:inherit;cursor:pointer;';
  const dropDismissBtn = document.createElement('button');
  dropDismissBtn.type = 'button';
  dropDismissBtn.textContent = '×';
  dropDismissBtn.setAttribute('aria-label', '关闭提示');
  dropDismissBtn.style.cssText = 'order:1;flex:none;border:none;background:transparent;color:var(--xh-bubble-muted);font:14px/1 sans-serif;cursor:pointer;padding:2px 4px;';
  dropPromptEl.append(dropLabel, dropChatBtn, dropOfficeBtn, dropDismissBtn);
  container.appendChild(dropPromptEl);

  let droppedPaths: string[] = [];
  let dropHideTimer: number | undefined;
  const closeDropPrompt = (): void => {
    window.clearTimeout(dropHideTimer);
    dropHideTimer = undefined;
    droppedPaths = [];
    if (dropPromptEl.style.display !== 'none') {
      dropPromptEl.style.display = 'none';
      refreshHitboxes(inTauri, performance.now(), true);
    }
  };
  const showDropPrompt = (paths: string[]): void => {
    if (!paths.length || isEffectivelyHidden()) return;
    droppedPaths = [...paths];
    const firstName = paths[0].split(/[\\/]/).pop() || paths[0];
    dropLabel.textContent = paths.length > 1 ? `已拖入 ${paths.length} 个文件` : `已拖入 ${firstName}`;
    dropPromptEl.style.display = 'flex';
    refreshHitboxes(inTauri, performance.now(), true);
    window.clearTimeout(dropHideTimer);
    dropHideTimer = window.setTimeout(closeDropPrompt, 14_000);
  };
  const getDropPromptHitbox = (): HitboxRect | null => {
    if (dropPromptEl.style.display === 'none') return null;
    const { x, y, width: w, height: h } = dropPromptEl.getBoundingClientRect();
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    return { id: 'pet-drop-prompt', x, y, w, h };
  };
  dropDismissBtn.onclick = closeDropPrompt;
  dropChatBtn.onclick = () => {
    const names = droppedPaths.map((p) => p.split(/[\\/]/).pop() || p).join('、');
    const summary = `我拖给你看这几个本地文件：${names}\n路径参考：${droppedPaths.slice(0, 3).join('\n')}`;
    closeDropPrompt();
    // 内容跟着命令一起交过去排队：聊天窗口没开着时要先加载，打开后马上发事件它还听不到，内容就丢了
    void invoke('cmd_open_chat', { text: summary })
      .catch(console.warn);
  };
  dropOfficeBtn.onclick = () => {
    const names = droppedPaths.map((p) => p.split(/[\\/]/).pop() || p).join('、');
    const prompt = `请帮我查看或处理这些文件：${names}（路径：${droppedPaths.slice(0, 3).join(', ')}）`;
    closeDropPrompt();
    try {
      window.localStorage.setItem('xiaohei.office.prefill', prompt);
    } catch {
      // 忽略禁用 storage 时的降级异常
    }
    void invoke('office_open')
      .then(() => emit('evt_office_prefill', { prompt }))
      .catch(console.warn);
  };

  // 提醒面板（聊天窗口里）和托盘只发请求，计时都在这里跑
  const publishReminders = (): void => {
    if (!inTauri) return;
    void emit('evt_reminders_changed', reminderListItems(companionTimer.listReminders())).catch(() => undefined);
  };
  let trayPomodoroKey = '';
  const syncTrayPomodoro = (): void => {
    if (!inTauri) return;
    const pom = companionTimer.getPomodoroStatus();
    const minutesLeft = pom.phase === 'idle' ? 0 : Math.max(1, Math.ceil(pom.remainingSec / 60));
    const key = `${pom.phase}:${minutesLeft}`;
    if (key === trayPomodoroKey) return;
    trayPomodoroKey = key;
    void invoke('cmd_tray_pomodoro', { phase: pom.phase, minutesLeft }).catch(() => undefined);
  };
  const togglePomodoro = (): void => {
    petFSM.notifyActivity();
    const status = companionTimer.getPomodoroStatus();
    // 开始/停止的那句话由计时器自己说（onEvent 里显示），这里不再重复说一句，免得两条气泡互相顶掉
    if (status.phase === 'idle') {
      companionTimer.startPomodoro();
    } else {
      companionTimer.stopPomodoro();
    }
    syncTrayPomodoro();
  };

  // 计时器按墙上时钟走：渲染循环和这个后台定时器都会调用 tick，但时间只算一遍
  // （以前两边各加一份，小黑可见时番茄钟快一倍）。小黑隐藏、渲染暂停时靠这里继续走。
  let inputIdleSec = 0;
  const tickCompanion = (hidden: boolean): void =>
    companionTimer.tick({ quiet: menuQuiet, autoQuiet: focusAuto, hidden, idleSec: inputIdleSec });
  const backgroundTimerId = window.setInterval(() => {
    if (disposed) return;
    if (inTauri) {
      void invoke<number>('cmd_input_idle')
        .then((sec) => {
          if (Number.isFinite(sec)) inputIdleSec = sec;
        })
        .catch(() => undefined);
    }
    tickCompanion(isEffectivelyHidden() || cornerMiniActive);
    syncTrayPomodoro();
  }, 15_000);

  const petContextMenu = new PetContextMenu({
    root: container,
    onHitboxChange: () => refreshHitboxes(inTauri, performance.now(), true),
    onAction: (action) => {
      petFSM.notifyActivity();
      if (action === 'tray_pomodoro') {
        togglePomodoro();
        return;
      }
      if (inTauri) {
        void invoke('cmd_pet_menu_action', { action }).catch((error) =>
          console.warn('Pet menu action', error)
        );
        return;
      }
      if (action === 'tray_black' || action === 'tray_white') {
        const nextForm: HumanoidVariant = action === 'tray_white' ? 'white' : 'black';
        settingsSync.applyChange({ ...currentSettings, humanoid_variant: nextForm });
      } else if (action === 'tray_rest') {
        menuResting = !menuResting;
        petFSM.setManualBaseAnim(menuResting ? 'sit' : 'idle');
      }
    },
  });

  let activeSignText: string | undefined;
  let activeGestureHint: string | undefined;
  let activeVolumeText: string | undefined;
  let volumeTextTimer: ReturnType<typeof setTimeout> | undefined;
  const syncStatusCapsule = (): void => {
    statusCapsule.setText(activeVolumeText ?? activeSignText ?? activeGestureHint);
    statusCapsule.updatePosition(cachedPetHitbox, director?.bubbleHitbox() ?? null);
  };

  // 滚轮调音量时系统不会弹音量条，在小黑头顶用小胶囊显示一下当前音量，停手 1.2 秒后收起。
  const showVolumeLevel = (level: number): void => {
    activeVolumeText = formatVolumeLabel(level);
    if (volumeTextTimer) clearTimeout(volumeTextTimer);
    volumeTextTimer = setTimeout(() => {
      activeVolumeText = undefined;
      volumeTextTimer = undefined;
      syncStatusCapsule();
    }, 1200);
    syncStatusCapsule();
  };
  ac.signal.addEventListener('abort', () => { if (volumeTextTimer) clearTimeout(volumeTextTimer); });

  const gestureHint = new PetGestureHintController({
    canShow: () =>
      !disposed &&
      !isEffectivelyHidden() &&
      !director?.isThinking() &&
      !petContextMenu.isOpen() &&
      !activeSignText,
    onHintChange: (text) => {
      activeGestureHint = text;
      syncStatusCapsule();
    },
  });

  heixiu.setOnSignTextChange((text) => {
    activeSignText = text;
    if (text) {
      // 若小黑正在主动展示状态或思考文本，立即让出胶囊避免遮挡
      gestureHint.onHostHidden();
    }
    syncStatusCapsule();
  });

  // Pointer & wheel interaction handling
  /** 最近一次拖拽时鼠标按下的位置（窗口内逻辑像素），拖拽摆动以它为支点 */
  let dragGrabPx: { x: number; y: number } | null = null;
  const headRubDetector = new HeadRubDetector();
  pointerController = new PetPointerController({
    domElement: renderer.domElement,
    petFSM,
    headRubDetector,
    getPetHitbox: () => cachedPetHitbox,
    isPointInPetHitbox: isPointInCachedHitbox,
    isOrbitMode: () => !inTauri && stage0OrbitMode,
    onOrbitMove: (dx, dy) => {
      orbit.azimuth -= dx * 0.008;
      orbit.polar = THREE.MathUtils.clamp(orbit.polar - dy * 0.006, 0.35, 2.55);
      applyCameraOrbit();
    },
    onPetPointerDown: () => {
      gestureHint.markInteracted();
      petContextMenu.close();
      if (!director?.isThinking()) {
        director?.interrupt();
      }
    },
    onPetDoubleClick: inTauri
      ? () => {
          gestureHint.markInteracted();
          void invoke('cmd_open_chat').catch((error) =>
            console.warn('Double click open chat', error)
          );
        }
      : undefined,
    onNativeDrag: inTauri ? (x, y) => {
      gestureHint.markInteracted();
      dragGrabPx = { x, y };
      void dragWindow(x, y).catch(error => console.warn('Failed to drag desktop window', error));
    } : undefined,
  });
  if (inTauri) {
    // 双击判定跟着系统设置走（Windows 鼠标设置里的“双击速度”）
    void invoke<number>('cmd_double_click_ms')
      .then((ms) => pointerController?.setDoubleClickWindowMs(ms))
      .catch((error) => console.debug('Double click time', error));
  }

  renderer.domElement.addEventListener(
    'pointermove',
    (evt) => {
      gestureHint.onPointerOverPet(isPointInCachedHitbox(evt.clientX, evt.clientY));
    },
    { signal: ac.signal }
  );

  renderer.domElement.addEventListener(
    'pointerleave',
    () => {
      gestureHint.onPointerLeaveElement();
    },
    { signal: ac.signal }
  );

  renderer.domElement.addEventListener(
    'contextmenu',
    (evt) => {
      if (!isPointInCachedHitbox(evt.clientX, evt.clientY)) {
        return;
      }
      evt.preventDefault();
      gestureHint.markInteracted();
      const pom = companionTimer.getPomodoroStatus();
      petContextMenu.open(evt.clientX, evt.clientY, {
        variant: currentSettings.humanoid_variant,
        resting: director?.isResting() ?? menuResting,
        quiet: menuQuiet,
        watch: menuWatch,
        bossHidden: menuBossHidden,
        pomodoroMinutesLeft: pom.phase !== 'idle' ? Math.max(1, Math.ceil(pom.remainingSec / 60)) : null,
        pomodoroPhase: pom.phase,
        shortcuts: liveShortcuts,
      });
    },
    { signal: ac.signal }
  );

  renderer.domElement.addEventListener(
    'wheel',
    (evt) => {
      if (!inTauri && stage0OrbitMode) {
        evt.preventDefault();
        orbit.distance = THREE.MathUtils.clamp(
          orbit.distance + evt.deltaY * 0.0018,
          0.6,
          6.0
        );
        applyCameraOrbit();
      } else if (
        (evt.shiftKey || evt.altKey)
        && wheelVolumeSteps(evt, isPointInCachedHitbox(evt.clientX, evt.clientY)) !== 0
      ) {
        evt.preventDefault();
        petFSM.notifyActivity();
        void adjustSystemVolume(wheelVolumeSteps(evt, true))
          .then((level) => { if (level !== null) showVolumeLevel(level); })
          .catch((error) => console.debug('Volume wheel', error));
      } else if (inTauri) {
        evt.preventDefault();
        void invoke('cmd_forward_wheel', {
          deltaX: evt.deltaX, deltaY: evt.deltaY, deltaMode: evt.deltaMode,
          ctrl: evt.ctrlKey, alt: evt.altKey,
        }).catch(error => console.debug('Wheel routing', error));
      }
    },
    { passive: false, signal: ac.signal }
  );

  // Sync stage world position via exact camera ray unprojection + bounce transform
  const stageWorldPos = new THREE.Vector3();
  const stageGrabWorld = new THREE.Vector3();
  const stageDragPlane = new THREE.Plane();
  const stageRay = new THREE.Ray();
  const stageCamDir = new THREE.Vector3();
  const stageOrigin = new THREE.Vector3();
  const stageHitPoint = new THREE.Vector3();
  const stageAnchorPoint = new THREE.Vector3();
  const stageUnprojOrigin = new THREE.Vector3();
  const stageUnprojTip = new THREE.Vector3();

  const intersectCameraOriginPlane = (
    ndcX: number,
    ndcY: number,
    out: THREE.Vector3
  ): THREE.Vector3 => {
    camera.updateMatrixWorld();
    camera.getWorldDirection(stageCamDir);
    stageDragPlane.setFromNormalAndCoplanarPoint(stageCamDir, stageOrigin);
    stageUnprojOrigin.setFromMatrixPosition(camera.matrixWorld);
    stageUnprojTip.set(ndcX, ndcY, 0.5).unproject(camera).sub(stageUnprojOrigin).normalize();
    stageRay.set(stageUnprojOrigin, stageUnprojTip);
    const hit = stageRay.intersectPlane(stageDragPlane, out);
    return hit ?? out.set(0, 0, 0);
  };

  const syncPetStageTransform = (): void => {
    const scaleFactor = computeEffectivePetScale(
      currentSettings.pet_scale || 1,
      visibility.getState().fullscreenActive,
      currentSettings.fullscreen_mode
    );
    const yaw = director?.yaw ?? 0;

    const pos = petFSM.getPosition();
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const ndcX = (pos.x / w) * 2 - 1;
    const ndcY = -(pos.y / h) * 2 + 1;

    if (inTauri) {
      // 角色大小最大 145%，相机不再往后退（以前 145% 以上放大和后退互相抵消，拖了没用）
      const distance = 3.0;
      if (distance !== camera.position.z) {
        camera.position.z = distance;
        camera.updateMatrixWorld();
      }
      unprojectNdcToZ0(ndcX, ndcY, camera, stageWorldPos);
      const tilt = director?.tilt ?? 0;
      const grabBlend = director?.grabPivot ?? 0;
      if (dragGrabPx && grabBlend > 1e-3 && Math.abs(tilt) > 1e-4) {
        // 拖拽时绕鼠标抓住的点摆（抓着头拖，头就一直在鼠标下面）；松手后支点平滑回到脚底
        const pivotX = pos.x + (dragGrabPx.x - pos.x) * grabBlend;
        const pivotY = pos.y + (dragGrabPx.y - pos.y) * grabBlend;
        unprojectNdcToZ0((pivotX / w) * 2 - 1, -(pivotY / h) * 2 + 1, camera, stageGrabWorld);
        pivotStageOrigin(stageWorldPos, stageGrabWorld, tilt, stageWorldPos);
      }
      petStage.position.set(stageWorldPos.x, stageWorldPos.y, 0);
    } else {
      const groundNdcY = -(0.86 * 2 - 1);
      intersectCameraOriginPlane(0, groundNdcY, stageAnchorPoint);
      intersectCameraOriginPlane(ndcX, ndcY, stageHitPoint);
      petStage.position.copy(stageHitPoint).sub(stageAnchorPoint);
    }

    petStage.rotation.set(0, yaw, director?.tilt ?? 0);
    petStage.scale.set(scaleFactor, scaleFactor, scaleFactor);
  };

  // Dynamic rAF loop matching computeTargetFps (60 active / 24 idle >= 10s / 0 hidden)
  let rafId: number | null = null;
  let lastRenderMs: number | null = null;
  let nextFrameMs = 0;
  let fpsWindowStart = performance.now();
  let fpsFrameCount = 0;
  let measuredFps = 60;

  let wakeTimerId: number | null = null;
  const scheduleNextFrame = (nowMs?: number): void => {
    if (disposed || rafId !== null || wakeTimerId !== null || petFSM.getTargetFps() === 0) {
      return;
    }
    // 待机 24 FPS 时离下一帧还早：先睡一会儿，别每个刷新周期都空醒一次（见 computeFrameWakeDelayMs）
    const delay = nowMs === undefined || lastRenderMs === null ? 0 : computeFrameWakeDelayMs(nowMs, nextFrameMs);
    if (delay > 0) {
      wakeTimerId = window.setTimeout(() => {
        wakeTimerId = null;
        scheduleNextFrame();
      }, delay);
      return;
    }
    rafId = window.requestAnimationFrame(renderTick);
  };

  const stopRenderLoop = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (wakeTimerId !== null) {
      window.clearTimeout(wakeTimerId);
      wakeTimerId = null;
    }
    lastRenderMs = null;
  };

  const renderTick = (nowMs: number): void => {
    rafId = null;
    if (disposed) {
      return;
    }

    const targetFps = petFSM.getTargetFps();
    if (targetFps === 0) {
      lastRenderMs = null;
      return;
    }

    const interval = 1000 / targetFps;
    if (shouldSkipFrame(nowMs, lastRenderMs, nextFrameMs, interval)) {
      scheduleNextFrame(performance.now());
      return;
    }
    const elapsed = lastRenderMs === null ? 1000 / 60 : nowMs - lastRenderMs;
    // Carry the fractional frame interval across display refreshes (24 FPS on 60 Hz).
    nextFrameMs = advanceNextFrameMs(nowMs, lastRenderMs, nextFrameMs, interval);
    lastRenderMs = nowMs;
    const rawDt = Math.min(0.05, Math.max(0.001, elapsed / 1000));

    director?.step(rawDt, nowMs);
    tickCompanion(cornerMiniActive);
    petFSM.step(rawDt);
    emoteOverlay.setEmotion(boneController.getCurrentEye());
    emoteOverlay.updateAnchor(cachedPetHitbox);
    statusCapsule.updatePosition(cachedPetHitbox, director?.bubbleHitbox() ?? null);
    syncPetStageTransform();
    if (!contextLost) {
      renderer.render(scene, camera);
    }

    const isIdleLowRate =
      targetFps === 24 &&
      petFSM.getState() === 'idle' &&
      petFSM.getBaseAnim() === 'idle' &&
      (!director || director.isStationary());
    const sampled = contextLost
      ? null
      : silhouette?.read(
          nowMs,
          scene,
          camera,
          window.innerWidth,
          window.innerHeight,
          isIdleLowRate,
          [heixiu.group],
          true // 上面刚渲染完主画布，世界矩阵都是新的
        );
    if (sampled) {
      petPixels = sampled;
    }
    if (sampled || nowMs - lastHitboxReportMs >= computeSilhouetteIntervalMs(isIdleLowRate)) {
      refreshHitboxes(inTauri, nowMs);
    }

    fpsFrameCount += 1;
    const fpsWindowElapsed = nowMs - fpsWindowStart;
    if (fpsWindowElapsed >= 500) {
      measuredFps = Math.round((fpsFrameCount * 1000) / fpsWindowElapsed);
      fpsFrameCount = 0;
      fpsWindowStart = nowMs;
    }

    if (statsEl) {
      const tris = renderer.info.render.triangles;
      statsEl.textContent = `Tris: ${tris} | FPS: ${measuredFps} (Target ${targetFps}, ${petFSM.getState()})`;
    }

    scheduleNextFrame(performance.now());
  };

  const updateVisibilityState = (hidden: boolean): void => {
    if (disposed) {
      return;
    }
    const changed = petFSM.getIsHidden() !== hidden;
    petFSM.setHidden(hidden);
    director?.visibilityChanged();
    renderer.domElement.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) {
      gestureHint.onHostHidden();
      petContextMenu.close();
      pointerController?.cancel();
      petPixels = [];
      silhouette?.reset();
      stopRenderLoop();
      refreshHitboxes(inTauri, performance.now(), changed);
    } else {
      lastRenderMs = null;
      scheduleNextFrame();
      refreshHitboxes(inTauri, performance.now(), changed);
    }
  };

  const syncVisibilityAndFullscreen = (): void => {
    const hidden = visibility.isHidden();
    const wantCornerMini =
      !hidden &&
      visibility.getState().fullscreenActive &&
      currentSettings.fullscreen_mode === 'corner_mini';

    if (wantCornerMini && !cornerMiniActive) {
      cornerMiniActive = true;
      preCornerPosition = petFSM.getPosition();
      director?.setCorner(true);
      petFSM.setCornerMini(true);
      petFSM.setPosition(
        Math.max(60, window.innerWidth - 96),
        Math.max(60, window.innerHeight - 32)
      );
    } else if (!wantCornerMini && cornerMiniActive) {
      cornerMiniActive = false;
      director?.setCorner(false);
      petFSM.setCornerMini(false);
      petFSM.setPosition(
        Math.min(preCornerPosition?.x ?? window.innerWidth * 0.5, window.innerWidth),
        window.innerHeight * 0.86
      );
      preCornerPosition = null;
    }

    syncPetStageTransform();
    updateVisibilityState(hidden);
  };

  teardownRuntime = (): void => {
    window.clearInterval(backgroundTimerId);
    window.clearTimeout(dropHideTimer);
    companionTimer.dispose();
    dropPromptEl.remove();
    settingsSync.flushPendingSave();
    settingsSync.dispose();
    director?.dispose();
    pointerController?.dispose();
    gestureHint.dispose();
    petContextMenu.dispose();
    statusCapsule.dispose();
    emoteOverlay.dispose();
    stopRenderLoop();
    petFSM.dispose();
    formCoordinator.dispose();
    heixiu.dispose();
    silhouette?.dispose();
    disposeSoundEffects();
    renderer.dispose();
    renderer.domElement.remove();
    toolbarEl?.remove();
  };

  document.addEventListener(
    'visibilitychange',
    () => {
      visibility.setDocumentHidden(document.hidden);
      syncVisibilityAndFullscreen();
    },
    { signal: ac.signal }
  );

  const applyViewport = () => {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h);
    petPixels = [];
    silhouette?.reset();
    petFSM.setViewportSize(w, h);
    if (cornerMiniActive) {
      petFSM.setPosition(Math.max(60, w - 96), Math.max(60, h - 32));
    }
    syncPetStageTransform();
    director?.refreshLayoutHitboxes();
    refreshHitboxes(true);
  };
  window.addEventListener('resize', applyViewport, { signal: ac.signal });
  // 第一次按到小黑时顺手把音频解锁，之后不是点击直接触发的音效（传送门、摔晕）也有声音
  window.addEventListener('pointerdown', () => primeSoundEffects(), { capture: true, once: true, signal: ac.signal });
  // 朗读开关在聊天窗口里改，这边要跟着马上停
  followTtsSetting(ac.signal);
  // 拖到缩放比例不同的显示器时，逻辑尺寸可能不变、resize 不一定触发；单独盯住 DPR 变化，防止画面发糊
  watchDevicePixelRatio(applyViewport, ac.signal);

  // Tauri IPC event listeners (graceful no-ops in browser mode)
  const registerListener = async (
    factory: Promise<UnlistenFn>
  ): Promise<void> => {
    const unlisten = await factory;
    if (disposed) {
      unlisten();
      return;
    }
    unlistenFns.push(unlisten);
  };

  let appearanceRevision = 0;
  let preferenceRevision = 0;
  let fullscreenRevision = 0;
  let bossRevision = 0;
  const applyExternalVariant = (variant: HumanoidVariant): void => {
    if (settingsSync.applyExternalVariantChange(variant)) {
      currentSettings = settingsSync.getCurrentSettings();
      void formCoordinator.setVariant(variant);
    }
  };
  const applyCustomAnimations = (items: readonly CustomAnimationInfo[]): void => {
    replaceCustomVrmaClips(items);
    formCoordinator.invalidateCustomClips();
  };
  await Promise.all([
    ...(inTauri
      ? [
          registerListener(
            listen<CustomAnimationInfo[]>('evt_animations_updated', ({ payload }) => {
              if (Array.isArray(payload)) {
                applyCustomAnimations(payload);
              }
            })
          ),
          registerListener(listen('evt_pomodoro_toggle', () => togglePomodoro())),
          registerListener(
            listen<unknown>(CARE_SETTINGS_EVENT, ({ payload }) => {
              companionTimer.configure(normalizeCareSettings(payload));
            })
          ),
          registerListener(
            listen<unknown>('evt_reminder_add', ({ payload }) => {
              const request = normalizeReminderRequest(payload);
              if (!request) return;
              companionTimer.addReminder(request.label, request.minutes);
              director?.speakLocalNotice(
                `好，${formatReminderMinutes(request.minutes)}后提醒你：${request.label}`,
                3.5,
                true
              );
              publishReminders();
            })
          ),
          registerListener(
            listen<{ id?: unknown }>('evt_reminder_cancel', ({ payload }) => {
              if (typeof payload?.id === 'string' && companionTimer.cancelReminder(payload.id)) {
                publishReminders();
              }
            })
          ),
          registerListener(listen('evt_reminders_request', () => publishReminders())),
          registerListener(
            listen<AppSettings>('evt_settings_applied', ({ payload }) => {
              preferenceRevision++;
              appearanceRevision++;
              settingsSync.applyPersistedSnapshot(payload);
            })
          ),
          registerListener(
            listen<{ focus?: string; quiet?: boolean; watch?: 'off' | 'active' | 'paused' }>(
              'evt_presence_changed',
              ({ payload }) => {
                if (typeof payload.quiet === 'boolean') menuQuiet = payload.quiet;
                if (payload.focus) focusAuto = payload.focus === 'auto';
                if (payload.watch) menuWatch = payload.watch;
              }
            )
          ),
          registerListener(
            listen('evt_close_pet_menu', () => {
              petContextMenu.close();
            })
          ),
          registerListener(
            listen<Record<string, string | null>>('evt_shortcuts_updated', ({ payload }) => {
              if (payload && typeof payload === 'object') {
                liveShortcuts = { ...payload };
              }
            })
          ),
          registerListener(
            listen<{ clipId?: string }>('evt_preview_animation', ({ payload }) => {
              if (typeof payload?.clipId === 'string' && payload.clipId) {
                director?.interrupt(false);
                petFSM.notifyActivity();
                formCoordinator.getAdapter()?.playClip?.(payload.clipId, { loop: false });
              }
            })
          ),
          registerListener(
            getCurrentWebview().onDragDropEvent((event) => {
              if (event.payload.type === 'drop' && Array.isArray(event.payload.paths)) {
                showDropPrompt(event.payload.paths);
              }
            })
          ),
        ]
      : []),
    registerListener(
      onCursorGlobal((evt) => {
        if (isEffectivelyHidden()) {
          return;
        }
        if (!evt.is_over_pet) {
          headRubDetector.reset();
        }
        // Relax the gaze when the cursor is far outside the compact overlay.
        const margin = 240;
        const nearby = evt.x >= -margin && evt.x <= window.innerWidth + margin
          && evt.y >= -margin && evt.y <= window.innerHeight + margin;
        const pos = petFSM.getPosition();
        petFSM.setCursorPosition(nearby ? evt.x : pos.x, nearby ? evt.y : pos.y - 90);
      })
    ),
    registerListener(
      onSystemState((evt) => {
        fullscreenRevision++;
        const nextFullscreen = Boolean(evt.is_fullscreen);
        if (nextFullscreen !== visibility.getState().fullscreenActive) {
          visibility.setFullscreenActive(nextFullscreen);
          syncVisibilityAndFullscreen();
        }
      })
    ),
    registerListener(
      onVariantChanged((evt) => {
        appearanceRevision++;
        applyExternalVariant(evt.humanoid_variant);
      })
    ),
    registerListener(
      onBossToggle((evt) => {
        bossRevision++;
        const nextBossHidden = Boolean(evt.hidden);
        menuBossHidden = nextBossHidden;
        const { wasBossHidden, isHidden } = visibility.handleBossToggle(nextBossHidden);
        syncVisibilityAndFullscreen();
        if (wasBossHidden && !nextBossHidden && !isHidden) {
          petFSM.notifyActivity();
          if (!heixiu.isTransitionActive()) {
            void heixiu.playPortalTransition(() => undefined);
          }
        }
      })
    ),
  ]);

  if (disposed) {
    return;
  }

  if (inTauri) {
    const presenceInit = await director?.start();
    if (presenceInit && !disposed) {
      menuQuiet = Boolean(presenceInit.quiet);
      focusAuto = (presenceInit as { focus?: string }).focus === 'auto';
      menuWatch = presenceInit.watch ?? 'off';
    }
    const customAnims = await invoke<CustomAnimationInfo[]>(
      'cmd_list_custom_animations',
      { notify: false }
    ).catch(() => undefined);
    if (Array.isArray(customAnims) && !disposed) {
      applyCustomAnimations(customAnims);
    }
    const shortcutsInit = await invoke<Record<string, string | null>>(
      'cmd_shortcut_status'
    ).catch(() => undefined);
    if (shortcutsInit && typeof shortcutsInit === 'object' && !disposed) {
      liveShortcuts = { ...shortcutsInit };
    }
    const prior = { appearanceRevision, bossRevision, fullscreenRevision, preferenceRevision };
    const snapshot = await overlayReady();
    if (disposed) return;
    if (bossRevision === prior.bossRevision) visibility.setBossHidden(snapshot.hidden);
    if (fullscreenRevision === prior.fullscreenRevision) visibility.setFullscreenActive(snapshot.is_fullscreen);
    if (preferenceRevision === prior.preferenceRevision) {
      const latest = { ...snapshot.settings };
      if (appearanceRevision !== prior.appearanceRevision) latest.humanoid_variant = currentSettings.humanoid_variant;
      settingsSync.applyPersistedSnapshot(latest);
    }
  }
  syncVisibilityAndFullscreen();
  await formCoordinator.setVariant(currentSettings.humanoid_variant);
  // 模型加载完、小黑站出来以后才说欢迎语；全屏或老板键隐藏时先存着，等能看见再说，说出口才记“介绍过了”
  if (inTauri && !disposed) {
    const pending = await invoke<boolean>('cmd_welcome_pending').catch(() => false);
    if (pending && !disposed) {
      // 字多了，多留一会儿（找茬报告：6.5 秒没读完就没了）
      director?.speakLocalNotice(welcomeMessage(liveShortcuts), 12, true, true, () => {
        void invoke('cmd_welcome_shown').catch((error) => console.debug('Welcome marker', error));
      });
    }
  }
}
