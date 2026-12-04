import * as THREE from 'three';
import { VRMExpressionPresetName, type VRM } from '@pixiv/three-vrm';
import type { BaseAnimType, EyeStyleType } from '../types/protocol';

const MAX_SPEECH_MOUTH_WEIGHT = 0.85;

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
  apply(safeDt: number, currentAnim: BaseAnimType, eye: EyeStyleType): void;
  reset(): void;
}

/** 管理 VRM 眨眼、情绪闭眼与口型动画（仅驱动经过验证的 `blink` 与口型通道）。 */
export function createVrmExpressionDriver(vrm: VRM): VrmExpressionDriver {
  const mouthExpressionName = resolveMouthExpressionName(vrm);
  let blinkTimer = 0;
  let speechActive = false;
  let speechTime = 0;
  let mouthWeight = 0;
  let externalMouthWeight: number | undefined;

  return {
    setSpeechActive(speaking: boolean): void {
      if (speaking && !speechActive) {
        speechTime = 0;
      }
      speechActive = speaking;
    },
    setExternalMouthWeight(weight?: number): void {
      externalMouthWeight =
        weight !== undefined && Number.isFinite(weight)
          ? THREE.MathUtils.clamp(weight, 0, MAX_SPEECH_MOUTH_WEIGHT)
          : undefined;
    },
    apply(safeDt: number, currentAnim: BaseAnimType, eye: EyeStyleType): void {
      if (safeDt > 0) {
        blinkTimer += safeDt;
      }
      const manager = vrm.expressionManager;
      if (!manager) {
        return;
      }

      const styleBlink = mapEyeStyleToVrmBlink(eye);
      let autoBlink = 0;
      if (currentAnim !== 'sleep' && styleBlink < 0.8) {
        const cyclePos = blinkTimer % 3.4;
        if (cyclePos >= 3.24) {
          const t = (cyclePos - 3.24) / 0.16;
          autoBlink = Math.sin(Math.min(Math.max(t, 0), 1) * Math.PI);
        }
      }
      const blinkWeight =
        currentAnim === 'sleep'
          ? 1.0
          : THREE.MathUtils.clamp(Math.max(styleBlink, autoBlink), 0, 1);

      manager.setValue(VRMExpressionPresetName.Blink, blinkWeight);

      if (mouthExpressionName) {
        if (safeDt > 0) {
          if (externalMouthWeight !== undefined) {
            const alpha = 1 - Math.exp(-22 * safeDt);
            mouthWeight += (externalMouthWeight - mouthWeight) * alpha;
          } else if (speechActive) {
            speechTime += safeDt;
            const syllableWave = 0.5 - 0.5 * Math.cos(speechTime * 11.5);
            const envelope = 0.62 + 0.23 * Math.sin(speechTime * 5.3 + 0.8);
            const targetMouth = THREE.MathUtils.clamp(
              syllableWave * envelope,
              0,
              MAX_SPEECH_MOUTH_WEIGHT
            );
            const alpha = 1 - Math.exp(-18 * safeDt);
            mouthWeight += (targetMouth - mouthWeight) * alpha;
          } else if (mouthWeight > 0) {
            const alpha = 1 - Math.exp(-14 * safeDt);
            mouthWeight += (0 - mouthWeight) * alpha;
            if (mouthWeight < 0.001) {
              mouthWeight = 0;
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
      vrm.expressionManager?.resetValues();
    },
  };
}
