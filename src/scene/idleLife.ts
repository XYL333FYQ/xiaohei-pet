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
  /**
   * 在 delaySec 秒后插一次眨眼（double 为连眨两下），之后照常随机。
   * 正在眨的那一下不会被打断；刚醒来、视线大幅跳开时用。
   */
  trigger(delaySec?: number, double?: boolean): void;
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
    trigger(delaySec = 0, double = false): void {
      const at = clock + (Number.isFinite(delaySec) && delaySec > 0 ? delaySec : 0);
      // 眼睛正闭着 / 正在眨：不再插一下，免得一次眨眼被拉长
      const current = starts.filter(start => clock >= start && clock < start + BLINK_SEC);
      if (current.length && at < current[current.length - 1] + BLINK_SEC) return;
      starts = [...current, at];
      if (double) starts.push(at + BLINK_SEC + DOUBLE_BLINK_GAP_SEC);
      nextStart = starts[starts.length - 1] + BLINK_SEC + range(rng, 2.2, 5.6);
    },
  };
}

/**
 * 说话时的嘴型节奏：一个个长短、开合大小都不一样的「音节」，
 * 每说 3～7 个音节停顿一下（像词与词、句读之间换气），而不是固定频率的正弦开合。
 * 只输出 0..1 的目标开口度；平滑、上限和说完闭嘴由调用方处理。
 */
export interface SpeechMouth {
  /** speaking=false 时立刻回到 0，下次开口从新的一个词开始。 */
  update(dt: number, speaking: boolean): number;
}

export function createSpeechMouth(rng: Rng = Math.random): SpeechMouth {
  let t = 0;
  let syllableSec = 0;
  let peak = 0;
  let pause = false;
  let untilPause = 0;

  const nextSyllable = () => {
    if (untilPause <= 0) {
      // 停顿：嘴合上一小会儿
      pause = true;
      syllableSec = range(rng, 0.12, 0.3);
      peak = 0;
      untilPause = 3 + Math.floor(rng() * 5);
      return;
    }
    pause = false;
    untilPause -= 1;
    syllableSec = range(rng, 0.14, 0.26);
    // 大多数音节中等开口，偶尔张大（a/o 一类），偶尔只是轻轻一动
    const r = rng();
    peak = r < 0.18 ? range(rng, 0.22, 0.38) : r > 0.85 ? range(rng, 0.8, 1) : range(rng, 0.45, 0.75);
  };

  /** 下次开口时从一个新词开始（不说话时不每帧消耗随机数） */
  let fresh = true;
  const begin = () => {
    t = 0;
    untilPause = 2 + Math.floor(rng() * 4);
    nextSyllable();
  };

  return {
    update(dt: number, speaking: boolean): number {
      if (!speaking) {
        fresh = true;
        return 0;
      }
      if (fresh) {
        fresh = false;
        begin();
      }
      if (dt > 0 && Number.isFinite(dt)) t += dt;
      while (t >= syllableSec) {
        t -= syllableSec;
        nextSyllable();
      }
      if (pause) return 0;
      // 张嘴快、合嘴稍慢：sin 曲线前半段抬得更早
      const u = t / syllableSec;
      return peak * Math.sin(Math.PI * Math.pow(u, 0.8));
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

export interface IdleDrift {
  headRoll: number;
  headYaw: number;
  headPitch: number;
  spineRoll: number;
}

/**
 * 待机时叠在动捕上的「发呆漂移」（弧度）：脑袋偶尔歪一点、转一点，上身重心左右慢慢挪。
 * idle.vrma 本身是左右完全对称的 6 秒循环，脑袋一直正对正前方，看久了像定格；
 * 这里用几条频率互不成整数比的慢正弦叠加，永远不会出现循环接缝，幅度只有 1～3 度，安静不抽动。
 */
export function idleDrift(t: number): IdleDrift {
  return {
    headRoll: 0.034 * Math.sin(0.31 * t + 0.4) + 0.016 * Math.sin(0.73 * t + 1.9),
    headYaw: 0.038 * Math.sin(0.23 * t + 2.2) + 0.014 * Math.sin(0.61 * t + 0.3),
    headPitch: 0.012 * Math.sin(0.41 * t + 0.7),
    spineRoll: 0.013 * Math.sin(0.19 * t + 1.1) + 0.006 * Math.sin(0.47 * t + 2.6),
  };
}

export interface GazeOffset {
  x: number;
  y: number;
}

export interface MicroSaccades {
  /** 推进时间并返回当前叠在视线上的小偏移（NDC）。 */
  update(dt: number): GazeOffset;
}

/** 眼睛的小跳视半径（NDC，约 ±1.7°）和每次停留的时长 */
export const MICRO_SACCADE_RADIUS = 0.12;
const MICRO_HOLD_MIN_SEC = 0.7;
const MICRO_HOLD_MAX_SEC = 2.3;

/**
 * 眼睛的「小跳视」：鼠标不动时，真人的眼睛也不会像玻璃珠一样一动不动，
 * 而是每隔不到一两秒在注视点附近轻轻跳一下、停住。这里在 MICRO_SACCADE_RADIUS 内随机挑点，
 * 跳是瞬间的（和真实跳视一样），停留时长随机；大约一半时候回到正中，免得眼神总是飘着。
 */
export function createMicroSaccades(rng: Rng = Math.random): MicroSaccades {
  const offset: GazeOffset = { x: 0, y: 0 };
  let timer = range(rng, MICRO_HOLD_MIN_SEC, MICRO_HOLD_MAX_SEC);
  return {
    update(dt: number): GazeOffset {
      if (dt > 0 && Number.isFinite(dt)) timer -= dt;
      if (timer <= 0) {
        timer = range(rng, MICRO_HOLD_MIN_SEC, MICRO_HOLD_MAX_SEC);
        if (rng() < 0.45) {
          offset.x = 0;
          offset.y = 0;
        } else {
          const angle = rng() * Math.PI * 2;
          const r = MICRO_SACCADE_RADIUS * (0.45 + 0.55 * rng());
          offset.x = Math.cos(angle) * r;
          // 竖直方向收一点：上下乱瞟比左右更显眼
          offset.y = Math.sin(angle) * r * 0.6;
        }
      }
      return offset;
    },
  };
}
