import * as THREE from 'three';
import { invoke } from '@tauri-apps/api/core';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { type VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import {
  VRMAnimation,
  VRMAnimationLoaderPlugin,
  createVRMAnimationHumanoidTracks,
} from '@pixiv/three-vrm-animation';

export interface BuildSafeClipOptions {
  name?: string;
  preserveHipsY?: boolean;
  /** 各骨骼绕竖直轴的最大扭转（弧度），未给出的沿用 DEFAULT_YAW_LIMITS。 */
  yawLimits?: Partial<Record<VRMHumanBoneName, number>>;
  /** 各骨骼前后/左右摆动的最大角度（弧度），未给出的沿用 DEFAULT_SWING_LIMITS。 */
  swingLimits?: Partial<Record<VRMHumanBoneName, number>>;
}

const EXCLUDED_VRMA_BONES = new Set<VRMHumanBoneName>([
  VRMHumanBoneName.LeftEye,
  VRMHumanBoneName.RightEye,
]);

const CUSTOM_CLIP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const urlAnimationCache = new Map<string, Promise<VRMAnimation | null>>();
const customAnimationCache = new Map<string, Promise<VRMAnimation | null>>();

export type CustomVrmaBytesPayload = ArrayBuffer | ArrayBufferView | number[];
export type CustomVrmaReader = (id: string) => Promise<CustomVrmaBytesPayload>;

export function normalizeToArrayBuffer(raw: CustomVrmaBytesPayload): ArrayBuffer {
  if (raw instanceof ArrayBuffer) {
    return raw;
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice().buffer;
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(raw).buffer;
  }
  throw new Error('Unsupported VRMA binary payload');
}

function hasOnlyFiniteValues(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) {
      return false;
    }
  }
  return true;
}

/**
 * 解析 .vrma 二进制 ArrayBuffer，返回首个 VRMAnimation 数据对象。
 */
export function parseVrmaBuffer(buffer: ArrayBuffer): Promise<VRMAnimation> {
  if (!buffer || buffer.byteLength === 0) {
    return Promise.reject(new Error('Cannot parse empty VRMA buffer'));
  }

  const localBuffer =
    buffer instanceof ArrayBuffer
      ? buffer
      : new Uint8Array(buffer).slice().buffer;

  return new Promise((resolve, reject) => {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMAnimationLoaderPlugin(parser));

    try {
      loader.parse(
        localBuffer,
        '',
        (gltf: GLTF) => {
          const animations = (
            gltf.userData as { vrmAnimations?: VRMAnimation[] } | undefined
          )?.vrmAnimations;
          const vrmAnimation = animations?.[0];
          if (!vrmAnimation) {
            reject(new Error('Parsed VRMA does not contain vrmAnimations[0]'));
            return;
          }
          resolve(vrmAnimation);
        },
        (err) => reject(err instanceof Error ? err : new Error(String(err)))
      );
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * 从 URL 加载并缓存 VRMAnimation；失败时安全返回 null，避免打断主渲染循环。
 */
export function loadVrmaAnimation(
  url: string,
  fetcher: typeof fetch = fetch
): Promise<VRMAnimation | null> {
  if (fetcher === fetch) {
    const cached = urlAnimationCache.get(url);
    if (cached) {
      return cached;
    }
  }

  const task = (async () => {
    try {
      const response = await fetcher(url);
      if (!response.ok) {
        return null;
      }
      const buffer = await response.arrayBuffer();
      return await parseVrmaBuffer(buffer);
    } catch {
      return null;
    }
  })();

  if (fetcher === fetch) {
    urlAnimationCache.set(url, task);
  }
  return task;
}

/**
 * 通过后端白名单命令 `cmd_read_custom_animation` 按 ID 加载用户自定义 `.vrma` 字节并解析。
 * 与内置动作完全共用 `parseVrmaBuffer` 与 `buildSafeVrmAnimationClip` 安全裁剪管线。
 */
export function loadCustomVrmaAnimation(
  clipId: string,
  reader?: CustomVrmaReader
): Promise<VRMAnimation | null> {
  if (!CUSTOM_CLIP_ID_PATTERN.test(clipId)) {
    return Promise.resolve(null);
  }
  if (!reader) {
    const cached = customAnimationCache.get(clipId);
    if (cached) {
      return cached;
    }
  }

  const task = (async () => {
    try {
      const payload = reader
        ? await reader(clipId)
        : await invoke<CustomVrmaBytesPayload>('cmd_read_custom_animation', { id: clipId });
      const buffer = normalizeToArrayBuffer(payload);
      return await parseVrmaBuffer(buffer);
    } catch {
      if (!reader) {
        customAnimationCache.delete(clipId);
      }
      return null;
    }
  })();

  if (!reader) {
    customAnimationCache.set(clipId, task);
  }
  return task;
}

export function clearCustomVrmaCache(clipIds?: readonly string[]): void {
  if (!clipIds) {
    customAnimationCache.clear();
    return;
  }
  for (const id of clipIds) {
    customAnimationCache.delete(id);
  }
}

/**
 * 躯干到头部每节骨骼允许的扭转上限。合起来约 ±55°，
 * 东张西望时仍能明显转头，但脸始终有大半朝向屏幕。
 */
export const DEFAULT_YAW_LIMITS: Partial<Record<VRMHumanBoneName, number>> = {
  [VRMHumanBoneName.Hips]: 0.3,
  [VRMHumanBoneName.Spine]: 0.08,
  [VRMHumanBoneName.Chest]: 0.08,
  [VRMHumanBoneName.UpperChest]: 0.06,
  [VRMHumanBoneName.Neck]: 0.18,
  [VRMHumanBoneName.Head]: 0.26,
};
const Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * 躯干到头部每节骨骼允许的前后/左右摆动上限。
 * 这些动捕是按成人比例录的：小黑头大、身子短，原样照搬时
 * 低头思考会让刘海整片盖住脸，律动舞会把整个人甩成 45° 斜躺悬空。
 * 合起来仍能看出前倾、歪头和身体律动，但脸和站姿保持住。
 */
export const DEFAULT_SWING_LIMITS: Partial<Record<VRMHumanBoneName, number>> = {
  [VRMHumanBoneName.Hips]: 0.2,
  [VRMHumanBoneName.Spine]: 0.2,
  [VRMHumanBoneName.Chest]: 0.14,
  [VRMHumanBoneName.UpperChest]: 0.1,
  [VRMHumanBoneName.Neck]: 0.2,
  [VRMHumanBoneName.Head]: 0.26,
};

/**
 * 把一串骨骼局部四元数 (x, y, z, w) 拆成「绕 Y 轴的扭转」与「其余摆动」，
 * 用 tanh 把扭转角平滑压到 ±maxYaw 以内，再合成回去。
 * 小角度几乎不变，大角度渐近上限，不会出现硬截断的停顿感。
 */
export function limitYaw(values: ArrayLike<number>, maxYaw: number): Float32Array {
  const out = new Float32Array(values.length);
  const q = new THREE.Quaternion();
  const twist = new THREE.Quaternion();
  const swing = new THREE.Quaternion();
  for (let i = 0; i + 3 < values.length; i += 4) {
    q.set(values[i], values[i + 1], values[i + 2], values[i + 3]).normalize();
    let yaw = 2 * Math.atan2(q.y, q.w);
    if (yaw > Math.PI) yaw -= 2 * Math.PI;
    if (yaw < -Math.PI) yaw += 2 * Math.PI;
    twist.setFromAxisAngle(Y_AXIS, yaw);
    swing.copy(q).multiply(twist.invert());
    const limitedYaw = maxYaw > 0 ? maxYaw * Math.tanh(yaw / maxYaw) : 0;
    twist.setFromAxisAngle(Y_AXIS, limitedYaw);
    swing.multiply(twist).normalize();
    out[i] = swing.x;
    out[i + 1] = swing.y;
    out[i + 2] = swing.z;
    out[i + 3] = swing.w;
  }
  return out;
}

/**
 * 把一串骨骼局部四元数的「摆动」部分（除去绕 Y 轴扭转后剩下的旋转）
 * 用 tanh 平滑压到 maxSwing 以内，扭转保持不变。小角度几乎原样，大角度渐近上限。
 */
export function limitSwing(values: ArrayLike<number>, maxSwing: number): Float32Array {
  const out = new Float32Array(values.length);
  const q = new THREE.Quaternion();
  const twist = new THREE.Quaternion();
  const swing = new THREE.Quaternion();
  const axis = new THREE.Vector3();
  for (let i = 0; i + 3 < values.length; i += 4) {
    q.set(values[i], values[i + 1], values[i + 2], values[i + 3]).normalize();
    const yaw = 2 * Math.atan2(q.y, q.w);
    twist.setFromAxisAngle(Y_AXIS, yaw);
    swing.copy(q).multiply(twist.clone().invert());
    if (swing.w < 0) swing.set(-swing.x, -swing.y, -swing.z, -swing.w);
    const angle = 2 * Math.acos(Math.min(1, swing.w));
    const sinHalf = Math.sin(angle / 2);
    if (angle > 1e-6 && sinHalf > 1e-6) {
      axis.set(swing.x / sinHalf, swing.y / sinHalf, swing.z / sinHalf).normalize();
      const limited = maxSwing > 0 ? maxSwing * Math.tanh(angle / maxSwing) : 0;
      swing.setFromAxisAngle(axis, limited);
    }
    swing.multiply(twist).normalize();
    out[i] = swing.x;
    out[i + 1] = swing.y;
    out[i + 2] = swing.z;
    out[i + 3] = swing.w;
  }
  return out;
}

/**
 * 仅从 VRMAnimation 提取适配目标 VRM 版本（0.x / 1.0）的纯人形骨骼轨道，
 * 严格隔离 expressionTracks 与 lookAtTrack（绝不触碰空绑定表情与眼球），
 * 并锁定 hips 水平 X/Z 位移防止桌宠走出 360x440 透明窗口。
 */
export function buildSafeVrmAnimationClip(
  vrmAnimation: VRMAnimation,
  vrm: VRM,
  options?: BuildSafeClipOptions
): THREE.AnimationClip {
  // @pixiv/three-vrm (core@3.6) 与 @pixiv/three-vrm-animation (core@3.4) 运行时结构完全一致，
  // 通过 Parameters 推导第二参数类型以兼容 pnpm 双版本解析的私有字段名义差异。
  type RetargetHumanoid = Parameters<typeof createVRMAnimationHumanoidTracks>[1];
  const { translation, rotation } = createVRMAnimationHumanoidTracks(
    vrmAnimation,
    vrm.humanoid as unknown as RetargetHumanoid,
    vrm.meta.metaVersion
  );

  const safeTracks: THREE.KeyframeTrack[] = [];
  const preserveHipsY = options?.preserveHipsY ?? true;
  const hipsNode =
    vrm.humanoid.getNormalizedBoneNode(VRMHumanBoneName.Hips) ??
    vrm.humanoid.getRawBoneNode(VRMHumanBoneName.Hips);
  const hipsRestX = hipsNode?.position.x ?? 0;
  const hipsRestY = hipsNode?.position.y ?? 0;
  const hipsRestZ = hipsNode?.position.z ?? 0;

  for (const track of translation.values()) {
    if (!hasOnlyFiniteValues(track.times) || !hasOnlyFiniteValues(track.values)) {
      continue;
    }
    const nextValues = Array.from(track.values);
    for (let i = 0; i < nextValues.length; i += 3) {
      nextValues[i] = hipsRestX;
      if (!preserveHipsY) {
        nextValues[i + 1] = hipsRestY;
      }
      nextValues[i + 2] = hipsRestZ;
    }
    safeTracks.push(
      new THREE.VectorKeyframeTrack(
        track.name,
        Array.from(track.times),
        nextValues
      )
    );
  }

  for (const [boneName, track] of rotation.entries()) {
    if (EXCLUDED_VRMA_BONES.has(boneName)) {
      continue;
    }
    if (!hasOnlyFiniteValues(track.times) || !hasOnlyFiniteValues(track.values)) {
      continue;
    }
    const yawLimit = options?.yawLimits?.[boneName] ?? DEFAULT_YAW_LIMITS[boneName];
    const swingLimit = options?.swingLimits?.[boneName] ?? DEFAULT_SWING_LIMITS[boneName];
    if ((yawLimit !== undefined || swingLimit !== undefined) && track.values.length % 4 === 0) {
      // 通用 VRMA 动作（sleepy / look_around 等）会把身体和脑袋一起转到侧面，
      // 叠加起来就成了背对用户。桌宠的脸必须始终大致朝向屏幕：
      // 软限制躯干到头部每节骨骼绕竖直轴的扭转，以及低头、歪头、侧倾的幅度。
      let limited: ArrayLike<number> = track.values;
      if (yawLimit !== undefined) limited = limitYaw(limited, yawLimit);
      if (swingLimit !== undefined) limited = limitSwing(limited, swingLimit);
      safeTracks.push(
        new THREE.QuaternionKeyframeTrack(track.name, Array.from(track.times), Array.from(limited))
      );
      continue;
    }
    safeTracks.push(track);
  }

  return new THREE.AnimationClip(
    options?.name ?? 'vrma',
    Math.max(vrmAnimation.duration, 0.01),
    safeTracks
  );
}

export function clearVrmaCache(): void {
  urlAnimationCache.clear();
  customAnimationCache.clear();
}

const FROZEN_EPS = 1e-6;

function isFrozenTrack(track: THREE.KeyframeTrack): boolean {
  const size = track.getValueSize();
  const values = track.values;
  if (values.length <= size) return true;
  for (let k = size; k < values.length; k += size) {
    let same = true;
    let negated = size === 4;
    for (let i = 0; i < size; i++) {
      if (Math.abs(values[k + i] - values[i]) > FROZEN_EPS) same = false;
      if (Math.abs(values[k + i] + values[i]) > FROZEN_EPS) negated = false;
    }
    if (!same && !negated) return false;
  }
  return true;
}

/**
 * 去掉「整段一动不动」的骨骼轨道（只限 nodeNames 里那些每帧都会先被重置回待机基姿的骨骼）。
 *
 * three.js 的 PropertyMixer 只在混合结果和上一帧不一样时才写回骨骼。我们每帧先把这些骨骼
 * 重置成待机基姿再跑 mixer，于是常量轨道平时根本写不进去（实际显示的是待机基姿），
 * 只有片段开头和每次循环回绕的那一两帧数值有细微变化才写进去——
 * 表现为每 6 秒 idle 循环一次时双脚往里一缩再弹回、手腕抖一下，以及每个动作开头闪一帧。
 * 直接去掉这些常量轨道，让它们始终是平时看到的待机基姿，接缝就没了，平时的样子不变。
 */
export function dropFrozenTracks(clip: THREE.AnimationClip, nodeNames: ReadonlySet<string>): THREE.AnimationClip {
  clip.tracks = clip.tracks.filter(track => {
    const { nodeName, propertyName } = THREE.PropertyBinding.parseTrackName(track.name);
    if (!nodeNames.has(nodeName)) return true;
    if (propertyName !== 'quaternion' && propertyName !== 'position') return true;
    return !isFrozenTrack(track);
  });
  return clip;
}
