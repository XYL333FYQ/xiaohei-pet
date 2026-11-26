import * as THREE from 'three';
import {
  adjustSystemVolume,
  getSettings,
  isTauriRuntime,
  onCursorGlobal,
  onFormChanged,
  onSystemState,
  setForm,
  updateHitboxes,
} from './bridge/tauriBridge';
import { BoneController } from './scene/boneController';
import { FormCoordinator } from './scene/formCoordinator';
import { HeixiuEffect } from './scene/heixiuEffect';
import { PetFSM, projectScreenHitbox } from './scene/petFSM';
import { createFlatSceneLights } from './scene/toonMaterial';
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

  document.documentElement.style.background = inTauri ? 'transparent' : '#2c303a';
  document.body.style.background = inTauri ? 'transparent' : '#2c303a';

  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance',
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
  let currentEye: EyeStyleType = 'normal';
  let currentSpeech = false;
  let stage0OrbitMode = !inTauri;
  let stage0GridBackdrop = false;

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
      if (!petFSM.isRedDotMode()) {
        redDotEl.style.display = 'none';
        if (redDotBtn) {
          redDotBtn.textContent = '红点逗猫: 关';
          redDotBtn.style.background = '#262b36';
        }
      }
      if (inTauri) {
        reportHitboxesNow();
      }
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
      btn.addEventListener('click', onClick);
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
          void setForm('cat_only', currentSettings.humanoid_variant);
          void formCoordinator.setSettings(
            'cat_only',
            currentSettings.humanoid_variant,
            currentSettings.auto_return_delay_sec
          );
        } else {
          const variant = form === 'humanoid_white' ? 'white' : 'black';
          currentSettings = { ...currentSettings, humanoid_variant: variant };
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
    animSelect.addEventListener('change', () => {
      petFSM.notifyActivity();
      const anim = animSelect.value as BaseAnimType;
      petFSM.setManualBaseAnim(anim);
    });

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
    eyeSelect.addEventListener('change', () => {
      petFSM.notifyActivity();
      currentEye = eyeSelect.value as EyeStyleType;
      boneController.setTargetPose({ eye: currentEye });
    });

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
      const next = !petFSM.isRedDotMode();
      petFSM.setRedDotMode(next, window.innerWidth * 0.72, window.innerHeight * 0.84);
      const active = petFSM.isRedDotMode();
      redDotEl.style.display = active ? 'block' : 'none';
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
      statsEl
    );
    document.body.appendChild(toolbarEl);
    syncFormButtons('cat');
  }

  // Hitbox reporting (for Tauri DPI click-through)
  let lastHitboxReportMs = 0;
  const reportHitboxesNow = (): void => {
    const adapter = formCoordinator.getAdapter();
    if (!adapter) {
      return;
    }
    const boxes: HitboxRect[] = [
      projectScreenHitbox(
        adapter.root,
        camera,
        window.innerWidth,
        window.innerHeight,
        'pet'
      ),
    ];
    void updateHitboxes(boxes);
  };

  // Pointer & wheel interaction handling
  let pointerDown = false;
  let pointerMoved = false;
  let pointerStartX = 0;
  let pointerStartY = 0;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastPointerTime = performance.now();
  let lastHeadRubX = 0;
  let lastHeadRubDist = 0;

  renderer.domElement.addEventListener('pointerdown', (evt) => {
    pointerDown = true;
    pointerMoved = false;
    pointerStartX = evt.clientX;
    pointerStartY = evt.clientY;
    lastPointerX = evt.clientX;
    lastPointerY = evt.clientY;
    lastPointerTime = performance.now();

    if (inTauri || !stage0OrbitMode) {
      petFSM.startDrag(evt.clientX, evt.clientY);
    }
  });

  window.addEventListener('pointermove', (evt) => {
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

      if (petFSM.getState() === 'dragging') {
        petFSM.dragMove(evt.clientX, evt.clientY, dt);
        return;
      }
    }

    petFSM.setCursorPosition(evt.clientX, evt.clientY);

    // Detect continuous horizontal rubbing over upper pet region to trigger petting
    const adapter = formCoordinator.getAdapter();
    if (adapter && !pointerDown) {
      const box = projectScreenHitbox(
        adapter.root,
        camera,
        window.innerWidth,
        window.innerHeight
      );
      const inHeadZone =
        box.w > 0 &&
        evt.clientX >= box.x &&
        evt.clientX <= box.x + box.w &&
        evt.clientY >= box.y &&
        evt.clientY <= box.y + box.h * 0.42;

      if (inHeadZone) {
        if (Math.sign(dx) !== Math.sign(lastHeadRubX) && Math.abs(dx) > 1) {
          lastHeadRubDist += Math.abs(dx);
          if (lastHeadRubDist >= 24) {
            petFSM.onPetHead();
            lastHeadRubDist = 0;
          }
        }
        lastHeadRubX = dx;
      } else {
        lastHeadRubDist = 0;
      }
    }
  });

  window.addEventListener('pointerup', () => {
    if (!pointerDown) {
      return;
    }
    pointerDown = false;

    if (petFSM.getState() === 'dragging') {
      petFSM.endDrag();
    }

    if (!pointerMoved) {
      petFSM.onClick();
    }
  });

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
      } else {
        const steps = evt.deltaY < 0 ? 1 : -1;
        void adjustSystemVolume(steps);
      }
    },
    { passive: false }
  );

  // Sync Stage position & bounce transform from PetFSM to petStage
  const syncPetStageTransform = (): void => {
    const adapter = formCoordinator.getAdapter();
    const scaleFactor = THREE.MathUtils.clamp(currentSettings.pet_scale || 1, 0.5, 2.5);
    const bounce = petFSM.getBounceScale();
    const tilt = petFSM.getDragTilt();
    const yaw = petFSM.getFacingYaw();

    if (inTauri) {
      const pos = petFSM.getPosition();
      const ndcX = (pos.x / Math.max(1, window.innerWidth)) * 2 - 1;
      const ndcY = -(pos.y / Math.max(1, window.innerHeight)) * 2 + 1;
      const worldX = ndcX * 1.8;
      const worldY = ndcY * 1.05;
      petStage.position.set(worldX, worldY, 0);
    } else {
      const pos = petFSM.getPosition();
      const offsetX =
        ((pos.x - window.innerWidth * 0.5) / Math.max(1, window.innerWidth)) * 1.8;
      const offsetY =
        ((window.innerHeight * 0.86 - pos.y) / Math.max(1, window.innerHeight)) * 1.1;
      petStage.position.set(offsetX, Math.max(-0.2, offsetY), 0);
    }

    petStage.rotation.set(0, yaw, tilt);
    petStage.scale.set(
      scaleFactor * bounce.x,
      scaleFactor * bounce.y,
      scaleFactor
    );

    if (adapter && !petFSM.isRedDotMode() && redDotEl.style.display !== 'none') {
      redDotEl.style.display = 'none';
    }
  };

  // Dynamic rAF loop matching computeTargetFps (60 active / 24 idle >= 10s / 0 hidden)
  let rafId: number | null = null;
  let lastRenderMs: number | null = null;
  let fpsWindowStart = performance.now();
  let fpsFrameCount = 0;
  let measuredFps = 60;

  const scheduleNextFrame = (): void => {
    if (rafId !== null || petFSM.getTargetFps() === 0) {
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

    if (inTauri && nowMs - lastHitboxReportMs >= 66) {
      lastHitboxReportMs = nowMs;
      reportHitboxesNow();
    }

    scheduleNextFrame();
  };

  const updateVisibilityState = (hidden: boolean): void => {
    petFSM.setHidden(hidden);
    renderer.domElement.style.visibility = hidden ? 'hidden' : 'visible';
    if (hidden) {
      stopRenderLoop();
    } else {
      lastRenderMs = null;
      scheduleNextFrame();
    }
  };

  document.addEventListener('visibilitychange', () => {
    updateVisibilityState(document.hidden);
  });

  window.addEventListener('resize', () => {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    petFSM.setViewportSize(w, h);
  });

  // Tauri IPC event listeners (graceful no-ops in browser mode)
  await onCursorGlobal((evt) => {
    petFSM.setCursorPosition(evt.x, evt.y);
  });

  await onSystemState((evt) => {
    if (evt.is_fullscreen) {
      if (currentSettings.fullscreen_mode === 'hide') {
        updateVisibilityState(true);
      } else if (currentSettings.fullscreen_mode === 'corner_mini') {
        updateVisibilityState(false);
        petFSM.setPosition(window.innerWidth - 96, window.innerHeight - 32);
      } else {
        updateVisibilityState(false);
      }
    } else if (petFSM.getIsHidden() && !document.hidden) {
      updateVisibilityState(false);
    }
  });

  await onFormChanged((evt) => {
    currentSettings = {
      ...currentSettings,
      form_mode: evt.form_mode,
      humanoid_variant: evt.humanoid_variant,
    };
    void formCoordinator.setSettings(
      evt.form_mode,
      evt.humanoid_variant,
      currentSettings.auto_return_delay_sec
    );
  });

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
