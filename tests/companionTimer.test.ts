import { describe, expect, it, vi } from 'vitest';
import { CompanionTimer, type CompanionTimerEvent } from '../src/scene/companionTimer';

describe('CompanionTimer', () => {
  it('transitions pomodoro focus -> break -> idle even while quiet mode is active', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({
      sedentaryIntervalSec: 3600,
      onEvent: (e) => events.push(e),
    });

    timer.startPomodoro(25, 5);
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'focus', remainingSec: 1500 });
    expect(events.at(-1)?.phase).toBe('focus');

    // 在 quiet=true（勿扰）状态下推进 25 分钟，仍应准时结束专注进入休息
    for (let i = 0; i < 25; i++) {
      timer.step(60, { quiet: true, hidden: false });
    }
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'break', remainingSec: 300 });
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'pomodoro',
        phase: 'break',
        pomodoroCompleted: true,
      }),
    );

    for (let i = 0; i < 5; i++) {
      timer.step(60, { quiet: true, hidden: false });
    }
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'idle', remainingSec: 0 });
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'pomodoro',
        phase: 'idle',
      }),
    );
  });

  it('adds and cancels custom reminders cleanly', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ onEvent: (e) => events.push(e) });

    const r1 = timer.addReminder('喝口温水', 1);
    const r2 = timer.addReminder('站会开会', 1);
    expect(timer.listReminders()).toHaveLength(2);
    expect(timer.cancelReminder(r2)).toBe(true);
    expect(timer.cancelReminder('missing')).toBe(false);
    expect(timer.listReminders().map((r) => r.id)).toEqual([r1]);

    timer.step(60, { quiet: false, hidden: false, nowDate: new Date(2026, 5, 1, 14, 0, 0) });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: 'reminder',
      message: '小黑提醒你：喝口温水',
    });
    expect(timer.listReminders()).toHaveLength(0);
  });

  it('suppresses sedentary/late-night care in quiet or hidden mode and triggers late-night once per night window', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({
      sedentaryIntervalSec: 120,
      lateNightStartHour: 23,
      lateNightStartMinute: 30,
      onEvent: (e) => events.push(e),
    });

    const lateNight = new Date(2026, 5, 1, 23, 40, 0);

    // 先累计 50 秒活跃，再进入 quiet 模式，应清空累计时长且不触发任何 care
    timer.step(50, { quiet: false, hidden: false, nowDate: new Date(2026, 5, 1, 14, 0, 0) });
    timer.step(60, { quiet: true, hidden: false, nowDate: lateNight });
    timer.step(60, { quiet: false, hidden: true, nowDate: lateNight });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(0);

    // 恢复正常且到达深夜时段，因为之前累计已重置，需再满 120 秒才触发久坐，而深夜提醒会触发一次
    timer.step(60, { quiet: false, hidden: false, nowDate: lateNight });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(1);
    expect(events[0].message).toContain('夜已经深了');

    // 同夜段后续 step 不重复触发深夜提醒，但满 120 秒后触发久坐提醒
    timer.step(60, { quiet: false, hidden: false, nowDate: lateNight });
    const careMessages = events.filter((e) => e.kind === 'care').map((e) => e.message);
    expect(careMessages).toHaveLength(2);
    expect(careMessages[1]).toContain('伸个懒腰');
  });

  it('respects dispose and stopPomodoro', () => {
    const onEvent = vi.fn();
    const timer = new CompanionTimer({ onEvent });
    timer.startPomodoro(10, 2);
    timer.stopPomodoro();
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'idle', remainingSec: 0 });
    timer.dispose();
    timer.startPomodoro(10, 2);
    timer.step(60, { quiet: false, hidden: false });
    expect(onEvent).toHaveBeenCalledTimes(1); // 仅首次启动时触发一次
  });
});
