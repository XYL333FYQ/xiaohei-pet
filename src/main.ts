import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getDesktopScene } from './bridge/desktopBridge';
import { PetDirector } from './scene/petDirector';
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
  onOpenSettings,
  onSystemState,
  saveSettings,
  setVariant,
  updateHitboxes,
  type UnlistenFn,
} from './bridge/tauriBridge';
import { SilhouetteReader } from './scene/silhouette';
import { BoneController } from './scene/boneController';
import { FormCoordinator } from './scene/formCoordinator';
import { HeixiuEffect } from './scene/heixiuEffect';
import {
  HeadRubDetector,
  PetFSM,
  PetPointerController,
  projectScreenHitbox,
  unprojectNdcToZ0,
} from './scene/petFSM';
import { createFlatSceneLights } from './scene/toonMaterial';
import {
  DesktopVisibilityController,
  SettingsModal,
  SettingsSyncCoordinator,
  areHitboxesEqual,
  buildHitboxes,
  computeEffectivePetScale,
} from './ui/SettingsModal';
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
    antialias: !inTauri,
    powerPreference: 'low-power',
  });
  renderer.setPixelRatio(
    inTauri ? 1 : Math.min(window.devicePixelRatio || 1, 2)
  );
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
  const shortcuts = inTauri ? await invoke<{boss: string | null}>('cmd_shortcut_status') : undefined;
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
  let cornerMiniActive = false;
  let preCornerPosition: { x: number; y: number } | null = null;
  let lastReportedHitboxes: HitboxRect[] | null = null;
  const silhouette = inTauri ? new SilhouetteReader(renderer.getContext() as WebGL2RenderingContext) : null;
  let petPixels: HitboxRect[] = [];
  let settingsModal: SettingsModal | null = null;
  let director: PetDirector | undefined;

  const visibility = new DesktopVisibilityController({
    documentHidden: document.hidden,
    bossHidden: false,
    fullscreenActive: false,
    fullscreenMode: currentSettings.fullscreen_mode,
  });

  const isEffectivelyHidden = (): boolean => visibility.isHidden();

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
    desktopPhysics: inTauri,
  });
  if (inTauri) director = new PetDirector({
    root: container, pet: petFSM, bones: boneController, model: formCoordinator, heixiu,
    isAvailable: () => !isEffectivelyHidden() && !cornerMiniActive && !settingsModal?.isOpen(),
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
    const variants: Array<[HumanoidVariant, string]> = [
      ['black', '黑发小黑'],
      ['white', '白发小黑'],
    ];
    for (const [form, label] of variants) {
      const btn = makeBtn(label, () => {
        petFSM.notifyActivity();
        const nextSettings = { ...currentSettings, humanoid_variant: form };
        settingsModal?.updateSettings(nextSettings);
        settingsSync.applyChange(nextSettings);
      });
      variantButtons.set(form, btn);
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

    heixiuBtn = makeBtn('黑咻: 0', () => {
      petFSM.notifyActivity();
      const nextCount = (heixiu.getCount() + 1) % 4;
      heixiu.setCount(nextCount);
      heixiu.setSignText(nextCount > 0 ? '在这里！' : undefined);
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
      resetCamera();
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
      heixiuBtn,
      portalBtn,
      interactionBtn,
      backdropBtn,
      resetViewBtn,
      settingsBtn,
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
      cachedPetHitbox = projectScreenHitbox(
        adapter.root,
        camera,
        window.innerWidth,
        window.innerHeight,
        'pet'
      );
    }
    const modalHitbox = hidden ? null : (settingsModal?.getHitboxRect() ?? null);
    const dragViewport =
      !hidden && pointerController?.isDragging()
        ? { w: window.innerWidth, h: window.innerHeight }
        : null;
    let nextBoxes = buildHitboxes(cachedPetHitbox, modalHitbox, dragViewport);
    if (hidden) nextBoxes = [];
    else if (silhouette && !dragViewport) {
      nextBoxes = modalHitbox ? [...petPixels, modalHitbox] : petPixels;
    }
    const officeHitbox = hidden ? null : director?.officeHitbox();
    if (officeHitbox) nextBoxes = [...nextBoxes, officeHitbox];
    lastHitboxReportMs = nowMs;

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
      if (meta.isRollback) {
        settingsModal?.updateSettings(currentSettings);
      }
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

  settingsModal = new SettingsModal({
    container,
    initialSettings: currentSettings,
    bossShortcut: shortcuts?.boss,
    onPlayAnimation: anim => petFSM.setManualBaseAnim(anim),
    launchActions: director ? [
      { label: '聊天', run: () => invoke('cmd_open_chat') },
      { label: '办公', run: () => invoke('office_open') },
      { label: '攀窗', run: async () => director?.climbNearby() },
    ] : undefined,
    onSettingsChange: (next) => {
      settingsSync.applyChange(next);
    },
    onOpenChange: (isOpen) => {
      if (inTauri) {
        director?.visibilityChanged();
        void invoke('cmd_desktop_pause', { paused: isOpen }).catch(() => undefined);
      }
      if (!isOpen) {
        settingsSync.flushPendingSave();
      }
      refreshHitboxes(inTauri, performance.now(), true);
    },
    onHitboxChange: () => {
      refreshHitboxes(inTauri, performance.now(), false);
    },
  });

  // Pointer & wheel interaction handling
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
    onDragStateChange: (dragging) => {
      if (!dragging) {
        syncPetStageTransform();
      }
      refreshHitboxes(inTauri, performance.now(), true);
    },
    onPetPointerDown: () => director?.interrupt(),
    onNativeDrag: inTauri ? (x, y) => {
      void dragWindow(x, y).catch(error => console.warn('Failed to drag desktop window', error));
    } : undefined,
  });

  renderer.domElement.addEventListener(
    'contextmenu',
    (evt) => {
      if (inTauri) {
        evt.preventDefault();
        if (isPointInCachedHitbox(evt.clientX, evt.clientY)) {
          void invoke('cmd_pet_menu').catch(error => console.warn('Pet menu', error));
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
      if (!inTauri && stage0OrbitMode) {
        evt.preventDefault();
        orbit.distance = THREE.MathUtils.clamp(
          orbit.distance + evt.deltaY * 0.0018,
          0.6,
          6.0
        );
        applyCameraOrbit();
      } else if (evt.shiftKey && evt.deltaY !== 0 && isPointInCachedHitbox(evt.clientX, evt.clientY)) {
        evt.preventDefault();
        petFSM.notifyActivity();
        const steps = evt.deltaY < 0 ? 1 : -1;
        void adjustSystemVolume(steps);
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
    const bounce = petFSM.getBounceScale();
    const tilt = petFSM.getDragTilt();
    const yaw = petFSM.getFacingYaw() + (director?.yaw ?? 0);

    const pos = petFSM.getPosition();
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const fallOffset = Math.sin(director?.tilt ?? 0) * 68;
    const ndcX = ((pos.x + fallOffset) / w) * 2 - 1;
    const ndcY = -(pos.y / h) * 2 + 1;

    if (inTauri) {
      const distance = 3.0 * Math.max(1, scaleFactor / 1.45);
      if (distance !== camera.position.z) {
        camera.position.z = distance;
        camera.updateMatrixWorld();
      }
      unprojectNdcToZ0(ndcX, ndcY, camera, stageWorldPos);
      petStage.position.set(stageWorldPos.x, stageWorldPos.y, 0);
    } else {
      const groundNdcY = -(0.86 * 2 - 1);
      intersectCameraOriginPlane(0, groundNdcY, stageAnchorPoint);
      intersectCameraOriginPlane(ndcX, ndcY, stageHitPoint);
      petStage.position.copy(stageHitPoint).sub(stageAnchorPoint);
    }

    petStage.rotation.set(0, yaw, tilt + (director?.tilt ?? 0));
    petStage.scale.set(
      scaleFactor * bounce.x,
      scaleFactor * bounce.y,
      scaleFactor
    );

  };

  // Dynamic rAF loop matching computeTargetFps (60 active / 24 idle >= 10s / 0 hidden)
  let rafId: number | null = null;
  let lastRenderMs: number | null = null;
  let nextFrameMs = 0;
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

    const interval = 1000 / targetFps;
    if (lastRenderMs !== null && nowMs + 0.75 < nextFrameMs) {
      scheduleNextFrame();
      return;
    }
    const elapsed = lastRenderMs === null ? 1000 / 60 : nowMs - lastRenderMs;
    // Carry the fractional frame interval across display refreshes (24 FPS on 60 Hz).
    nextFrameMs = lastRenderMs === null || nowMs - nextFrameMs > interval
      ? nowMs + interval : nextFrameMs + interval;
    lastRenderMs = nowMs;
    const rawDt = Math.min(0.05, Math.max(0.001, elapsed / 1000));

    director?.step(rawDt, nowMs);
    petFSM.step(rawDt);
    syncPetStageTransform();
    renderer.render(scene, camera);

    const sampled = silhouette?.read(nowMs);
    if (sampled) petPixels = sampled;
    if (sampled || nowMs - lastHitboxReportMs >= 66) {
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
    director?.visibilityChanged();
    renderer.domElement.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) {
      pointerController?.cancel();
      petPixels = [];
      silhouette?.reset();
      if (settingsModal?.isOpen()) {
        settingsModal.close();
      }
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
      petFSM.setCornerMini(true);
      petFSM.setPosition(
        Math.max(60, window.innerWidth - 96),
        Math.max(60, window.innerHeight - 32)
      );
    } else if (!wantCornerMini && cornerMiniActive) {
      cornerMiniActive = false;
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
    settingsSync.flushPendingSave();
    settingsSync.dispose();
    director?.dispose();
    pointerController?.dispose();
    stopRenderLoop();
    settingsModal?.dispose();
    petFSM.dispose();
    formCoordinator.dispose();
    heixiu.dispose();
    silhouette?.dispose();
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

  window.addEventListener(
    'resize',
    () => {
      const w = Math.max(1, window.innerWidth);
      const h = Math.max(1, window.innerHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      petPixels = [];
      silhouette?.reset();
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

  let appearanceRevision = 0;
  let preferenceRevision = 0;
  let fullscreenRevision = 0;
  let bossRevision = 0;
  const applyExternalVariant = (variant: HumanoidVariant): void => {
    if (settingsSync.applyExternalVariantChange(variant)) {
      currentSettings = settingsSync.getCurrentSettings();
      settingsModal?.updateSettings(currentSettings);
      void formCoordinator.setVariant(variant);
    }
  };
  await Promise.all([
    ...(inTauri ? [registerListener(listen<AppSettings>('evt_settings_applied', ({ payload }) => {
      preferenceRevision++;
      appearanceRevision++;
      settingsSync.applyPersistedSnapshot(payload);
      settingsModal?.updateSettings(payload);
    }))] : []),
    registerListener(
      onCursorGlobal((evt) => {
        if (isEffectivelyHidden()) {
          return;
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
      onOpenSettings(() => {
        if (!visibility.handleOpenSettings(inTauri)) {
          return;
        }
        syncVisibilityAndFullscreen();
        settingsModal?.open();
      })
    ),
    registerListener(
      onBossToggle((evt) => {
        bossRevision++;
        const nextBossHidden = Boolean(evt.hidden);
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
    await director?.start();
    const prior = { appearanceRevision, bossRevision, fullscreenRevision, preferenceRevision };
    const snapshot = await overlayReady();
    if (disposed) return;
    if (bossRevision === prior.bossRevision) visibility.setBossHidden(snapshot.hidden);
    if (fullscreenRevision === prior.fullscreenRevision) visibility.setFullscreenActive(snapshot.is_fullscreen);
    if (preferenceRevision === prior.preferenceRevision) {
      const latest = { ...snapshot.settings };
      if (appearanceRevision !== prior.appearanceRevision) latest.humanoid_variant = currentSettings.humanoid_variant;
      settingsSync.applyPersistedSnapshot(latest);
      settingsModal?.updateSettings(latest);
    }
  }
  syncVisibilityAndFullscreen();
  await formCoordinator.setVariant(currentSettings.humanoid_variant);
}

async function startWindow(): Promise<void> {
  const root = document.getElementById('app') ?? document.body;
  if (isTauriRuntime()) {
    const view = new URLSearchParams(location.search).get('window');
    if (view === 'chat') {
      const { mountChatWindow } = await import('./ui/ChatWindow');
      const dispose = mountChatWindow(root, {
        getScene: getDesktopScene,
        selectRegion: () => invoke('cmd_open_capture'),
      });
      window.addEventListener('pagehide', dispose, { once: true });
      return;
    }
    if (view === 'capture') {
      const { mountCaptureWindow } = await import('./ui/CaptureWindow');
      await mountCaptureWindow(root);
      return;
    }
    if (view === 'office') {
      const { mountOfficeWindow } = await import('./ui/OfficeWindow');
      await mountOfficeWindow(root);
      return;
    }
  }
  await bootstrap();
}

void startWindow().catch(error => {
  console.error('Failed to bootstrap Project Xiaohei', error);
  const root = document.getElementById('app');
  if (root && new URLSearchParams(location.search).has('window')) {
    root.textContent = '小黑窗口无法打开：' + String(error);
  }
});
