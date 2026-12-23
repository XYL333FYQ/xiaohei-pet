import { describe, expect, it, vi } from 'vitest';
import { AUTO_QUIET_PATIENCE_SEC, AWAY_IDLE_SEC, CompanionTimer, type CompanionTimerEvent, formatReminderMinutes, normalizeReminderRequest, reminderListItems } from '../src/scene/companionTimer';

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

    // 专注时照样累计、但不出声；小黑藏起来（全屏、老板键）时才从头算
    timer.step(50, { quiet: false, hidden: false, nowDate: new Date(2026, 5, 1, 14, 0, 0) });
    for (let i = 0; i < 5; i++) timer.step(60, { quiet: true, hidden: false, nowDate: lateNight });
    timer.step(60, { quiet: false, hidden: true, nowDate: lateNight });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(0);

    // 恢复正常且到达深夜时段：刚藏过，需再满 120 秒才触发久坐，而深夜提醒会触发一次
    timer.step(60, { quiet: false, hidden: false, nowDate: lateNight });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(1);
    expect(events[0].message).toContain('夜深了');

    // 同夜段后续 step 不重复触发深夜提醒，但满 120 秒后触发久坐提醒
    timer.step(60, { quiet: false, hidden: false, nowDate: lateNight });
    const careMessages = events.filter((e) => e.kind === 'care').map((e) => e.message);
    expect(careMessages).toHaveLength(2);
    expect(careMessages[1]).toContain('伸个懒腰');
  });

  it('用户自己开的专注：时间照样累计，但安静到结束；结束后提醒一次，不连着催', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const at = new Date(2026, 5, 1, 14, 0, 0);
    // 一直专注了 3 小时，早就坐够了
    for (let i = 0; i < 180; i++) timer.step(60, { quiet: true, hidden: false, nowDate: at });
    expect(events).toHaveLength(0);
    // 专注结束那一下先缓几秒，然后说一次
    timer.step(1, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(0);
    timer.step(3, { quiet: false, hidden: false, nowDate: at });
    expect(events.map((e) => e.kind)).toEqual(['care']);
    expect(events[0].duringFocus).toBe(false);
    // 攒了 3 小时也只说这一次，下一次要再坐满 50 分钟
    for (let i = 0; i < 49; i++) timer.step(60, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(1);
    timer.step(60, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(2);
  });

  it('专注时真的离开了电脑，久坐才从头算', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const at = new Date(2026, 5, 1, 14, 0, 0);
    for (let i = 0; i < 60; i++) timer.step(60, { quiet: true, hidden: false, nowDate: at });
    timer.step(60, { quiet: true, hidden: false, idleSec: AWAY_IDLE_SEC, nowDate: at });
    for (let i = 0; i < 49; i++) timer.step(60, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(0);
    timer.step(60, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(1);
  });

  it('自动专注一直不结束：先等它停下来，最多多等 10 分钟就轻轻说一句', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const ctx = { quiet: true, autoQuiet: true, hidden: false, nowDate: new Date(2026, 5, 1, 14, 0, 0) };
    for (let i = 0; i < 50 + AUTO_QUIET_PATIENCE_SEC / 60 - 1; i++) timer.step(60, ctx);
    expect(events).toHaveLength(0);
    timer.step(60, ctx);
    expect(events).toHaveLength(1);
    expect(events[0].duringFocus).toBe(true);
  });

  it('番茄钟专注期间不提醒久坐，哪怕换了窗口；转到休息时那句话就够了', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const at = new Date(2026, 5, 1, 14, 0, 0);
    timer.startPomodoro(90, 5);
    for (let i = 0; i < 90; i++) {
      timer.step(60, { quiet: i % 3 !== 0, autoQuiet: true, hidden: false, nowDate: at });
    }
    expect(events.map((e) => e.phase)).toEqual(['focus', 'break']);
    for (let i = 0; i < 40; i++) timer.step(60, { quiet: false, hidden: false, nowDate: at });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(0);
  });

  it('深夜和久坐一起到点：先说深夜，久坐隔一会儿再说，不一句接一句', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const at = new Date(2026, 5, 1, 23, 40, 0);
    for (let i = 0; i < 80; i++) timer.step(60, { quiet: true, hidden: false, nowDate: at });
    for (let i = 0; i < 59; i++) timer.step(1, { quiet: false, hidden: false, nowDate: at });
    expect(events.map((e) => e.message)).toEqual(['夜深了，早点休息，身体要紧。']);
    for (let i = 0; i < 5; i++) timer.step(1, { quiet: false, hidden: false, nowDate: at });
    expect(events).toHaveLength(2);
    expect(events[1].message).toContain('伸个懒腰');
  });

  // presence.rs 的 Session::focus 照搬过来（没开陪看）：换窗口或 40 秒没动就退出，同一窗口 45 秒又在动就进入
  function eightHours(meanSwitchSec: number, focus: 'auto' | 'quiet' | 'normal') {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    let nowMs = Date.UTC(2026, 11, 22, 1);
    const said: number[] = [];
    let second = 0;
    const timer = new CompanionTimer({
      now: () => nowMs,
      lateNightEnabled: false,
      onEvent: (e) => e.kind === 'care' && said.push(second),
    });
    let auto = false;
    let since = 0;
    let next = 0;
    let idle = 0;
    for (; second < 8 * 3600; second++, nowMs += 1000) {
      const changed = second >= next;
      if (changed) {
        since = second;
        next = second + 1 + Math.round(-Math.log(1 - random()) * meanSwitchSec);
      }
      idle = random() < 0.25 ? 0 : idle + 1;
      if (changed || idle >= 40) auto = false;
      else if (!auto) auto = second - since >= 45 && idle <= 12;
      const quiet = focus === 'quiet' || (focus === 'auto' && auto);
      timer.tick({ quiet, autoQuiet: focus === 'auto', hidden: false, idleSec: idle });
    }
    return said;
  }

  it('连续用 8 小时：默认的自动专注下也隔 50～60 分钟提醒一次；一直专注 0 次', () => {
    expect(eightHours(180, 'normal')).toHaveLength(9);
    expect(eightHours(180, 'quiet')).toHaveLength(0);
    for (const mean of [20, 60, 180, 600, 1e9]) {
      const said = eightHours(mean, 'auto');
      // 一整天只用一个窗口时每 60 分钟一次，第 8 次正好落在 8 小时整之后
      expect(said.length, `平均 ${mean} 秒换一次窗口`).toBeGreaterThanOrEqual(7);
      expect(said.length, `平均 ${mean} 秒换一次窗口`).toBeLessThanOrEqual(9);
      said.forEach((at, i) => expect(at - (said[i - 1] ?? 0)).toBeGreaterThanOrEqual(50 * 60 - 1));
      said.forEach((at, i) => expect(at - (said[i - 1] ?? 0)).toBeLessThanOrEqual(60 * 60 + 1));
    }
  }, 30_000);

  it('respects dispose and stopPomodoro', () => {
    const onEvent = vi.fn();
    const timer = new CompanionTimer({ onEvent });
    timer.startPomodoro(10, 2);
    timer.stopPomodoro();
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'idle', remainingSec: 0 });
    timer.dispose();
    timer.startPomodoro(10, 2);
    timer.step(60, { quiet: false, hidden: false });
    expect(onEvent).toHaveBeenCalledTimes(2); // 开始一句 + 停止一句，dispose 之后不再说话
  });

  it('counts wall-clock time once even when the render loop and the background timer both tick', () => {
    // 复现旧问题：渲染循环每帧推进 + 后台 15 秒定时器再推进，25 分钟的番茄钟 12.5 分钟就响
    let nowMs = 1_000_000;
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ now: () => nowMs, sedentaryIntervalSec: 3600, onEvent: (e) => events.push(e) });
    const ctx = { quiet: false, hidden: false, nowDate: new Date(2026, 5, 1, 14, 0, 0) };
    timer.tick(ctx);
    timer.startPomodoro(25, 5);
    // 24 FPS 渲染循环 + 每 15 秒一次后台 tick，跑 12.5 分钟
    const frameMs = 1000 / 24;
    let nextBackground = nowMs + 15_000;
    const end = nowMs + 12.5 * 60_000;
    while (nowMs < end) {
      nowMs += frameMs;
      timer.tick(ctx);
      if (nowMs >= nextBackground) {
        timer.tick(ctx);
        nextBackground += 15_000;
      }
    }
    expect(timer.getPomodoroStatus().phase).toBe('focus');
    expect(timer.getPomodoroStatus().remainingSec).toBeGreaterThanOrEqual(12.5 * 60 - 1);
    expect(events.some((e) => e.pomodoroCompleted)).toBe(false);

    nowMs += 12.5 * 60_000 + 1000;
    timer.tick(ctx);
    expect(events.at(-1)).toEqual(expect.objectContaining({ phase: 'break', pomodoroCompleted: true }));
  });

  it('keeps the pomodoro running across a laptop sleep and ignores clocks set backwards', () => {
    let nowMs = 0;
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ now: () => nowMs, onEvent: (e) => events.push(e) });
    const ctx = { quiet: false, hidden: true, nowDate: new Date(2026, 5, 1, 14, 0, 0) };
    timer.tick(ctx);
    timer.startPomodoro(25, 5);
    nowMs -= 60_000; // 系统时间往回调了一分钟
    timer.tick(ctx);
    expect(timer.getPomodoroStatus().remainingSec).toBe(1500);
    nowMs += 27 * 60_000; // 合上盖子 27 分钟：专注过了，休息还剩一点
    timer.tick(ctx);
    expect(timer.getPomodoroStatus().phase).toBe('break');
  });

  it('resets the sedentary reminder when the user has been away from the keyboard', () => {
    let nowMs = 0;
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ now: () => nowMs, sedentaryIntervalSec: 50 * 60, onEvent: (e) => events.push(e) });
    const at = new Date(2026, 5, 1, 14, 0, 0);
    timer.tick({ quiet: false, hidden: false, nowDate: at });
    // 用了 30 分钟电脑
    for (let i = 0; i < 120; i++) {
      nowMs += 15_000;
      timer.tick({ quiet: false, hidden: false, idleSec: 3, nowDate: at });
    }
    // 去吃饭 30 分钟：键鼠一直闲置
    for (let i = 0; i < 120; i++) {
      nowMs += 15_000;
      timer.tick({ quiet: false, hidden: false, idleSec: AWAY_IDLE_SEC + i * 15, nowDate: at });
    }
    // 回来再用 25 分钟，加起来不到 50 分钟连续使用，不该被说久坐
    for (let i = 0; i < 100; i++) {
      nowMs += 15_000;
      timer.tick({ quiet: false, hidden: false, idleSec: 2, nowDate: at });
    }
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(0);
    // 再连续用 25 分钟，满 50 分钟才提醒
    for (let i = 0; i < 100; i++) {
      nowMs += 15_000;
      timer.tick({ quiet: false, hidden: false, idleSec: 2, nowDate: at });
    }
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(1);
  });

  it('says the late-night line only once per night, even after midnight', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 99_999, onEvent: (e) => events.push(e) });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 18, 23, 40) });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 19, 0, 30) });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 19, 3, 0) });
    expect(events).toHaveLength(1);
    // 第二天晚上照常再说一次
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 19, 23, 45) });
    expect(events).toHaveLength(2);
  });
});

describe('custom reminders from the reminder sheet', () => {
  it('accepts a short label and 1 minute to 12 hours, nothing else', () => {
    expect(normalizeReminderRequest({ label: '  喝水  ', minutes: '10' })).toEqual({ label: '喝水', minutes: 10 });
    expect(normalizeReminderRequest({ label: '', minutes: 25 })).toEqual({ label: '该休息一下了', minutes: 25 });
    expect(normalizeReminderRequest({ label: '站'.repeat(80), minutes: 5 })?.label).toHaveLength(40);
    expect(normalizeReminderRequest({ label: 'x', minutes: 0 })).toBeNull();
    expect(normalizeReminderRequest({ label: 'x', minutes: 721 })).toBeNull();
    expect(normalizeReminderRequest({ label: 'x', minutes: 'abc' })).toBeNull();
    expect(normalizeReminderRequest(null)).toBeNull();
  });

  it('lists reminders soonest first and says the time in plain words', () => {
    let now = 0;
    const timer = new CompanionTimer({ now: () => now, onEvent: () => {} });
    timer.addReminder('开会', 30);
    timer.addReminder('喝水', 5);
    const items = reminderListItems(timer.listReminders());
    expect(items.map((i) => [i.label, i.minutesLeft])).toEqual([['喝水', 5], ['开会', 30]]);
    expect(formatReminderMinutes(45)).toBe('45 分钟');
    expect(formatReminderMinutes(60)).toBe('1 小时');
    expect(formatReminderMinutes(90)).toBe('1 小时 30 分钟');
  });
});
