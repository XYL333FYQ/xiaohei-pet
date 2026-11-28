import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { MathUtils } from 'three';
import { DesktopMotionBridge, getDesktopScene, type DesktopPhase } from '../bridge/desktopBridge';
import { moveToTarget, stable } from './moveToTarget';
import { Choreography } from './choreography';
import { CompanionController } from './companion';
import type { BoneController } from './boneController';
import type { FormCoordinator } from './formCoordinator';
import type { HeixiuEffect } from './heixiuEffect';
import type { PetFSM } from './petFSM';
import type { BaseAnimType, PetPoseInput, HitboxRect, RigMotion } from '../types/protocol';

const ANIMATION: Partial<Record<DesktopPhase, BaseAnimType>> = {
  sit: 'sit', rise: 'idle', observe: 'idle', walk: 'walk', jump: 'jump', climb: 'climb', fall: 'fall', stumble: 'stumble', drag: 'fall',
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
  private readonly officeBadge = document.createElement('button');
  private officeStatus = '';
  private quiet = false;
  private resting = false;
  private corner = false;
  private motion: RigMotion = { progress: 0, seatSupport: null, airSpeed: 0, impact: 0, facing: 1 };
  private directTurn?: string;
  private pending?: { action: unknown; direct: boolean };
  private source: 'direct' | 'ambient' | undefined;
  private holdUntil = 0;
  private bodyPose: PetPoseInput = {};
  private gazePose: PetPoseInput = {};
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
    this.officeBadge.type = 'button';
    this.officeBadge.title = '打开办公任务';
    this.officeBadge.style.cssText = 'position:fixed;right:18%;top:16%;z-index:25;padding:4px 9px;border:1px solid #8aa99c;border-radius:12px;background:#f2f6ec;color:#294236;font:12px/1.4 system-ui;cursor:pointer;display:none';
    this.officeBadge.onclick = () => { void invoke('office_open').catch(console.error); };
    root.append(this.bubble, this.officeBadge);
    this.choreography = new Choreography({
      applyPose: pose => {
        this.bodyPose = pose;
        this.applyPose();
      },
      playAnimation: anim => pet.setPerformanceBase(anim),
      speak: (message, seconds) => this.speak(message, seconds),
      move: async (kind, id, signal) => {
        if (!options.isAvailable() || signal.aborted) return false;
        if (kind !== 'look') return moveToTarget({
          scene: getDesktopScene, move: this.desktop.move.bind(this.desktop),
        }, kind, id, signal, this.source === 'direct');
        const scene = await getDesktopScene();
        const target = scene?.targets.find(item => item.id === id);
        if (!scene || !target || signal.aborted) return false;
        this.gazePose = {
          head_yaw: MathUtils.clamp(((target.left + target.right) * 0.5 - scene.x) / 8, -34, 34),
          head_pitch: MathUtils.clamp((target.y - scene.y) / 20, -28, 25),
        };
        this.applyPose();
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
          const side = dx >= 0 ? 'left' : 'right';
          pose[`${side}_arm`] = 'reach';
          pose[`${side}_shoulder`] = { pitch: MathUtils.clamp(-dy / 6, -48, 48) };
        }
        this.gazePose = pose;
        this.applyPose();
        options.model.getAdapter()?.setGazeTarget(
          MathUtils.clamp(dx / 120, -1, 1),
          MathUtils.clamp(-dy / 120, -1, 1),
        );
        return true;
      },
      release: track => {
        if (track === 'pose') this.bodyPose = {};
        if (track === 'gaze') {
          this.gazePose = {};
          options.model.getAdapter()?.setGazeTarget(0, 0);
        }
        if (track === 'pose' || track === 'gaze') this.applyPose();
        if (track === 'base') pet.setPerformanceBase(this.restPose());
        if (track === 'heixiu') { heixiu.setCount(0); heixiu.setSignText(undefined); }
      },
      heixiu: input => {
        heixiu.setCount(input.count);
        heixiu.setSignText(input.sign_text);
        if (input.portal_move) this.portal();
      },
      reset: () => {
        pet.setExternalPoseActive(false);
        this.autonomy(true);
        this.bodyPose = {};
        this.gazePose = {};
        this.source = undefined;
        pet.setPerformanceBase(this.restPose());
        bones.setTargetPose(undefined);
        options.model.getAdapter()?.setGazeTarget(0, 0);
        heixiu.setCount(0);
        heixiu.setSignText(undefined);
        this.stopSpeech();
      },
    });
    this.companion = new CompanionController({
      getScene: getDesktopScene, isVisible: options.isAvailable,
      onReply: action => this.play(action, false),
      onError: error => console.debug('Companion response skipped', error),
    });
  }

  private autonomy(enabled: boolean): void {
    void invoke('cmd_desktop_autonomy', { enabled: enabled && !this.quiet && !this.resting }).catch(() => undefined);
  }

  async start(): Promise<void> {
    const attach = (unlisten: UnlistenFn) => {
      if (this.disposed) unlisten(); else this.listeners.push(unlisten);
    };
    await Promise.all([
      this.desktop.start(motion => {
        this.facing = motion.facing;
        const previous = this.motion.seatSupport;
        this.motion = {
          progress: motion.progress, seatSupport: motion.seat_support,
          airSpeed: motion.air_speed / 100, impact: motion.impact / 100, facing: motion.facing,
        };
        this.syncContact();
        if (previous !== this.motion.seatSupport && !this.choreography.running && (this.quiet || this.resting)) {
          this.options.pet.setPerformanceBase(this.restPose());
        }
        if (this.phase === motion.phase) return;
        this.phase = motion.phase;
        if (!this.corner) this.options.pet.setDesktopAnimation(ANIMATION[motion.phase]);
        if (motion.phase === 'drag') this.interrupt();
        if (motion.phase === 'observe' && !this.quiet && !this.choreography.running) {
          this.options.bones.setTargetPose({ head_yaw: this.facing * 23, nod: 6, ears: 'alert' });
        }
        if (motion.phase === 'portal') this.portal();
      }),
      listen<{turn_id: string}>('evt_chat_ack', ({ payload }) => {
        this.companion.interruptAmbient();
        this.pending = undefined;
        this.directTurn = payload.turn_id;
        this.holdUntil = performance.now() + 90_000;
        if (stable(this.phase)) this.choreography.cancel();
        else this.choreography.finishLanding();
        if (this.options.isAvailable() && this.phase !== 'drag') {
          this.options.pet.notifyActivity();
          this.options.bones.setTargetPose({ ears: 'alert', head_roll: 6, nod: 7 });
        }
      }).then(attach),
      listen<{turn_id: string}>('evt_chat_cancelled', ({ payload }) => {
        if (payload.turn_id === this.directTurn) this.interrupt();
      }).then(attach),
      listen<{turn_id: string; speech?: string; action?: Record<string, unknown>}>(
        'evt_cloud_pet_reply', ({ payload }) => {
          if (!payload.turn_id || payload.turn_id !== this.directTurn) return;
          this.directTurn = undefined;
          this.holdUntil = 0;
          this.play({ ...payload.action, speech: payload.action?.speech ?? payload.speech }, true);
        }).then(attach),
      listen('evt_pet_toggle_seat', () => {
        this.resting = !this.resting;
        this.interrupt(false);
        this.options.pet.setPerformanceBase(this.restPose());
        this.options.pet.notifyActivity();
        this.autonomy(true);
      }).then(attach),
      listen<boolean>('evt_focus_changed', ({ payload }) => this.setQuiet(payload)).then(attach),
      listen<string>('evt_office_badge', ({ payload }) => {
        this.officeStatus = payload;
        this.updateOfficeBadge();
      }).then(attach),
    ]);
    if (!this.disposed) {
      const badge = await invoke<string>('cmd_office_badge').catch(() => '');
      if (badge && !this.disposed && !this.officeStatus) { this.officeStatus = badge; this.updateOfficeBadge(); }
      const status = await invoke<{ quiet: boolean }>('cmd_presence_status').catch(() => undefined);
      if (status && !this.disposed) this.setQuiet(status.quiet);
      if (!this.disposed) void this.companion.start();
    }
  }

  private portal(): void {
    if (!this.options.heixiu.isTransitionActive()) {
      void this.options.heixiu.playPortalTransition(() => undefined);
    }
  }

  private applyPose(): void {
    this.options.bones.setTargetPose({ ...this.bodyPose, ...this.gazePose });
  }

  private setQuiet(quiet: boolean): void {
    this.quiet = quiet;
    if (quiet) {
      this.companion.interruptAmbient();
      if (this.source === 'ambient') this.choreography.cancel();
      if (!this.choreography.running) this.options.pet.setPerformanceBase(this.restPose());
    } else if (!this.choreography.running) this.options.pet.setPerformanceBase(this.restPose());
    this.autonomy(!this.choreography.running);
    this.updateOfficeBadge();
  }

  private updateOfficeBadge(): void {
    const labels: Record<string, string> = {
      working: '办公中', waiting: '待确认', completed: '办公完成', failed: '查看任务',
    };
    const label = labels[this.officeStatus];
    this.officeBadge.textContent = label || '';
    this.officeBadge.style.display = label && this.options.isAvailable() && !this.quiet ? 'block' : 'none';
  }

  officeHitbox(): HitboxRect | null {
    if (this.officeBadge.style.display === 'none') return null;
    const { x, y, width: w, height: h } = this.officeBadge.getBoundingClientRect();
    return { id: 'office-status', x, y, w, h };
  }

  private play(action: unknown, direct: boolean): void {
    if (!this.options.isAvailable() || this.phase === 'drag') return;
    if (!direct && (this.quiet || this.source === 'direct' || performance.now() < this.holdUntil)) return;
    if (!stable(this.phase)) {
      if (direct) this.pending = { action, direct };
      return;
    }
    this.choreography.cancel();
    this.source = direct ? 'direct' : 'ambient';
    if (!this.choreography.start(action)) { this.source = undefined; return; }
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
    this.play({ steps: [{ kind: 'climb', target_id: nearest.t.id, seconds: 1.4 }] }, true);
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

  private restPose(): BaseAnimType {
    return (this.quiet || this.resting) && this.motion.seatSupport ? 'sit' : 'idle';
  }

  private syncContact(): void {
    this.options.model.getAdapter()?.setDesktopMotion?.(this.corner
      ? { progress: 0, seatSupport: 'floor', airSpeed: 0, impact: 0, facing: 1 }
      : this.motion);
  }

  setCorner(active: boolean): void {
    this.corner = active;
    this.syncContact();
    this.options.pet.setDesktopAnimation(active ? undefined : ANIMATION[this.phase]);
  }

  syncMountedRig(): void {
    this.syncContact();
    if (this.speechUntil) this.options.model.getAdapter()?.setSpeechActive(true);
  }

  visibilityChanged(): void {
    this.updateOfficeBadge();
    this.companion.visibilityChanged();
    if (!this.options.isAvailable()) {
      this.interrupt();
      this.stopSpeech();
    }
  }

  interrupt(leaveSeat = true): void {
    if (leaveSeat && this.resting) {
      this.resting = false;
      if (!this.choreography.running) this.options.pet.setPerformanceBase(this.restPose());
      this.autonomy(true);
    }
    this.companion.interruptAmbient();
    this.directTurn = undefined;
    this.pending = undefined;
    this.holdUntil = performance.now() + 2_000;
    if (this.phase === 'drag' || stable(this.phase) || !this.options.isAvailable()) this.choreography.cancel();
    else this.choreography.finishLanding();
  }

  step(dt: number, now: number): void {
    if (this.pending && stable(this.phase)) {
      const next = this.pending;
      this.pending = undefined;
      this.play(next.action, next.direct);
    }
    this.choreography.step(dt);
    if (this.speechUntil && now >= this.speechUntil) this.stopSpeech();
    const moving = this.phase === 'walk' || this.phase === 'climb';
    const tip = this.phase === 'drag' ? 0.12 : 0;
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
    this.officeBadge.remove();
  }
}
