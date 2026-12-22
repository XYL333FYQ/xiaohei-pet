import * as THREE from 'three';
import { VRMExpressionPresetName, type VRM } from '@pixiv/three-vrm';
import type { BaseAnimType, EyeStyleType } from '../types/protocol';
import { createBlinkScheduler, createSpeechMouth, type Rng } from './idleLife';

const MAX_SPEECH_MOUTH_WEIGHT = 0.85;

/** 刚进入睡觉的头这几秒：先是打哈欠揉眼睛的半睁眼，再慢慢合上 */
export const SLEEP_DROWSY_SEC = 0.6;
const SLEEP_DROWSY_LID = 0.6;
/** 眼皮基础开合（情绪闭眼 / 睡觉）的跟随速度（1/秒）：睡着慢慢合上，醒来稍快睁开，表情切换更快 */
const LID_CLOSE_SLEEP_RATE = 3.2;
const LID_WAKE_RATE = 4.5;
const LID_STYLE_RATE = 14;
/** 醒来后这么久连眨两下，像刚睁眼还没完全清醒 */
const WAKE_BLINK_DELAY_SEC = 0.55;

/**
 * 睡觉时眼皮的目标位置：前 SLEEP_DROWSY_SEC 秒半睁（迷糊），之后全闭。
 */
export function sleepLidTarget(sleepSec: number): number {
  return sleepSec < SLEEP_DROWSY_SEC ? SLEEP_DROWSY_LID : 1;
}

/**
 * 将 `EyeStyleType` 映射到当前 VRM 模型唯一稳定生效的闭眼表情权重（`blink`）。
 * 严禁操作空绑定或错误绑定的预设表情，避免破坏模型五官网格。
 */
export function mapEyeStyleToVrmBlink(style: EyeStyleType): number {
  switch (style) {
    case 'happy_squint':
      return 0.9;
    case 'sleepy':
      return 0.75;
    case 'half_lidded':
      return 0.45;
    case 'normal':
    case 'star':
    case 'shock':
    case 'dizzy':
    default:
      return 0;
  }
}

export function resolveMouthExpressionName(vrm: VRM): string | null {
  const manager = vrm.expressionManager;
  if (!manager) {
    return null;
  }
  // @pixiv/three-vrm v3 会把 VRM 0.x 的 `a` 映射为 `VRMExpressionPresetName.Aa` ('aa')
  if (typeof manager.getExpression === 'function') {
    if (manager.getExpression(VRMExpressionPresetName.Aa)) {
      return VRMExpressionPresetName.Aa;
    }
    if (manager.getExpression('a')) {
      return 'a';
    }
    return null;
  }
  return VRMExpressionPresetName.Aa;
}

export interface VrmExpressionDriver {
  setSpeechActive(speaking: boolean): void;
  setExternalMouthWeight(weight?: number): void;
  /** 视线大幅跳开时顺带眨一下眼（真人扫视大角度时常这样） */
  triggerBlink(delaySec?: number): void;
  /** 当前嘴张开的程度 0..0.85（给说话时的轻微点头用） */
  getMouthWeight(): number;
  apply(safeDt: number, currentAnim: BaseAnimType, eye: EyeStyleType): void;
  reset(): void;
}

/** 管理 VRM 眨眼、情绪闭眼与口型动画（仅驱动经过验证的 `blink` 与口型通道）。 */
export function createVrmExpressionDriver(vrm: VRM, rng?: Rng): VrmExpressionDriver {
  const mouthExpressionName = resolveMouthExpressionName(vrm);
  // 不规则眨眼：间隔随机、偶尔连眨两下，避免固定 3.4 秒节拍的机器人感
  const blinkScheduler = createBlinkScheduler(rng);
  const speechMouth = createSpeechMouth(rng);
  let speechActive = false;
  let mouthWeight = 0;
  let externalMouthWeight: number | undefined;
  /** 平滑后的眼皮基础闭合度（情绪闭眼 / 睡觉）；自动眨眼叠在它上面 */
  let lid = 0;
  let sleepSec = 0;
  let wasSleeping = false;
  /** 醒来后的秒数（还没睡过时是 Infinity） */
  let awakeSec = Infinity;

  return {
    setSpeechActive(speaking: boolean): void {
      speechActive = speaking;
    },
    setExternalMouthWeight(weight?: number): void {
      externalMouthWeight =
        weight !== undefined && Number.isFinite(weight)
          ? THREE.MathUtils.clamp(weight, 0, MAX_SPEECH_MOUTH_WEIGHT)
          : undefined;
    },
    triggerBlink(delaySec = 0): void {
      blinkScheduler.trigger(delaySec);
    },
    getMouthWeight(): number {
      return mouthWeight;
    },
    apply(safeDt: number, currentAnim: BaseAnimType, eye: EyeStyleType): void {
      const dt = safeDt > 0 && Number.isFinite(safeDt) ? safeDt : 0;
      const sleeping = currentAnim === 'sleep';
      if (sleeping) {
        sleepSec += dt;
      } else {
        if (wasSleeping) {
          awakeSec = 0;
          blinkScheduler.trigger(WAKE_BLINK_DELAY_SEC, true);
        }
        sleepSec = 0;
        awakeSec += dt;
      }
      wasSleeping = sleeping;
      const scheduledBlink = blinkScheduler.update(dt);
      const manager = vrm.expressionManager;
      if (!manager) {
        return;
      }

      // 眼皮不再一帧之内「啪」地闭上 / 睁开：睡着时先迷糊半睁再慢慢合上，醒来约 0.4 秒睁开
      const lidTarget = sleeping ? sleepLidTarget(sleepSec) : mapEyeStyleToVrmBlink(eye);
      if (dt > 0) {
        const rate = lidTarget > lid
          ? (sleeping ? LID_CLOSE_SLEEP_RATE : LID_STYLE_RATE)
          : (awakeSec < 1 ? LID_WAKE_RATE : LID_STYLE_RATE);
        lid += (lidTarget - lid) * (1 - Math.exp(-rate * dt));
        if (Math.abs(lidTarget - lid) < 0.002) lid = lidTarget;
      }
      // 自动眨眼从当前眼皮位置合到全闭（半睁眼时眨得更短），睡觉 / 眯眼时不眨
      const autoBlink = !sleeping && lid < 0.8 ? scheduledBlink : 0;
      const blinkWeight = THREE.MathUtils.clamp(lid + (1 - lid) * autoBlink, 0, 1);

      manager.setValue(VRMExpressionPresetName.Blink, blinkWeight);

      if (mouthExpressionName) {
        if (dt > 0) {
          if (externalMouthWeight !== undefined) {
            const alpha = 1 - Math.exp(-22 * dt);
            mouthWeight += (externalMouthWeight - mouthWeight) * alpha;
            speechMouth.update(dt, false);
          } else if (speechActive) {
            // 长短不一的音节 + 句读停顿，而不是节拍器一样等距开合
            const targetMouth = speechMouth.update(dt, true) * MAX_SPEECH_MOUTH_WEIGHT;
            const alpha = 1 - Math.exp(-20 * dt);
            mouthWeight += (targetMouth - mouthWeight) * alpha;
          } else {
            speechMouth.update(dt, false);
            if (mouthWeight > 0) {
              const alpha = 1 - Math.exp(-14 * dt);
              mouthWeight += (0 - mouthWeight) * alpha;
              if (mouthWeight < 0.001) {
                mouthWeight = 0;
              }
            }
          }
          mouthWeight = THREE.MathUtils.clamp(
            mouthWeight,
            0,
            MAX_SPEECH_MOUTH_WEIGHT
          );
        }
        manager.setValue(mouthExpressionName, mouthWeight);
      }
    },
    reset(): void {
      lid = 0;
      mouthWeight = 0;
      vrm.expressionManager?.resetValues();
    },
  };
}
