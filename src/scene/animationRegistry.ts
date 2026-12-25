import type { BaseAnimType } from '../types/protocol';

export type VrmaCategory = 'base' | 'emote' | 'dance' | 'custom';

export type VrmaSourceKind = 'builtin' | 'custom';

export interface VrmaClipDefinition {
  id: string;
  file: string;
  url: string;
  label: string;
  category: VrmaCategory;
  loop: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  /** Whether to anchor the ankles to floor height during playback. */
  groundFoot: boolean;
  /** 允许手停在脸前（例如打哈欠捂嘴）。默认 false：手会被自动压到下巴以下，避免挡脸。 */
  handsNearFace?: boolean;
  /** 动捕里身体往上离地的那段放大几倍（原片只跳起一两个像素，看不出在跳） */
  liftScale?: number;
  /** 按骨骼收紧身体前后左右的倾斜上限（弧度），覆盖默认值。例如伸懒腰时头别仰太多、露出下巴底。 */
  swingLimits?: Partial<Record<string, number>>;
  sourceKind?: VrmaSourceKind;
  license: string;
  source: string;
  description: string;
}

/** 与 Rust 侧 `animations::CustomAnimationInfo` 对齐的用户自定义动作元数据。 */
export interface CustomAnimationInfo {
  id: string;
  label: string;
  description: string;
  loop: boolean;
  file_name: string;
  file_size: number;
}

export interface VrmaCustomManifestEntry {
  id: string;
  file: string;
  url?: string;
  label?: string;
  category?: VrmaCategory;
  loop?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  groundFoot?: boolean;
  license?: string;
  source?: string;
  description?: string;
}

const CLIP_ID_PATTERN = /^[a-z0-9_.-]{1,64}$/;
const CUSTOM_CLIP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9_.-]+\.vrma$/;

function def(
  item: Omit<VrmaClipDefinition, 'url' | 'groundFoot' | 'sourceKind'> & {
    url?: string;
    groundFoot?: boolean;
    sourceKind?: VrmaSourceKind;
  }
): VrmaClipDefinition {
  return {
    ...item,
    url: item.url ?? `/animations/${item.file}`,
    groundFoot: item.groundFoot ?? true,
    sourceKind: item.sourceKind ?? 'builtin',
  };
}

export const BUILTIN_VRMA_CLIPS: readonly VrmaClipDefinition[] = [
  def({
    id: 'idle',
    file: 'idle.vrma',
    label: '自然待机',
    category: 'base',
    loop: true,
    fadeInSec: 0.32,
    fadeOutSec: 0.32,
    license: 'BSD-2-Clause',
    source: 'https://github.com/StarCried/starlite-dsh',
    description: '自然站立呼吸待机循环',
  }),
  def({
    id: 'walk',
    file: 'walk.vrma',
    label: '行走步态',
    category: 'base',
    loop: true,
    fadeInSec: 0.25,
    fadeOutSec: 0.28,
    license: 'CC0 1.0',
    source: 'https://github.com/SanHsien/voxavatar',
    description: '自然前后行走步态，步频与桌面位移同步',
  }),
  def({
    id: 'greet',
    file: 'greet.vrma',
    label: '挥手打招呼',
    category: 'emote',
    loop: false,
    fadeInSec: 0.28,
    fadeOutSec: 0.32,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '热情挥手打招呼或道别',
  }),
  def({
    id: 'thinking',
    file: 'thinking.vrma',
    label: '托腮思考',
    category: 'base',
    loop: true,
    fadeInSec: 0.28,
    fadeOutSec: 0.32,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '收到请求后的持续思考姿态',
  }),
  def({
    id: 'relax',
    file: 'relax.vrma',
    label: '伸懒腰放松',
    category: 'emote',
    loop: false,
    fadeInSec: 0.32,
    fadeOutSec: 0.35,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '舒展筋骨、放松深呼吸',
    // 原动作仰头太多，正面看只剩下巴底和脖子，脸被挡住
    swingLimits: { head: 0.12, neck: 0.1 },
  }),
  def({
    id: 'sleepy',
    file: 'sleepy.vrma',
    label: '困倦打盹',
    category: 'base',
    loop: true,
    fadeInSec: 0.35,
    fadeOutSec: 0.35,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '犯困晃头打盹循环',
    handsNearFace: true,
  }),
  def({
    id: 'look_around',
    file: 'look_around.vrma',
    label: '好奇张望',
    category: 'emote',
    loop: false,
    fadeInSec: 0.28,
    fadeOutSec: 0.32,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '左右打量周围环境',
  }),
  def({
    id: 'dance_step',
    file: 'dance_step.vrma',
    label: '节奏踏步舞',
    category: 'dance',
    loop: true,
    fadeInSec: 0.28,
    fadeOutSec: 0.32,
    license: 'CC0 1.0',
    source: 'https://github.com/SanHsien/voxavatar',
    description: '轻快有节奏的原地踏步律动舞',
  }),
  def({
    id: 'dance_groove',
    file: 'dance_groove.vrma',
    label: '舞台摆姿律动',
    category: 'dance',
    loop: true,
    fadeInSec: 0.32,
    fadeOutSec: 0.35,
    license: 'CC0 1.0',
    source: 'https://github.com/SanHsien/voxavatar',
    description: '连续变换造型与节拍摇摆的舞台舞步',
  }),
  def({
    id: 'dance_cheer',
    file: 'dance_cheer.vrma',
    label: '欢呼跃动舞',
    category: 'dance',
    loop: false,
    fadeInSec: 0.28,
    fadeOutSec: 0.35,
    license: 'CC0 1.0',
    source: 'https://github.com/SanHsien/voxavatar',
    description: '开心欢呼加油的连贯元气舞步',
  }),
  def({
    id: 'clap',
    file: 'clap.vrma',
    label: '律动拍手',
    category: 'dance',
    loop: true,
    fadeInSec: 0.26,
    fadeOutSec: 0.3,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '合拍鼓掌伴舞',
  }),
  def({
    id: 'happy_jump',
    file: 'happy_jump.vrma',
    label: '开心小跳',
    category: 'emote',
    loop: false,
    fadeInSec: 0.25,
    fadeOutSec: 0.32,
    groundFoot: false,
    liftScale: 2.4,
    license: 'MIT',
    source: 'https://github.com/tk256ailab/vrm-viewer',
    description: '兴奋轻跳欢呼',
  }),
];

const registry = new Map<string, VrmaClipDefinition>(
  BUILTIN_VRMA_CLIPS.map((clip) => [clip.id, clip])
);

export const BUILTIN_VRMA_IDS: ReadonlySet<string> = new Set(
  BUILTIN_VRMA_CLIPS.map((clip) => clip.id)
);

/**
 * 基础状态到 .vrma 动作 ID 的默认映射。
 * 注意：`sit`/`drag`/`climb`/`fall`/`jump`/`stumble` 保留纯程序化物理控制，
 * 以确保地面椅子、窗沿遮罩、悬空拖拽与跌落缓冲精确对齐原生几何约束。
 */
export const BASE_ANIM_TO_VRMA: Readonly<Partial<Record<BaseAnimType, string>>> = {
  idle: 'idle',
  walk: 'walk',
  sleep: 'sleepy',
  // 伸懒腰和思考用程序化姿势：relax 动捕的手臂平举像 T 字，thinking 动捕是双手抱胸，
  // 都不像“伸懒腰”和“托腮想事情”
};

export const PRELOAD_VRMA_IDS = ['idle', 'walk'] as const;

export function getVrmaClip(id: string): VrmaClipDefinition | undefined {
  return registry.get(id);
}

export function listVrmaClips(): VrmaClipDefinition[] {
  return Array.from(registry.values());
}

export function isKnownVrmaClipId(id: string): boolean {
  return registry.has(id);
}

function clampFade(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(value, 0.1), 0.8);
}

export function registerVrmaClip(entry: VrmaCustomManifestEntry): VrmaClipDefinition {
  const id = entry.id.trim();
  const file = entry.file.trim();
  if (!CLIP_ID_PATTERN.test(id)) {
    throw new Error(`Invalid VRMA clip id: ${entry.id}`);
  }
  if (!FILE_NAME_PATTERN.test(file)) {
    throw new Error(`Invalid VRMA file name: ${entry.file}`);
  }
  const normalized: VrmaClipDefinition = {
    id,
    file,
    url: entry.url ?? `/animations/${file}`,
    label: entry.label?.trim() || id,
    category: entry.category ?? 'dance',
    loop: entry.loop ?? true,
    fadeInSec: clampFade(entry.fadeInSec, 0.3),
    fadeOutSec: clampFade(entry.fadeOutSec, 0.32),
    groundFoot: entry.groundFoot ?? true,
    sourceKind: 'custom',
    license: entry.license?.trim() || 'Custom',
    source: entry.source?.trim() || 'Local /animations/',
    description: entry.description?.trim() || id,
  };
  registry.set(id, normalized);
  return normalized;
}

/**
 * 以后端扫描返回的权威用户目录列表全量替换运行时自定义动作注册表（保留全部内置动作）。
 * 返回需要失效并重新加载的自定义动作 ID 集合（含已移除项与同 ID 更新项）。
 */
export function replaceCustomVrmaClips(items: readonly CustomAnimationInfo[]): string[] {
  const affected = new Set<string>();
  for (const [id, clip] of registry.entries()) {
    if (clip.sourceKind === 'custom' && !BUILTIN_VRMA_IDS.has(id)) {
      registry.delete(id);
      affected.add(id);
    }
  }

  for (const item of items) {
    if (!item || typeof item.id !== 'string') {
      continue;
    }
    const id = item.id.trim();
    if (!CUSTOM_CLIP_ID_PATTERN.test(id) || BUILTIN_VRMA_IDS.has(id)) {
      continue;
    }
    const fileName = typeof item.file_name === 'string' && item.file_name.trim()
      ? item.file_name.trim()
      : `${id}.vrma`;
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id;
    const description =
      typeof item.description === 'string' && item.description.trim()
        ? item.description.trim()
        : label;

    registry.set(id, {
      id,
      file: fileName,
      url: '',
      label,
      category: 'custom',
      loop: Boolean(item.loop ?? true),
      fadeInSec: 0.3,
      fadeOutSec: 0.32,
      groundFoot: true,
      sourceKind: 'custom',
      license: 'User Custom',
      source: 'app_data_dir/animations',
      description,
    });
    affected.add(id);
  }

  return Array.from(affected);
}

export function listCustomVrmaClips(): VrmaClipDefinition[] {
  return Array.from(registry.values()).filter((clip) => clip.sourceKind === 'custom');
}

export function getVrmaClipCounts(): { builtin: number; custom: number; total: number } {
  const builtin = BUILTIN_VRMA_CLIPS.length;
  const custom = listCustomVrmaClips().length;
  return {
    builtin,
    custom,
    total: registry.size,
  };
}

/**
 * 预留扩展契约：云端 / 本地 Text-to-Motion 动作生成提供者接口。
 * 后续可接入生成模型并将产物规范化为合法 GLB `.vrma` 写入 `app_data_dir/animations/`，
 * 再触发 `cmd_list_custom_animations` 即可复用同一套白名单审查、导演调度与安全裁剪管线。
 */
export interface MotionProviderRequest {
  /** 自然语言动作描述（如“兴奋地原地转两圈后敬礼”） */
  prompt: string;
  /** 期望生成的目标自定义动作 ID（须符合 `[a-z0-9_-]{1,64}` 且不与内置冲突） */
  preferredId?: string;
  /** 是否建议生成可无缝衔接的循环动作 */
  loop?: boolean;
  /** 目标时长（秒） */
  durationSec?: number;
  /** 风格提示（如可爱、俏皮、舞台感） */
  styleHint?: string;
}

export interface MotionProviderResult {
  id: string;
  label: string;
  description: string;
  loop: boolean;
  /** 合法 glTF/GLB `.vrma` 二进制载荷，交由统一安全裁剪管线解析 */
  vrmaBytes: ArrayBuffer;
  /** 是否命中本地磁盘/内存缓存 */
  cacheHit: boolean;
}

export interface MotionProvider {
  readonly id: string;
  readonly displayName: string;
  generateVrma(
    request: MotionProviderRequest,
    signal?: AbortSignal
  ): Promise<MotionProviderResult>;
  dispose?(): void;
}
