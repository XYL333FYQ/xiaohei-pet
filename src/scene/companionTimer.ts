export type PomodoroPhase = 'idle' | 'focus' | 'break';

export interface CompanionTimerEvent {
  kind: 'pomodoro' | 'reminder' | 'care';
  message: string;
  phase?: PomodoroPhase;
  pomodoroCompleted?: boolean;
}

export interface CompanionReminder {
  id: string;
  label: string;
  remainingSec: number;
}

export interface CompanionTimerOptions {
  sedentaryIntervalSec?: number;
  lateNightStartHour?: number;
  lateNightStartMinute?: number;
  /** 墙上时钟（毫秒），测试可替换；默认 Date.now */
  now?: () => number;
  onEvent: (event: CompanionTimerEvent) => void;
}

export interface CompanionTimerContext {
  quiet: boolean;
  hidden: boolean;
  /** 键盘鼠标已经闲置的秒数；离开电脑时久坐计时清零 */
  idleSec?: number;
  nowDate?: Date;
}

/** 键鼠闲置超过 5 分钟，算作离开电脑，久坐计时从头开始 */
export const AWAY_IDLE_SEC = 5 * 60;

/**
 * 纯本地零 Token 陪伴定时器：支持番茄钟、轻量提醒与非打扰式久坐/深夜关怀。
 */
export class CompanionTimer {
  private readonly sedentaryIntervalSec: number;
  private readonly lateNightStartMinutes: number;
  private readonly onEvent: (event: CompanionTimerEvent) => void;

  private phase: PomodoroPhase = 'idle';
  private focusDurationSec = 25 * 60;
  private breakDurationSec = 5 * 60;
  private phaseRemainingSec = 0;

  private readonly reminders: CompanionReminder[] = [];
  private nextReminderSeq = 1;

  private activeElapsedSec = 0;
  private lastLateNightDateKey: string | null = null;
  private disposed = false;
  private readonly now: () => number;
  private lastTickMs: number | null = null;

  constructor(options: CompanionTimerOptions) {
    this.sedentaryIntervalSec = Math.max(60, options.sedentaryIntervalSec ?? 50 * 60);
    const startH = options.lateNightStartHour ?? 23;
    const startM = options.lateNightStartMinute ?? 30;
    this.lateNightStartMinutes = startH * 60 + startM;
    this.onEvent = options.onEvent;
    this.now = options.now ?? (() => Date.now());
  }

  startPomodoro(focusMinutes = 25, breakMinutes = 5): void {
    if (this.disposed) return;
    const safeFocus = Number.isFinite(focusMinutes) ? Math.max(1, Math.min(120, focusMinutes)) : 25;
    const safeBreak = Number.isFinite(breakMinutes) ? Math.max(0, Math.min(60, breakMinutes)) : 5;
    this.focusDurationSec = Math.round(safeFocus * 60);
    this.breakDurationSec = Math.round(safeBreak * 60);
    this.phase = 'focus';
    this.phaseRemainingSec = this.focusDurationSec;
    this.onEvent({
      kind: 'pomodoro',
      phase: 'focus',
      message: `番茄专注开始啦（${Math.round(safeFocus)} 分钟），小黑安静陪你。`,
    });
  }

  stopPomodoro(): void {
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.phaseRemainingSec = 0;
  }

  getPomodoroStatus(): { phase: PomodoroPhase; remainingSec: number } {
    return { phase: this.phase, remainingSec: Math.max(0, Math.ceil(this.phaseRemainingSec)) };
  }

  addReminder(label: string, delayMinutes: number): string {
    const clean = label.trim().slice(0, 60) || '定时提醒';
    const safeMin = Number.isFinite(delayMinutes) ? Math.max(0.1, Math.min(24 * 60, delayMinutes)) : 10;
    const id = `rem-${this.nextReminderSeq++}`;
    this.reminders.push({
      id,
      label: clean,
      remainingSec: safeMin * 60,
    });
    return id;
  }

  cancelReminder(id: string): boolean {
    const idx = this.reminders.findIndex((r) => r.id === id);
    if (idx < 0) return false;
    this.reminders.splice(idx, 1);
    return true;
  }

  listReminders(): readonly CompanionReminder[] {
    return this.reminders.map((r) => ({ ...r }));
  }

  /**
   * 按墙上时钟推进。渲染循环和后台定时器可以随便调用多少次，
   * 走过的时间只按真实经过的时长算，不会重复累加。
   */
  tick(ctx: CompanionTimerContext): void {
    if (this.disposed) return;
    const nowMs = this.now();
    if (!Number.isFinite(nowMs)) return;
    const last = this.lastTickMs;
    this.lastTickMs = nowMs;
    if (last === null) return;
    const dt = (nowMs - last) / 1000;
    // 系统时间被往回调：只当作没走
    if (!(dt > 0)) return;
    this.advance(dt, ctx);
  }

  /** 直接推进 dt 秒（单次最多 60 秒），主要给测试和旧调用用 */
  step(rawDtSec: number, ctx: CompanionTimerContext): void {
    if (this.disposed || !Number.isFinite(rawDtSec) || rawDtSec <= 0) {
      return;
    }
    this.advance(Math.min(rawDtSec, 60), ctx);
  }

  private advance(dt: number, ctx: CompanionTimerContext): void {
    if (this.disposed) return;

    // 1. 番茄钟计时（用户主动开启的任务，即使开启专注模式也要准时通知切换休息；
    //    电脑睡眠醒来后也按真实时间算）
    if (this.phase !== 'idle') {
      this.phaseRemainingSec -= dt;
      if (this.phaseRemainingSec <= 0) {
        if (this.phase === 'focus') {
          if (this.breakDurationSec > 0) {
            this.phase = 'break';
            this.phaseRemainingSec = this.breakDurationSec;
            this.onEvent({
              kind: 'pomodoro',
              phase: 'break',
              pomodoroCompleted: true,
              message: `专注时间到啦！休息 ${Math.round(this.breakDurationSec / 60)} 分钟喝口水吧~`,
            });
          } else {
            this.phase = 'idle';
            this.phaseRemainingSec = 0;
            this.onEvent({
              kind: 'pomodoro',
              phase: 'idle',
              pomodoroCompleted: true,
              message: '这一轮番茄专注完成啦，辛苦咯！',
            });
          }
        } else {
          this.phase = 'idle';
          this.phaseRemainingSec = 0;
          this.onEvent({
            kind: 'pomodoro',
            phase: 'idle',
            message: '休息结束，准备好了随时继续下一轮哦。',
          });
        }
      }
    }

    // 2. 用户自定义轻量提醒
    for (let i = this.reminders.length - 1; i >= 0; i--) {
      this.reminders[i].remainingSec -= dt;
      if (this.reminders[i].remainingSec <= 0) {
        const [item] = this.reminders.splice(i, 1);
        this.onEvent({
          kind: 'reminder',
          message: `小黑提醒你：${item.label}`,
        });
      }
    }

    // 3. 久坐 / 深夜本地轻关怀：严格尊重 quiet（勿扰/专注）与隐藏状态；
    //    离开电脑（键鼠闲置 5 分钟，或电脑睡了一大段）时久坐计时清零
    const away = (ctx.idleSec ?? 0) >= AWAY_IDLE_SEC || dt >= AWAY_IDLE_SEC;
    if (ctx.quiet || ctx.hidden || away) {
      this.activeElapsedSec = 0;
      return;
    }

    this.activeElapsedSec += dt;
    if (this.activeElapsedSec >= this.sedentaryIntervalSec) {
      this.activeElapsedSec = 0;
      this.onEvent({
        kind: 'care',
        message: '已经连续对着屏幕很久啦，站起来伸个懒腰、远眺几秒钟吧~',
      });
    }

    const now = ctx.nowDate ?? new Date(this.now());
    const minutesOfDay = now.getHours() * 60 + now.getMinutes();
    if (minutesOfDay >= this.lateNightStartMinutes || now.getHours() < 5) {
      // 一个“夜晚”从晚上开始、到第二天早上 5 点结束：过了零点仍算同一晚，只说一次
      const night = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getHours() < 5 ? 1 : 0));
      const dateKey = `${night.getFullYear()}-${night.getMonth() + 1}-${night.getDate()}`;
      if (this.lastLateNightDateKey !== dateKey) {
        this.lastLateNightDateKey = dateKey;
        this.onEvent({
          kind: 'care',
          message: '夜已经深了，早点休息身体要紧，小黑也陪着你。',
        });
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.phase = 'idle';
    this.reminders.length = 0;
  }
}
