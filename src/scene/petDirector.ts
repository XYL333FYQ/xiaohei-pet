import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { MathUtils } from 'three';
import { DesktopMotionBridge, getDesktopScene, type DesktopPhase } from '../bridge/desktopBridge';
import { Choreography } from './choreography';
import { CompanionController, readCompanionPreferences } from './companion';
import type { BoneController } from './boneController';
import type { FormCoordinator } from './formCoordinator';
import type { HeixiuEffect } from './heixiuEffect';
import type { PetFSM } from './petFSM';
import type { BaseAnimType, PetPoseInput } from '../types/protocol';

const ANIMATION: Partial<Record<DesktopPhase, BaseAnimType>> = {
  walk: 'walk', jump: 'jump', climb: 'climb', fall: 'fall', stumble: 'stumble', drag: 'fall',
};
const HEAD_OFFSET_PX = 190;

interface DesktopMonitor {
  x: number;
  y: number;
  width: number;
  height: number;
  scale_factor: number;
}

function containsPoint(monitor: DesktopMonitor, x: number, y: number): boolean {
  return x >= monitor.x && x < monitor.x + monitor.width &&
    y >= monitor.y && y < monitor.y + monitor.height;
}

interface DirectorOptions {
  root: HTMLElement;
  pet: PetFSM;
  bones: BoneController;
  model: FormCoordinator;
  heixiu: HeixiuEffect;
  isAvailable(): boolean;
}

export class PetDirector {
  private readonly desktop = new DesktopMotionBridge();
  private readonly choreography: Choreography;
  private readonly companion: CompanionController;
  private readonly bubble = document.createElement('p');
  private readonly listeners: UnlistenFn[] = [];
  private speechUntil = 0;
  private phase: DesktopPhase = 'idle';
  private facing = 1;
  private disposed = false;
  yaw = 0;
  tilt = 0;

  constructor(private readonly options: DirectorOptions) {
    const { root, pet, bones, heixiu } = options;
    this.bubble.setAttribute('role', 'status');
    this.bubble.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100% - 32px);max-height:112px;overflow:hidden;display:none;pointer-events:none;margin:0;padding:9px 14px;box-sizing:border-box;border-radius:15px;color:#18262e;background:#f4f8f4;border:1px solid #76958c;font:14px/1.45 system-ui,sans-serif;overflow-wrap:anywhere;z-index:24;';
    root.append(this.bubble);
    this.choreography = new Choreography({
      applyPose: pose => {
        bones.setTargetPose(pose);
        options.model.getAdapter()?.setGazeTarget(0, 0);
      },
      playAnimation: anim => pet.setManualBaseAnim(anim),
      speak: (message, seconds) => this.speak(message, seconds),
      move: async (kind, id, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        if (kind !== 'look') return this.desktop.move(kind, id, signal);
        const scene = await getDesktopScene();
        const target = scene?.targets.find(item => item.id === id);
        if (!scene || !target || signal.aborted) return false;
        bones.setTargetPose({
          head_yaw: MathUtils.clamp(((target.left + target.right) * 0.5 - scene.x) / 8, -34, 34),
          head_pitch: MathUtils.clamp((target.y - scene.y) / 20, -28, 25),
        });
        return true;
      },
      attendImage: async (kind, point, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        const [scene, monitors] = await Promise.all([
          getDesktopScene(),
          invoke<DesktopMonitor[]>('cmd_desktop_monitors'),
        ]);
        if (!scene || signal.aborted || !options.isAvailable() ||
          !monitors.some(monitor => containsPoint(monitor, point.x, point.y))) return false;

        const petMonitor = monitors.find(monitor => containsPoint(monitor, scene.x, scene.y - 1));
        const scale = petMonitor?.scale_factor || 1;
        const dx = (point.x - scene.x) / scale;
        const dy = (point.y - scene.y) / scale + HEAD_OFFSET_PX;
        const pose: PetPoseInput = {
          head_yaw: MathUtils.clamp(dx / 8, -34, 34),
          head_pitch: MathUtils.clamp(dy / 20, -28, 25),
        };
        // The model's anatomical left arm is on the viewer's right.
        if (kind === 'point_at_image') {
          if (dx >= 0) pose.left_arm = 'reach';
          else pose.right_arm = 'reach';
        }
        bones.setTargetPose(pose);
        options.model.getAdapter()?.setGazeTarget(
          MathUtils.clamp(dx / 120, -1, 1),
          MathUtils.clamp(-dy / 120, -1, 1),
        );
        return true;
      },
      effect: async (effect, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        const preference = readCompanionPreferences().effects;
        if (effect.kind === 'file_task') {
          if (preference !== 'files') return false;
          await invoke('office_delegate_ambient', { text: effect.text });
        } else {
          if (preference === 'performance') return false;
          const command = effect.kind === 'open' ? 'cmd_desktop_open' : 'cmd_desktop_focus';
          await invoke(command, { targetId: effect.targetId });
        }
        return true;
      },
      heixiu: input => {
        heixiu.setCount(input.count);
        heixiu.setSignText(input.sign_text);
        if (input.portal_move) this.portal();
      },
      reset: () => {
        pet.setExternalPoseActive(false);
        this.autonomy(true);
        pet.setManualBaseAnim('idle');
        bones.setTargetPose(undefined);
        options.model.getAdapter()?.setGazeTarget(0, 0);
        heixiu.setCount(0);
        heixiu.setSignText(undefined);
        this.stopSpeech();
      },
    });
    this.companion = new CompanionController({
      getScene: getDesktopScene, isVisible: options.isAvailable,
      onReply: action => this.play(action),
      onError: error => console.debug('Companion response skipped', error),
    });
  }

  private autonomy(enabled: boolean): void {
    void invoke('cmd_desktop_autonomy', { enabled }).catch(() => undefined);
  }

  async start(): Promise<void> {
    const attach = (unlisten: UnlistenFn) => {
      if (this.disposed) unlisten(); else this.listeners.push(unlisten);
    };
    await Promise.all([
      this.desktop.start(motion => {
        this.facing = motion.facing;
        if (this.phase === motion.phase) return;
        this.phase = motion.phase;
        this.options.pet.setDesktopAnimation(ANIMATION[motion.phase]);
        if (motion.phase === 'drag') this.interrupt();
        if (motion.phase === 'portal') this.portal();
      }),
      listen('evt_cloud_pet_reply', ({ payload }) => this.play(payload)).then(attach),
      listen<{ status: string }>('office-companion', ({ payload }) => {
        if (!this.options.isAvailable() || this.choreography.running) return;
        const messages: Record<string, string> = {
          working: '正在处理办公任务', waiting: '办公任务需要确认',
          completed: '办公任务已完成', failed: '办公任务需要查看',
        };
        this.options.heixiu.setCount(payload.status === 'working' ? 1 : 0);
        if (messages[payload.status]) this.speak(messages[payload.status], 3.5);
      }).then(attach),
    ]);
    if (!this.disposed) void this.companion.start();
  }

  private portal(): void {
    if (!this.options.heixiu.isTransitionActive()) {
      void this.options.heixiu.playPortalTransition(() => undefined);
    }
  }

  private play(action: unknown): void {
    if (!this.options.isAvailable() || !this.choreography.start(action)) return;
    this.options.pet.setExternalPoseActive(true);
    this.options.pet.notifyActivity();
    this.autonomy(false);
  }

  async climbNearby(): Promise<void> {
    const scene = await getDesktopScene();
    if (!scene) return;
    const nearest = scene.targets.filter(t => t.kind === 'window' && t.y < scene.y - 40)
      .map(t => ({ t, distance: Math.max(t.left - scene.x, scene.x - t.right, 0) }))
      .sort((a, b) => a.distance + (scene.y - a.t.y) * 0.3 - (b.distance + (scene.y - b.t.y) * 0.3))[0];
    if (!nearest) { this.speak('附近还没有能落脚的窗沿。', 2.6); return; }
    const kind = nearest.distance < 520 && scene.y - nearest.t.y < 750 ? 'climb' : 'portal';
    this.play({ steps: [{ kind, target_id: nearest.t.id, seconds: 1.4 }] });
  }

  private speak(message: string, seconds: number): void {
    this.bubble.textContent = message;
    this.bubble.style.display = 'block';
    this.speechUntil = performance.now() + seconds * 1000;
    this.options.model.getAdapter()?.setSpeechActive(true);
  }

  private stopSpeech(): void {
    this.speechUntil = 0;
    this.bubble.style.display = 'none';
    this.options.model.getAdapter()?.setSpeechActive(false);
  }

  syncMountedRig(): void {
    if (this.speechUntil) this.options.model.getAdapter()?.setSpeechActive(true);
  }

  visibilityChanged(): void {
    this.companion.visibilityChanged();
    if (!this.options.isAvailable()) {
      this.interrupt();
      this.stopSpeech();
    }
  }

  interrupt(): void { this.choreography.cancel(); }

  step(dt: number, now: number): void {
    this.choreography.step(dt);
    if (this.speechUntil && now >= this.speechUntil) this.stopSpeech();
    const moving = this.phase === 'walk' || this.phase === 'climb';
    const tip = this.phase === 'stumble' ? -this.facing * 1.24 : this.phase === 'drag' ? 0.16 : 0;
    this.yaw = MathUtils.damp(this.yaw, moving ? this.facing * 0.58 : 0, 10, dt);
    this.tilt = MathUtils.damp(this.tilt, tip, 12, dt);
  }

  dispose(): void {
    this.disposed = true;
    this.companion.dispose();
    this.interrupt();
    this.desktop.dispose();
    this.listeners.splice(0).forEach(unlisten => unlisten());
    this.bubble.remove();
  }
}
