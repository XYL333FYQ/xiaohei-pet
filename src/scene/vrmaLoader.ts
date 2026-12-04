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
