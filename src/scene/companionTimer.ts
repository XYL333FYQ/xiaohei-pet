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
  onEvent: (event: CompanionTimerEvent) => void;
}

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

  constructor(options: CompanionTimerOptions) {
    this.sedentaryIntervalSec = Math.max(60, options.sedentaryIntervalSec ?? 50 * 60);
    const startH = options.lateNightStartHour ?? 23;
    const startM = options.lateNightStartMinute ?? 30;
    this.lateNightStartMinutes = startH * 60 + startM;
    this.onEvent = options.onEvent;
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

  step(
    rawDtSec: number,
    ctx: { quiet: boolean; hidden: boolean; nowDate?: Date }
  ): void {
    if (this.disposed || !Number.isFinite(rawDtSec) || rawDtSec <= 0) {
      return;
    }
    const dt = Math.min(rawDtSec, 60);

    // 1. 番茄钟计时（用户主动开启的任务，即使开启专注模式也要准时通知切换休息）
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

    // 3. 久坐 / 深夜本地轻关怀：严格尊重 quiet（勿扰/专注）与隐藏状态
    if (ctx.quiet || ctx.hidden) {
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

    const now = ctx.nowDate ?? new Date();
    const minutesOfDay = now.getHours() * 60 + now.getMinutes();
    if (minutesOfDay >= this.lateNightStartMinutes || now.getHours() < 5) {
      const dateKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours() < 5 ? 'am' : 'pm'}`;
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
