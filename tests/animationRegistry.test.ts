import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  BUILTIN_VRMA_CLIPS,
  BUILTIN_VRMA_IDS,
  getVrmaClip,
  getVrmaClipCounts,
  isKnownVrmaClipId,
  listCustomVrmaClips,
  replaceCustomVrmaClips,
  type CustomAnimationInfo,
} from '../src/scene/animationRegistry';
import { parseMotionPlan } from '../src/scene/choreography';
import { loadVrmRig } from '../src/scene/vrmRig';
import {
  clearCustomVrmaCache,
  loadCustomVrmaAnimation,
  normalizeToArrayBuffer,
  parseVrmaBuffer,
} from '../src/scene/vrmaLoader';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));

function readProjectFile(relPath: string): ArrayBuffer {
  const nodeProcess = (
    globalThis as unknown as {
      process: {
        cwd(): string;
        getBuiltinModule(name: 'node:fs'): {
          readFileSync(path: string): Uint8Array;
        };
      };
    }
  ).process;
  const fs = nodeProcess.getBuiltinModule('node:fs');
  const bytes = fs.readFileSync(`${nodeProcess.cwd()}/${relPath}`);
  return new Uint8Array(bytes).slice().buffer;
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

function stubImageLoaderForJsdom(): void {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => 'blob:mock-vrm-texture',
    });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-vrm-texture');
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: () => {},
    });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }
  vi.spyOn(THREE.ImageLoader.prototype, 'load').mockImplementation(function (
    this: THREE.ImageLoader,
    _url: string,
    onLoad?: (img: HTMLImageElement) => void
  ) {
    const dummy = { width: 1, height: 1 } as unknown as HTMLImageElement;
    if (onLoad) {
      queueMicrotask(() => onLoad(dummy));
    }
    return dummy;
  });
}

afterEach(() => {
  replaceCustomVrmaClips([]);
  clearCustomVrmaCache();
  vi.restoreAllMocks();
  tauri.invoke.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: originalCreateObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: originalRevokeObjectURL,
  });
});

describe('VRMA hot-plug registry and loader', () => {
  it('replaces custom clips cleanly, blocks invalid/builtin ids, and updates choreography validation', () => {
    expect(BUILTIN_VRMA_CLIPS).toHaveLength(12);
    expect(getVrmaClipCounts()).toEqual({ builtin: 12, custom: 0, total: 12 });

    const incoming: CustomAnimationInfo[] = [
      {
        id: 'cool_moonwalk',
        label: '太空步',
        description: '丝滑舞台太空步',
        loop: false,
        file_name: 'moonwalk.vrma',
        file_size: 4096,
      },
      {
        id: 'idle',
        label: '覆盖内置',
        description: '必须被拦截',
        loop: true,
        file_name: 'idle.vrma',
        file_size: 1024,
      },
      {
        id: '../escape',
        label: '路径穿越',
        description: '必须被拦截',
        loop: true,
        file_name: 'evil.vrma',
        file_size: 1024,
      },
      {
        id: 'UpperCase',
        label: '大写非法',
        description: '必须被拦截',
        loop: true,
        file_name: 'upper.vrma',
        file_size: 1024,
      },
    ];

    const affected = replaceCustomVrmaClips(incoming);
    expect(affected).toEqual(['cool_moonwalk']);
    expect(BUILTIN_VRMA_IDS.has('cool_moonwalk')).toBe(false);
    expect(getVrmaClipCounts()).toEqual({ builtin: 12, custom: 1, total: 13 });
    expect(listCustomVrmaClips().map((c) => c.id)).toEqual(['cool_moonwalk']);

    const customDef = getVrmaClip('cool_moonwalk');
    expect(customDef?.sourceKind).toBe('custom');
    expect(customDef?.loop).toBe(false);
    expect(getVrmaClip('idle')?.sourceKind).toBe('builtin');

    // 动态编排立刻放行刚注册的自定义动作
    const plan = parseMotionPlan({
      clip: 'cool_moonwalk',
      steps: [{ kind: 'clip', clip: 'cool_moonwalk', seconds: 5 }],
    });
    expect(plan?.initialClip).toBe('cool_moonwalk');
    expect(plan?.steps).toEqual([{ kind: 'clip', clip: 'cool_moonwalk', seconds: 5 }]);

    // 再次全量同步：移除旧自定义动作后保留内置 12 个
    const nextAffected = replaceCustomVrmaClips([]);
    expect(nextAffected).toEqual(['cool_moonwalk']);
    expect(isKnownVrmaClipId('cool_moonwalk')).toBe(false);
    expect(isKnownVrmaClipId('idle')).toBe(true);
    expect(getVrmaClipCounts()).toEqual({ builtin: 12, custom: 0, total: 12 });
  });

  it('normalizes ArrayBuffer/Uint8Array/number[] payloads and safely invalidates & replays custom clips on real VRM rig', async () => {
    stubImageLoaderForJsdom();
    const vrmaBytes = readProjectFile('public/animations/greet.vrma');
    const uint8 = new Uint8Array(vrmaBytes);
    const numArray = Array.from(uint8);

    const parsedFromVec = normalizeToArrayBuffer(numArray);
    expect(parsedFromVec.byteLength).toBe(vrmaBytes.byteLength);

    // 验证通过 Tauri invoke('cmd_read_custom_animation') 加载并缓存，clearCustomVrmaCache 后重新拉取
    tauri.invoke.mockResolvedValue(vrmaBytes);
    const firstRead = await loadCustomVrmaAnimation('moon_hop');
    const secondRead = await loadCustomVrmaAnimation('moon_hop');
    expect(firstRead).not.toBeNull();
    expect(secondRead).toBe(firstRead);
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(tauri.invoke).toHaveBeenCalledWith('cmd_read_custom_animation', { id: 'moon_hop' });

    clearCustomVrmaCache(['moon_hop']);
    await loadCustomVrmaAnimation('moon_hop');
    expect(tauri.invoke).toHaveBeenCalledTimes(2);

    const parsedFromView = await loadCustomVrmaAnimation('moon_hop', async () => uint8);
    expect(parsedFromView).not.toBeNull();
    expect(parsedFromView!.duration).toBeGreaterThan(0);

    // 非法 ID 直接跳过读取
    const spyReader = vi.fn();
    expect(await loadCustomVrmaAnimation('../evil', spyReader)).toBeNull();
    expect(spyReader).not.toHaveBeenCalled();

    // 在真实 VRM 上加载自定义动作并验证热刷新失效机制
    replaceCustomVrmaClips([
      {
        id: 'custom_wave',
        label: '自定义挥手',
        description: '测试自定义热刷新动作',
        loop: true,
        file_name: 'custom_wave.vrma',
        file_size: vrmaBytes.byteLength,
      },
    ]);

    let loadCount = 0;
    const vrmBuffer = readProjectFile('public/models/xiaohei-black.vrm');
    const rig = await loadVrmRig(vrmBuffer, 'black', {
      loadVrma: async (clipId) => {
        if (clipId !== 'custom_wave') return null;
        loadCount += 1;
        return parseVrmaBuffer(vrmaBytes);
      },
    });

    expect(rig.playClip?.('custom_wave')).toBe(true);
    await vi.waitFor(() => {
      rig.update(0.05);
      expect(rig.getActiveClip?.()).toBe('custom_wave');
    });
    expect(loadCount).toBe(1);

    // 模拟用户替换同名自定义动作后触发 invalidateClips -> 下次播重新加载
    rig.invalidateClips?.(['custom_wave']);
    rig.update(0.05);
    await vi.waitFor(() => {
      rig.update(0.05);
      expect(loadCount).toBe(2);
      expect(rig.getActiveClip?.()).toBe('custom_wave');
    });

    // 模拟删除动作文件后触发 invalidateClips -> 平滑停止覆盖，不再重新加载
    replaceCustomVrmaClips([]);
    rig.invalidateClips?.(['custom_wave']);
    rig.update(0.4);
    expect(rig.getActiveClip?.()).toBeNull();
    expect(loadCount).toBe(2);

    rig.dispose();
  });
});
