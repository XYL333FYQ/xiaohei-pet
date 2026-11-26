import * as THREE from 'three';
import {
  adjustSystemVolume,
  getSettings,
  isTauriRuntime,
  onBossToggle,
  onCursorGlobal,
  onFormChanged,
  onOpenSettings,
  onSystemState,
  saveSettings,
  setForm,
  updateHitboxes,
  type UnlistenFn,
} from './bridge/tauriBridge';
import { BoneController } from './scene/boneController';
import { FormCoordinator } from './scene/formCoordinator';
import { HeixiuEffect } from './scene/heixiuEffect';
import {
  HeadRubDetector,
  PetFSM,
  projectScreenHitbox,
  unprojectNdcToZ0,
} from './scene/petFSM';
import { createFlatSceneLights } from './scene/toonMaterial';
import {
  SettingsModal,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectiveHidden,
  computeEffectivePetScale,
} from './ui/SettingsModal';
import type {
  ActiveForm,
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
  'peek_edge',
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

async function bootstrap(): Promise<void> {
  const container = document.getElementById('app') ?? document.body;
  const inTauri = isTauriRuntime();
  const ac = new AbortController();
  const unlistenFns: UnlistenFn[] = [];
  let disposed = false;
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

  const heixiu = new HeixiuEffect({ transitionDurationSec: 0.42 });
  petStage.add(heixiu.group);

  let currentSettings: AppSettings = await getSettings();
  if (disposed) {
    heixiu.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    return;
  }

  let currentEye: EyeStyleType = 'normal';
  let currentSpeech = false;
  let stage0OrbitMode = !inTauri;
  let stage0GridBackdrop = false;
  let documentHidden = document.hidden;
  let bossHidden = false;
  let fullscreenActive = false;
  let cornerMiniActive = false;
  let lastReportedHitboxes: HitboxRect[] | null = null;
  let lastSyncedRedDot = false;
  let settingsModal: SettingsModal | null = null;

  const isEffectivelyHidden = (): boolean =>
    computeEffectiveHidden({
      documentHidden,
      bossHidden,
      fullscreenActive,
      fullscreenMode: currentSettings.fullscreen_mode,
    });

  const boneController = new BoneController();
  const formCoordinator = new FormCoordinator({
    scene: petStage,
    heixiu,
    onFormChanged: (form) => {
      syncCameraPresetForForm(form);
      syncFormButtons(form);
      const nextAdapter = formCoordinator.getAdapter();
      if (nextAdapter) {
        nextAdapter.setSpeechActive(currentSpeech);
        if (currentEye !== 'normal') {
          boneController.setTargetPose({ eye: currentEye });
        }
      }
      syncRedDotUi();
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
  });

  const syncCameraPresetForForm = (form: ActiveForm): void => {
    if (!inTauri) {
      orbit.targetY = form === 'cat' ? 0.26 : 0.38;
      orbit.distance = form === 'cat' ? 1.68 : 2.65;
      applyCameraOrbit();
    } else {
      camera.position.set(0, form === 'cat' ? 0.36 : 0.65, form === 'cat' ? 2.8 : 3.2);
      camera.lookAt(0, form === 'cat' ? 0.22 : 0.45, 0);
      camera.updateMatrixWorld();
    }
  };

  syncCameraPresetForForm('cat');

  // Red-dot visual cursor for Stage 0 & cat teaser mode
  const redDotEl = document.createElement('div');
  redDotEl.style.cssText = [
    'position: fixed',
    'width: 14px',
    'height: 14px',
    'border-radius: 50%',
    'background: radial-gradient(circle, #ff8585 0%, #ff1e1e 65%, rgba(255,30,30,0) 100%)',
    'box-shadow: 0 0 12px 4px rgba(255, 45, 45, 0.75)',
    'pointer-events: none',
    'transform: translate(-50%, -50%)',
    'display: none',
    'z-index: 20',
  ].join(';');
  document.body.appendChild(redDotEl);

  // Stage 0 Preview Floating Toolbar (only rendered outside Tauri runtime)
  let toolbarEl: HTMLDivElement | null = null;
  let statsEl: HTMLSpanElement | null = null;
  const formButtons = new Map<ActiveForm, HTMLButtonElement>();
  let speechBtn: HTMLButtonElement | null = null;
  let redDotBtn: HTMLButtonElement | null = null;
  let heixiuBtn: HTMLButtonElement | null = null;
  let interactionBtn: HTMLButtonElement | null = null;
  let backdropBtn: HTMLButtonElement | null = null;

  const syncFormButtons = (form: ActiveForm): void => {
    for (const [key, btn] of formButtons) {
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
      'border-radius: 14px',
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
    const formDefs: Array<[ActiveForm, string]> = [
      ['cat', '猫形态'],
      ['humanoid_black', '黑发 VRM'],
      ['humanoid_white', '白发 VRM'],
    ];
    for (const [form, label] of formDefs) {
      const btn = makeBtn(label, () => {
        petFSM.notifyActivity();
        if (form === 'cat') {
          currentSettings = { ...currentSettings, form_mode: 'cat_only' };
          settingsModal?.updateSettings(currentSettings);
          void setForm('cat_only', currentSettings.humanoid_variant);
          void formCoordinator.setSettings(
            'cat_only',
            currentSettings.humanoid_variant,
            currentSettings.auto_return_delay_sec
          );
        } else {
          const variant = form === 'humanoid_white' ? 'white' : 'black';
          currentSettings = {
            ...currentSettings,
            form_mode: 'humanoid_only',
            humanoid_variant: variant,
          };
          settingsModal?.updateSettings(currentSettings);
          void setForm('humanoid_only', variant);
          void formCoordinator.setSettings(
            'humanoid_only',
            variant,
            currentSettings.auto_return_delay_sec
          );
        }
      });
      formButtons.set(form, btn);
      formGroup.appendChild(btn);
    }

    const animSelect = document.createElement('select');
    animSelect.title = '基础动作';
    animSelect.style.cssText =
      'background:#262b36;color:#e6ebf5;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:5px 8px;font:inherit;cursor:pointer;';
    for (const anim of BASE_ANIMS) {
      const opt = document.createElement('option');
      opt.value = anim;
      opt.textContent = `动作: ${anim}`;
      animSelect.appendChild(opt);
    }
    animSelect.addEventListener(
      'change',
      () => {
        petFSM.notifyActivity();
        const anim = animSelect.value as BaseAnimType;
        petFSM.setManualBaseAnim(anim);
      },
      { signal: ac.signal }
    );

    const eyeSelect = document.createElement('select');
    eyeSelect.title = '眼部表情';
    eyeSelect.style.cssText =
      'background:#262b36;color:#e6ebf5;border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:5px 8px;font:inherit;cursor:pointer;';
    for (const eye of EYE_STYLES) {
      const opt = document.createElement('option');
      opt.value = eye;
      opt.textContent = `表情: ${eye}`;
      eyeSelect.appendChild(opt);
    }
    eyeSelect.addEventListener(
      'change',
      () => {
        petFSM.notifyActivity();
        currentEye = eyeSelect.value as EyeStyleType;
        boneController.setTargetPose({ eye: currentEye });
      },
      { signal: ac.signal }
    );

    speechBtn = makeBtn('说话口型: 关', () => {
      petFSM.notifyActivity();
      currentSpeech = !currentSpeech;
      formCoordinator.getAdapter()?.setSpeechActive(currentSpeech);
      if (speechBtn) {
        speechBtn.textContent = currentSpeech ? '说话口型: 开' : '说话口型: 关';
        speechBtn.style.background = currentSpeech ? '#2e7d5b' : '#262b36';
      }
    });

    redDotBtn = makeBtn('红点逗猫: 关', () => {
      toggleRedDotMode();
    });

    heixiuBtn = makeBtn('黑咻: 0', () => {
      petFSM.notifyActivity();
      const nextCount = (heixiu.getCount() + 1) % 4;
      heixiu.setCount(nextCount);
      heixiu.setSignText(nextCount > 0 ? 'Stage 0 OK!' : undefined);
      if (heixiuBtn) {
        heixiuBtn.textContent = `黑咻: ${nextCount}`;
      }
    });

    const portalBtn = makeBtn('传送门', () => {
      petFSM.notifyActivity();
      void heixiu.playPortalTransition(() => undefined);
    });

    interactionBtn = makeBtn('左键: 360°视角', () => {
      stage0OrbitMode = !stage0OrbitMode;
      if (interactionBtn) {
        interactionBtn.textContent = stage0OrbitMode
          ? '左键: 360°视角'
          : '左键: 物理拖拽';
        interactionBtn.style.background = stage0OrbitMode ? '#262b36' : '#6c4fd6';
      }
    });

    backdropBtn = makeBtn('背景: 深灰', () => {
      stage0GridBackdrop = !stage0GridBackdrop;
      if (stage0GridBackdrop) {
        document.body.style.background =
          'repeating-conic-gradient(#353b48 0% 25%, #272b35 0% 50%) 50% / 28px 28px';
      } else {
        document.body.style.background = '#2c303a';
      }
      if (backdropBtn) {
        backdropBtn.textContent = stage0GridBackdrop ? '背景: 网格' : '背景: 深灰';
      }
    });

    const resetViewBtn = makeBtn('重置视角', () => {
      orbit.azimuth = 0;
      orbit.polar = 1.42;
      syncCameraPresetForForm(formCoordinator.getActiveForm());
      petFSM.setPosition(window.innerWidth * 0.5, window.innerHeight * 0.86);
    });

    const settingsBtn = makeBtn('设置', () => {
      settingsModal?.toggle();
    });

    statsEl = document.createElement('span');
    statsEl.style.cssText =
      'padding:4px 8px;border-radius:6px;background:rgba(0,0,0,0.35);color:#9be7c4;font-variant-numeric:tabular-nums;';
    statsEl.textContent = 'Tris: 0 | FPS: 60';

    toolbarEl.append(
      formGroup,
      animSelect,
      eyeSelect,
      speechBtn,
      redDotBtn,
      heixiuBtn,
      portalBtn,
      interactionBtn,
      backdropBtn,
      resetViewBtn,
      settingsBtn,
      statsEl
    );
    document.body.appendChild(toolbarEl);
    syncFormButtons('cat');
  }

  const syncRedDotUi = (): void => {
    const active = petFSM.isRedDotMode();
    lastSyncedRedDot = active;
    redDotEl.style.display = active && !isEffectivelyHidden() ? 'block' : 'none';
    if (active) {
      const target = petFSM.getRedDotTarget();
      if (target) {
        redDotEl.style.left = `${target.x}px`;
        redDotEl.style.top = `${target.y}px`;
      }
    }
    if (redDotBtn) {
      redDotBtn.textContent = active ? '红点逗猫: 开' : '红点逗猫: 关';
      redDotBtn.style.background = active ? '#b33a3a' : '#262b36';
    }
    settingsModal?.setRedDotActive(active);
  };

  const toggleRedDotMode = (requested?: boolean): void => {
    const next = requested ?? !petFSM.isRedDotMode();
    petFSM.setRedDotMode(next, window.innerWidth * 0.72, window.innerHeight * 0.84);
    syncRedDotUi();
  };

  let saveSettingsTimer: number | null = null;
  let pendingSettingsPatch: Partial<AppSettings> | null = null;

  const flushPendingSettingsSave = (): void => {
    if (saveSettingsTimer !== null) {
      window.clearTimeout(saveSettingsTimer);
      saveSettingsTimer = null;
    }
    if (pendingSettingsPatch) {
      const patch = pendingSettingsPatch;
      pendingSettingsPatch = null;
      void saveSettings(patch).catch((err) => {
        console.error('Failed to save settings:', err);
      });
    }
  };

  const scheduleSettingsSave = (patch: Partial<AppSettings>): void => {
    pendingSettingsPatch = {
      ...(pendingSettingsPatch ?? {}),
      ...patch,
    };
    if (saveSettingsTimer !== null) {
      window.clearTimeout(saveSettingsTimer);
    }
    saveSettingsTimer = window.setTimeout(() => {
      flushPendingSettingsSave();
    }, 120);
  };

  // Cached screen hitbox (updated at <=15Hz or on discrete layout changes) for O(1) hit tests & Tauri IPC
  let cachedPetHitbox: HitboxRect = { id: 'pet', x: 0, y: 0, w: 0, h: 0 };
  let lastHitboxReportMs = 0;

  const isPointInCachedHitbox = (x: number, y: number): boolean =>
    cachedPetHitbox.w > 0 &&
    cachedPetHitbox.h > 0 &&
    x >= cachedPetHitbox.x &&
    x <= cachedPetHitbox.x + cachedPetHitbox.w &&
    y >= cachedPetHitbox.y &&
    y <= cachedPetHitbox.y + cachedPetHitbox.h;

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
      cachedPetHitbox = projectScreenHitbox(
        adapter.root,
        camera,
        window.innerWidth,
        window.innerHeight,
        'pet'
      );
    }
    const modalHitbox = hidden ? null : (settingsModal?.getHitboxRect() ?? null);
    const nextBoxes = hidden ? [] : buildHitboxes(cachedPetHitbox, modalHitbox);
    lastHitboxReportMs = nowMs;

    if (
      reportTauri &&
      inTauri &&
      (forceReport || !areHitboxesEqual(lastReportedHitboxes, nextBoxes))
    ) {
      lastReportedHitboxes = nextBoxes;
      void updateHitboxes(nextBoxes);
    }
  };

  settingsModal = new SettingsModal({
    container,
    initialSettings: currentSettings,
    initialRedDotActive: petFSM.isRedDotMode(),
    onSettingsChange: (next) => {
      const prev = currentSettings;
      currentSettings = { ...next };

      const formChanged =
        prev.form_mode !== next.form_mode ||
        prev.humanoid_variant !== next.humanoid_variant;
      const delayChanged = prev.auto_return_delay_sec !== next.auto_return_delay_sec;
      const fullscreenChanged = prev.fullscreen_mode !== next.fullscreen_mode;
      const scaleChanged = Math.abs(prev.pet_scale - next.pet_scale) > 1e-4;

      if (formChanged) {
        void setForm(next.form_mode, next.humanoid_variant).catch((err) => {
          console.error('Failed to set form:', err);
        });
      }
      if (formChanged || delayChanged) {
        void formCoordinator.setSettings(
          next.form_mode,
          next.humanoid_variant,
          next.auto_return_delay_sec
        );
      }

      if (delayChanged || fullscreenChanged) {
        if (saveSettingsTimer !== null) {
          window.clearTimeout(saveSettingsTimer);
          saveSettingsTimer = null;
        }
        pendingSettingsPatch = null;
        void saveSettings({
          auto_return_delay_sec: next.auto_return_delay_sec,
          fullscreen_mode: next.fullscreen_mode,
          pet_scale: next.pet_scale,
        }).catch((err) => {
          console.error('Failed to save settings:', err);
        });
      } else if (scaleChanged) {
        scheduleSettingsSave({ pet_scale: next.pet_scale });
      }

      if (fullscreenChanged) {
        syncVisibilityAndFullscreen();
      } else if (scaleChanged) {
        syncPetStageTransform();
        refreshHitboxes(inTauri, performance.now(), false);
      }
    },
    onToggleRedDot: (nextActive) => {
      toggleRedDotMode(nextActive);
    },
    onOpenChange: (isOpen) => {
      if (!isOpen) {
        flushPendingSettingsSave();
      }
      refreshHitboxes(inTauri, performance.now(), true);
    },
    onHitboxChange: () => {
      refreshHitboxes(inTauri, performance.now(), false);
    },
  });

  // Pointer & wheel interaction handling
  const headRubDetector = new HeadRubDetector();
  let pointerDown = false;
  let pointerMoved = false;
  let pointerOnPet = false;
  let dragStarted = false;
  let pointerStartX = 0;
  let pointerStartY = 0;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastPointerTime = performance.now();

  renderer.domElement.addEventListener(
    'pointerdown',
    (evt) => {
      pointerDown = true;
      pointerMoved = false;
      dragStarted = false;
      pointerOnPet = isPointInCachedHitbox(evt.clientX, evt.clientY);
      pointerStartX = evt.clientX;
      pointerStartY = evt.clientY;
      lastPointerX = evt.clientX;
      lastPointerY = evt.clientY;
      lastPointerTime = performance.now();
    },
    { signal: ac.signal }
  );

  window.addEventListener(
    'pointermove',
    (evt) => {
      const now = performance.now();
      const dt = Math.max(0.001, (now - lastPointerTime) / 1000);
      const dx = evt.clientX - lastPointerX;
      const dy = evt.clientY - lastPointerY;
      lastPointerX = evt.clientX;
      lastPointerY = evt.clientY;
      lastPointerTime = now;

      if (petFSM.isRedDotMode()) {
        petFSM.updateRedDotTarget(evt.clientX, evt.clientY);
        redDotEl.style.left = `${evt.clientX}px`;
        redDotEl.style.top = `${evt.clientY}px`;
      }

      if (pointerDown) {
        const totalMove = Math.hypot(
          evt.clientX - pointerStartX,
          evt.clientY - pointerStartY
        );
        if (totalMove > 4) {
          pointerMoved = true;
        }

        if (!inTauri && stage0OrbitMode && evt.buttons === 1) {
          orbit.azimuth -= dx * 0.008;
          orbit.polar = THREE.MathUtils.clamp(orbit.polar - dy * 0.006, 0.35, 2.55);
          applyCameraOrbit();
          petFSM.notifyActivity();
          return;
        }

        if ((inTauri || !stage0OrbitMode) && pointerOnPet) {
          if (!dragStarted && totalMove > 4) {
            dragStarted = true;
            petFSM.startDrag(pointerStartX, pointerStartY);
          }
          if (dragStarted) {
            petFSM.dragMove(evt.clientX, evt.clientY, dt);
          }
        }
        return;
      }

      petFSM.setCursorPosition(evt.clientX, evt.clientY);

      if (headRubDetector.update(evt.clientX, evt.clientY, dx, cachedPetHitbox, now)) {
        petFSM.onPetHead();
      }
    },
    { signal: ac.signal }
  );

  window.addEventListener(
    'pointerup',
    () => {
      if (!pointerDown) {
        return;
      }
      pointerDown = false;

      if (dragStarted) {
        dragStarted = false;
        petFSM.endDrag();
      } else if (!pointerMoved && pointerOnPet) {
        petFSM.onClick();
      }
      pointerOnPet = false;
    },
    { signal: ac.signal }
  );

  renderer.domElement.addEventListener(
    'contextmenu',
    (evt) => {
      if (inTauri) {
        evt.preventDefault();
        if (isPointInCachedHitbox(evt.clientX, evt.clientY)) {
          settingsModal?.open();
        }
        return;
      }
      if (!stage0OrbitMode && isPointInCachedHitbox(evt.clientX, evt.clientY)) {
        evt.preventDefault();
        settingsModal?.open();
      }
    },
    { signal: ac.signal }
  );

  renderer.domElement.addEventListener(
    'wheel',
    (evt) => {
      evt.preventDefault();
      petFSM.notifyActivity();
      if (!inTauri && stage0OrbitMode) {
        orbit.distance = THREE.MathUtils.clamp(
          orbit.distance + evt.deltaY * 0.0018,
          0.6,
          6.0
        );
        applyCameraOrbit();
      } else if (evt.deltaY !== 0 && isPointInCachedHitbox(evt.clientX, evt.clientY)) {
        const steps = evt.deltaY < 0 ? 1 : -1;
        void adjustSystemVolume(steps);
      }
    },
    { passive: false, signal: ac.signal }
  );

  // Sync stage world position via exact camera ray unprojection + bounce transform
  const stageWorldPos = new THREE.Vector3();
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
    const adapter = formCoordinator.getAdapter();
    const scaleFactor = computeEffectivePetScale(
      currentSettings.pet_scale || 1,
      fullscreenActive,
      currentSettings.fullscreen_mode
    );
    const bounce = petFSM.getBounceScale();
    const tilt = petFSM.getDragTilt();
    const yaw = petFSM.getFacingYaw();

    const pos = petFSM.getPosition();
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const ndcX = (pos.x / w) * 2 - 1;
    const ndcY = -(pos.y / h) * 2 + 1;

    if (inTauri) {
      unprojectNdcToZ0(ndcX, ndcY, camera, stageWorldPos);
      petStage.position.set(stageWorldPos.x, stageWorldPos.y, 0);
    } else {
      const groundNdcY = -(0.86 * 2 - 1);
      intersectCameraOriginPlane(0, groundNdcY, stageAnchorPoint);
      intersectCameraOriginPlane(ndcX, ndcY, stageHitPoint);
      petStage.position.copy(stageHitPoint).sub(stageAnchorPoint);
    }

    petStage.rotation.set(0, yaw, tilt);
    petStage.scale.set(
      scaleFactor * bounce.x,
      scaleFactor * bounce.y,
      scaleFactor
    );

    if (adapter && petFSM.isRedDotMode() !== lastSyncedRedDot) {
      syncRedDotUi();
    }
  };

  // Dynamic rAF loop matching computeTargetFps (60 active / 24 idle >= 10s / 0 hidden)
  let rafId: number | null = null;
  let lastRenderMs: number | null = null;
  let fpsWindowStart = performance.now();
  let fpsFrameCount = 0;
  let measuredFps = 60;

  const scheduleNextFrame = (): void => {
    if (disposed || rafId !== null || petFSM.getTargetFps() === 0) {
      return;
    }
    rafId = window.requestAnimationFrame(renderTick);
  };

  const stopRenderLoop = (): void => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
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

    if (lastRenderMs === null) {
      lastRenderMs = nowMs;
    }

    const elapsedMs = nowMs - lastRenderMs;
    const minIntervalMs = targetFps === 24 ? 1000 / 24 : 1000 / 60 - 1;
    if (elapsedMs < minIntervalMs) {
      scheduleNextFrame();
      return;
    }

    lastRenderMs = nowMs;
    const rawDt = Math.max(0.001, elapsedMs / 1000);

    petFSM.step(rawDt);
    syncPetStageTransform();
    renderer.render(scene, camera);

    if (nowMs - lastHitboxReportMs >= 66) {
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

    scheduleNextFrame();
  };

  const updateVisibilityState = (hidden: boolean): void => {
    if (disposed) {
      return;
    }
    const changed = petFSM.getIsHidden() !== hidden;
    petFSM.setHidden(hidden);
    renderer.domElement.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) {
      redDotEl.style.display = 'none';
      if (settingsModal?.isOpen()) {
        settingsModal.close();
      }
      stopRenderLoop();
      refreshHitboxes(inTauri, performance.now(), changed);
    } else {
      syncRedDotUi();
      lastRenderMs = null;
      scheduleNextFrame();
      refreshHitboxes(inTauri, performance.now(), changed);
    }
  };

  const syncVisibilityAndFullscreen = (): void => {
    const hidden = isEffectivelyHidden();
    const wantCornerMini =
      !hidden &&
      fullscreenActive &&
      currentSettings.fullscreen_mode === 'corner_mini';

    if (wantCornerMini && !cornerMiniActive) {
      cornerMiniActive = true;
      petFSM.setPosition(
        Math.max(60, window.innerWidth - 96),
        Math.max(60, window.innerHeight - 32)
      );
    } else if (!wantCornerMini && cornerMiniActive) {
      cornerMiniActive = false;
      const safeX = Math.min(
        Math.max(140, petFSM.getPosition().x),
        Math.max(140, window.innerWidth - 140)
      );
      petFSM.setPosition(safeX);
    }

    syncPetStageTransform();
    updateVisibilityState(hidden);
  };

  teardownRuntime = (): void => {
    flushPendingSettingsSave();
    stopRenderLoop();
    settingsModal?.dispose();
    petFSM.dispose();
    formCoordinator.dispose();
    heixiu.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    redDotEl.remove();
    toolbarEl?.remove();
  };

  document.addEventListener(
    'visibilitychange',
    () => {
      documentHidden = document.hidden;
      syncVisibilityAndFullscreen();
    },
    { signal: ac.signal }
  );

  window.addEventListener(
    'resize',
    () => {
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      petFSM.setViewportSize(w, h);
      if (cornerMiniActive) {
        petFSM.setPosition(Math.max(60, w - 96), Math.max(60, h - 32));
      }
      syncPetStageTransform();
      refreshHitboxes(true);
    },
    { signal: ac.signal }
  );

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

  await Promise.all([
    registerListener(
      onCursorGlobal((evt) => {
        if (isEffectivelyHidden()) {
          return;
        }
        if (petFSM.isRedDotMode()) {
          petFSM.updateRedDotTarget(evt.x, evt.y);
          redDotEl.style.left = `${evt.x}px`;
          redDotEl.style.top = `${evt.y}px`;
        } else {
          petFSM.setCursorPosition(evt.x, evt.y);
        }
      })
    ),
    registerListener(
      onSystemState((evt) => {
        const nextFullscreen = Boolean(evt.is_fullscreen);
        if (nextFullscreen !== fullscreenActive) {
          fullscreenActive = nextFullscreen;
          syncVisibilityAndFullscreen();
        }
      })
    ),
    registerListener(
      onFormChanged((evt) => {
        const changed =
          currentSettings.form_mode !== evt.form_mode ||
          currentSettings.humanoid_variant !== evt.humanoid_variant;
        currentSettings = {
          ...currentSettings,
          form_mode: evt.form_mode,
          humanoid_variant: evt.humanoid_variant,
        };
        settingsModal?.updateSettings(currentSettings);
        if (changed) {
          void formCoordinator.setSettings(
            evt.form_mode,
            evt.humanoid_variant,
            currentSettings.auto_return_delay_sec
          );
        }
      })
    ),
    registerListener(
      onOpenSettings(() => {
        if (inTauri) {
          bossHidden = false;
          documentHidden = false;
        }
        if (!(fullscreenActive && currentSettings.fullscreen_mode === 'hide')) {
          syncVisibilityAndFullscreen();
          settingsModal?.open();
        }
      })
    ),
    registerListener(
      onBossToggle((evt) => {
        const wasBossHidden = bossHidden;
        bossHidden = Boolean(evt.hidden);
        if (!bossHidden && inTauri) {
          documentHidden = false;
        }
        syncVisibilityAndFullscreen();
        if (wasBossHidden && !bossHidden && !isEffectivelyHidden()) {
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

  if (isEffectivelyHidden()) {
    updateVisibilityState(true);
  }

  // Start render loop before mounting initial rig so Heixiu portal transition ticks smoothly
  scheduleNextFrame();

  await formCoordinator.setSettings(
    currentSettings.form_mode,
    currentSettings.humanoid_variant,
    currentSettings.auto_return_delay_sec
  );
}

void bootstrap().catch((err) => {
  console.error('Failed to bootstrap Project Xiaohei:', err);
});
