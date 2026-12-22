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
  sedentaryEnabled?: boolean;
  lateNightEnabled?: boolean;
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

/** 番茄钟开始和停止的说法，托盘、右键菜单、气泡三处一致 */
export function pomodoroStartMessage(focusMinutes: number): string {
  return `开始专注 ${focusMinutes} 分钟，小黑安静陪你。`;
}
export const POMODORO_STOP_MESSAGE = '番茄钟已停止。';

/** 提醒：事项最多 40 字，时间 1 分钟到 12 小时；没写事项时的默认说法 */
export const REMINDER_LABEL_MAX = 40;
export const REMINDER_MAX_MINUTES = 12 * 60;
export const DEFAULT_REMINDER_LABEL = '该休息一下了';

/** 深夜时段：从设定时间到早上 5 点（设定在凌晨，比如 00:30，就只算 00:30–05:00） */
export const LATE_NIGHT_END_MINUTES = 5 * 60;
export function isLateNight(minutesOfDay: number, startMinutes: number): boolean {
  if (startMinutes < LATE_NIGHT_END_MINUTES) {
    return minutesOfDay >= startMinutes && minutesOfDay < LATE_NIGHT_END_MINUTES;
  }
  return minutesOfDay >= startMinutes || minutesOfDay < LATE_NIGHT_END_MINUTES;
}

/** 键鼠闲置超过 5 分钟，算作离开电脑，久坐计时从头开始 */
export const AWAY_IDLE_SEC = 5 * 60;

/**
 * 纯本地零 Token 陪伴定时器：支持番茄钟、轻量提醒与非打扰式久坐/深夜关怀。
 */
export class CompanionTimer {
  private sedentaryIntervalSec: number;
  private lateNightStartMinutes: number;
  private sedentaryEnabled: boolean;
  private lateNightEnabled: boolean;
  private defaultFocusMinutes = 25;
  private defaultBreakMinutes = 5;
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
    this.sedentaryEnabled = options.sedentaryEnabled ?? true;
    this.lateNightEnabled = options.lateNightEnabled ?? true;
    this.onEvent = options.onEvent;
    this.now = options.now ?? (() => Date.now());
  }

  /** 设置页改了关怀/番茄钟选项后调用；正在跑的这一轮番茄钟不受影响，下一轮才用新时长 */
  configure(care: {
    sedentaryEnabled: boolean;
    sedentaryMinutes: number;
    lateNightEnabled: boolean;
    lateNightHour: number;
    lateNightMinute: number;
    focusMinutes: number;
    breakMinutes: number;
  }): void {
    this.sedentaryEnabled = care.sedentaryEnabled;
    this.sedentaryIntervalSec = Math.max(60, Math.round(care.sedentaryMinutes * 60));
    this.lateNightEnabled = care.lateNightEnabled;
    this.lateNightStartMinutes = care.lateNightHour * 60 + care.lateNightMinute;
    this.defaultFocusMinutes = care.focusMinutes;
    this.defaultBreakMinutes = care.breakMinutes;
    if (!care.sedentaryEnabled) this.activeElapsedSec = 0;
  }

  getPomodoroDefaults(): { focusMinutes: number; breakMinutes: number } {
    return { focusMinutes: this.defaultFocusMinutes, breakMinutes: this.defaultBreakMinutes };
  }

  startPomodoro(focusMinutes = this.defaultFocusMinutes, breakMinutes = this.defaultBreakMinutes): void {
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
      message: pomodoroStartMessage(Math.round(safeFocus)),
    });
  }

  stopPomodoro(): void {
    if (this.phase === 'idle') return;
    this.phase = 'idle';
    this.phaseRemainingSec = 0;
    this.onEvent({ kind: 'pomodoro', phase: 'idle', message: POMODORO_STOP_MESSAGE });
  }

  getPomodoroStatus(): { phase: PomodoroPhase; remainingSec: number } {
    return { phase: this.phase, remainingSec: Math.max(0, Math.ceil(this.phaseRemainingSec)) };
  }

  addReminder(label: string, delayMinutes: number): string {
    const clean = label.trim().slice(0, REMINDER_LABEL_MAX) || DEFAULT_REMINDER_LABEL;
    const safeMin = Number.isFinite(delayMinutes) ? Math.max(0.1, Math.min(REMINDER_MAX_MINUTES, delayMinutes)) : 10;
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
          if (this.breakDurationSec > 0 && this.breakDurationSec + this.phaseRemainingSec <= 0) {
            // 电脑睡了很久，专注和休息都在睡着时过完了：不再叫人“休息 5 分钟”
            this.phase = 'idle';
            this.phaseRemainingSec = 0;
            this.onEvent({
              kind: 'pomodoro',
              phase: 'idle',
              pomodoroCompleted: true,
              message: '这一轮番茄钟已经结束了，准备好就开始下一轮吧。',
            });
          } else if (this.breakDurationSec > 0) {
            this.phase = 'break';
            // 超出的那一点从休息里扣，后台每 15 秒才走一次也不会越走越晚
            this.phaseRemainingSec += this.breakDurationSec;
            this.onEvent({
              kind: 'pomodoro',
              phase: 'break',
              pomodoroCompleted: true,
              message: `专注时间到了！休息 ${Math.round(this.breakDurationSec / 60)} 分钟，喝口水吧。`,
            });
          } else {
            this.phase = 'idle';
            this.phaseRemainingSec = 0;
            this.onEvent({
              kind: 'pomodoro',
              phase: 'idle',
              pomodoroCompleted: true,
              message: '这一轮番茄钟完成了，辛苦了！',
            });
          }
        } else {
          this.phase = 'idle';
          this.phaseRemainingSec = 0;
          this.onEvent({
            kind: 'pomodoro',
            phase: 'idle',
            message: '休息结束了，准备好就开始下一轮吧。',
          });
        }
      }
    }

    // 2. 用户自定义轻量提醒
    for (const item of this.reminders) item.remainingSec -= dt;
    const due = this.reminders.filter((item) => item.remainingSec <= 0);
    if (due.length) {
      const left = this.reminders.filter((item) => item.remainingSec > 0);
      this.reminders.splice(0, this.reminders.length, ...left);
      // 一起到点（或电脑睡醒后一次到了好几条）时，先到的先说
      due.sort((a, b) => a.remainingSec - b.remainingSec);
      for (const item of due) {
        this.onEvent({ kind: 'reminder', message: `小黑提醒你：${item.label}` });
      }
    }

    // 3. 久坐 / 深夜本地轻关怀：严格尊重 quiet（勿扰/专注）与隐藏状态；
    //    离开电脑（键鼠闲置 5 分钟，或电脑睡了一大段）时久坐计时清零
    const away = (ctx.idleSec ?? 0) >= AWAY_IDLE_SEC || dt >= AWAY_IDLE_SEC;
    if (ctx.quiet || ctx.hidden || away) {
      this.activeElapsedSec = 0;
      return;
    }

    if (this.sedentaryEnabled) this.activeElapsedSec += dt;
    if (this.sedentaryEnabled && this.activeElapsedSec >= this.sedentaryIntervalSec) {
      this.activeElapsedSec = 0;
      this.onEvent({
        kind: 'care',
        message: '已经对着屏幕很久了，站起来伸个懒腰，看看远处吧。',
      });
    }

    const now = ctx.nowDate ?? new Date(this.now());
    const minutesOfDay = now.getHours() * 60 + now.getMinutes();
    if (this.lateNightEnabled && isLateNight(minutesOfDay, this.lateNightStartMinutes)) {
      // 一个“夜晚”从晚上开始、到第二天早上 5 点结束：过了零点仍算同一晚，只说一次
      const night = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getHours() < 5 ? 1 : 0));
      const dateKey = `${night.getFullYear()}-${night.getMonth() + 1}-${night.getDate()}`;
      if (this.lastLateNightDateKey !== dateKey) {
        this.lastLateNightDateKey = dateKey;
        this.onEvent({
          kind: 'care',
          message: '夜深了，早点休息，身体要紧。',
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

/** 提醒面板发来的“新建提醒”请求，检查后才交给计时器：事项最多 40 字，时间 1 分钟到 12 小时。 */
export interface ReminderRequest {
  label: string;
  minutes: number;
}

export function normalizeReminderRequest(payload: unknown): ReminderRequest | null {
  if (!payload || typeof payload !== 'object') return null;
  const { label, minutes } = payload as { label?: unknown; minutes?: unknown };
  const rawMinutes = typeof minutes === 'string' ? Number(minutes) : minutes;
  if (typeof rawMinutes !== 'number' || !Number.isFinite(rawMinutes)) return null;
  const whole = Math.round(rawMinutes);
  if (whole < 1 || whole > REMINDER_MAX_MINUTES) return null;
  const text = typeof label === 'string' ? Array.from(label.replace(/\s+/g, ' ').trim()).slice(0, REMINDER_LABEL_MAX).join('') : '';
  return { label: text || DEFAULT_REMINDER_LABEL, minutes: whole };
}

/** 分钟数填得不对时，按钮旁边说清楚为什么点不了。填对了返回空字符串。 */
export function reminderMinutesError(raw: string): string {
  const text = raw.trim();
  if (!text) return '先填多少分钟以后提醒。';
  const value = Number(text);
  if (!Number.isFinite(value)) return '分钟数只能填数字。';
  const whole = Math.round(value);
  if (whole < 1) return '最少 1 分钟。';
  if (whole > REMINDER_MAX_MINUTES) {
    return `最长 ${formatReminderMinutes(REMINDER_MAX_MINUTES)}（${REMINDER_MAX_MINUTES} 分钟），请填小一点。`;
  }
  return '';
}

/** 面板上显示的提醒列表：还剩几分钟（不足 1 分钟按 1 分钟算）。 */
export interface ReminderListItem {
  id: string;
  label: string;
  minutesLeft: number;
}

export function reminderListItems(list: readonly CompanionReminder[]): ReminderListItem[] {
  return list
    .map((r) => ({ id: r.id, label: r.label, minutesLeft: Math.max(1, Math.ceil(r.remainingSec / 60)) }))
    .sort((a, b) => a.minutesLeft - b.minutesLeft);
}

/** 时长读成中文：45 分钟、1 小时、1 小时 30 分钟。 */
export function formatReminderMinutes(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} 小时 ${rest} 分钟` : `${h} 小时`;
}
