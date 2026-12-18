/**
 * 待机「生命感」小动作：不规则眨眼（偶尔连眨两下）与耳朵随机抖一下。
 *
 * 真猫和真人都不会按固定节拍眨眼或动耳朵。这里用带随机间隔的事件调度器，
 * 只输出 0..1 的包络值，具体怎么作用到表情 / 骨骼由调用方决定，便于单元测试。
 */

export type Rng = () => number;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const smooth = (n: number) => {
  const x = clamp01(n);
  return x * x * (3 - 2 * x);
};

/** 可复现的伪随机数（mulberry32），测试与截图都能得到稳定结果。 */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const range = (rng: Rng, min: number, max: number) => min + (max - min) * rng();

/** 一次眨眼的形状：快速闭合、短暂停留、稍慢睁开，共 0.17 秒。 */
export const BLINK_CLOSE_SEC = 0.06;
export const BLINK_HOLD_SEC = 0.025;
export const BLINK_OPEN_SEC = 0.085;
export const BLINK_SEC = BLINK_CLOSE_SEC + BLINK_HOLD_SEC + BLINK_OPEN_SEC;
const DOUBLE_BLINK_GAP_SEC = 0.09;

export function blinkShape(t: number): number {
  if (t < 0 || t >= BLINK_SEC) return 0;
  if (t < BLINK_CLOSE_SEC) return smooth(t / BLINK_CLOSE_SEC);
  if (t < BLINK_CLOSE_SEC + BLINK_HOLD_SEC) return 1;
  return 1 - smooth((t - BLINK_CLOSE_SEC - BLINK_HOLD_SEC) / BLINK_OPEN_SEC);
}

export interface BlinkScheduler {
  /** 推进时间并返回当前自动眨眼权重 0..1。 */
  update(dt: number): number;
}

/**
 * 每 2.2～5.6 秒眨一次眼，约四分之一的时候连眨两下。
 */
export function createBlinkScheduler(rng: Rng = Math.random): BlinkScheduler {
  let clock = 0;
  let nextStart = range(rng, 0.8, 2.6);
  let starts: number[] = [];

  const schedule = () => {
    starts = [nextStart];
    if (rng() < 0.26) starts.push(nextStart + BLINK_SEC + DOUBLE_BLINK_GAP_SEC);
    nextStart = starts[starts.length - 1] + BLINK_SEC + range(rng, 2.2, 5.6);
  };
  schedule();

  return {
    update(dt: number): number {
      if (dt > 0 && Number.isFinite(dt)) clock += dt;
      while (clock >= starts[starts.length - 1] + BLINK_SEC) schedule();
      let weight = 0;
      for (const start of starts) weight = Math.max(weight, blinkShape(clock - start));
      return weight;
    },
  };
}

/** 一次耳朵抖动：0.07 秒猛地向后外侧一甩，0.38 秒慢慢回位（弹簧骨骼会补上余震）。 */
export const EAR_FLICK_ATTACK_SEC = 0.07;
export const EAR_FLICK_RELEASE_SEC = 0.38;
export const EAR_FLICK_SEC = EAR_FLICK_ATTACK_SEC + EAR_FLICK_RELEASE_SEC;

export function earFlickShape(t: number): number {
  if (t < 0 || t >= EAR_FLICK_SEC) return 0;
  if (t < EAR_FLICK_ATTACK_SEC) return Math.sin((t / EAR_FLICK_ATTACK_SEC) * Math.PI * 0.5);
  return 1 - smooth((t - EAR_FLICK_ATTACK_SEC) / EAR_FLICK_RELEASE_SEC);
}

export interface EarFlickState {
  left: number;
  right: number;
}

export interface EarFlickScheduler {
  /** 推进时间并返回左右耳当前的抖动强度 0..1。 */
  update(dt: number): EarFlickState;
}

/**
 * 每 3.5～8.5 秒随机抖一只耳朵，偶尔两只先后各抖一下。
 */
export function createEarFlickScheduler(rng: Rng = Math.random): EarFlickScheduler {
  let clock = 0;
  let nextStart = range(rng, 1.5, 4);
  let events: { side: 'left' | 'right'; start: number }[] = [];

  const schedule = () => {
    const first: 'left' | 'right' = rng() < 0.5 ? 'left' : 'right';
    events = [{ side: first, start: nextStart }];
    if (rng() < 0.2) {
      events.push({ side: first === 'left' ? 'right' : 'left', start: nextStart + range(rng, 0.18, 0.32) });
    }
    nextStart = events[events.length - 1].start + EAR_FLICK_SEC + range(rng, 3.5, 8.5);
  };
  schedule();

  const state: EarFlickState = { left: 0, right: 0 };
  return {
    update(dt: number): EarFlickState {
      if (dt > 0 && Number.isFinite(dt)) clock += dt;
      while (clock >= events[events.length - 1].start + EAR_FLICK_SEC) schedule();
      state.left = 0;
      state.right = 0;
      for (const event of events) {
        state[event.side] = Math.max(state[event.side], earFlickShape(clock - event.start));
      }
      return state;
    },
  };
}
