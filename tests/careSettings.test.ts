import { describe, expect, it, vi } from 'vitest';

const emitMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@tauri-apps/api/event', () => ({ emit: emitMock, listen: vi.fn() }));

import {
  CARE_SETTINGS_EVENT,
  CARE_SETTINGS_KEY,
  DEFAULT_CARE_SETTINGS,
  normalizeCareSettings,
  parseClock,
  readCareSettings,
  writeCareSettings,
} from '../src/scene/careSettings';
import {
  CompanionTimer,
  DEFAULT_REMINDER_LABEL,
  POMODORO_STOP_MESSAGE,
  REMINDER_MAX_MINUTES,
  isLateNight,
  normalizeReminderRequest,
  type CompanionTimerEvent,
} from '../src/scene/companionTimer';

describe('休息提醒和番茄钟设置（体验找茬 大14、大15、中17）', () => {
  it('没存过时用默认：久坐 50 分钟、深夜 23:30、番茄 25/5', () => {
    window.localStorage.removeItem(CARE_SETTINGS_KEY);
    expect(readCareSettings()).toEqual(DEFAULT_CARE_SETTINGS);
  });

  it('存进本机、发事件给桌宠窗口，乱填的数会被收回合理范围', async () => {
    const saved = await writeCareSettings({
      ...DEFAULT_CARE_SETTINGS,
      sedentaryEnabled: false,
      focusMinutes: 999,
      breakMinutes: 0,
    });
    expect(saved.focusMinutes).toBe(120);
    expect(saved.breakMinutes).toBe(1);
    expect(readCareSettings().sedentaryEnabled).toBe(false);
    expect(emitMock).toHaveBeenCalledWith(CARE_SETTINGS_EVENT, saved);
    expect(normalizeCareSettings({ lateNightHour: 'x', sedentaryMinutes: 3 })).toMatchObject({
      lateNightHour: 23,
      sedentaryMinutes: 10,
    });
    expect(parseClock('00:30')).toEqual({ hour: 0, minute: 30 });
    expect(parseClock('25:00')).toBeNull();
  });

  it('开始番茄钟只冒一句话，停止也只有一句', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ onEvent: (e) => events.push(e) });
    timer.startPomodoro();
    timer.stopPomodoro();
    expect(events.map((e) => e.message)).toEqual(['开始专注 25 分钟，小黑安静陪你。', POMODORO_STOP_MESSAGE]);
  });

  it('番茄钟时长跟着设置走', () => {
    const timer = new CompanionTimer({ onEvent: () => undefined });
    timer.configure({ ...DEFAULT_CARE_SETTINGS, focusMinutes: 45, breakMinutes: 10 });
    timer.startPomodoro();
    expect(timer.getPomodoroStatus()).toEqual({ phase: 'focus', remainingSec: 45 * 60 });
  });

  it('关掉久坐提醒后，坐多久都不提醒；打开后按设定间隔提醒', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ onEvent: (e) => events.push(e) });
    const noon = new Date(2026, 11, 18, 12, 0);
    timer.configure({ ...DEFAULT_CARE_SETTINGS, sedentaryEnabled: false });
    for (let i = 0; i < 120; i++) timer.step(60, { quiet: false, hidden: false, nowDate: noon });
    expect(events).toHaveLength(0);
    timer.configure({ ...DEFAULT_CARE_SETTINGS, sedentaryMinutes: 30 });
    for (let i = 0; i < 30; i++) timer.step(60, { quiet: false, hidden: false, nowDate: noon });
    expect(events.filter((e) => e.kind === 'care')).toHaveLength(1);
  });

  it('关掉深夜提醒就不说；设成凌晨 00:30 时白天不会误报', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ onEvent: (e) => events.push(e) });
    timer.configure({ ...DEFAULT_CARE_SETTINGS, sedentaryEnabled: false, lateNightEnabled: false });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 18, 23, 50) });
    expect(events).toHaveLength(0);
    timer.configure({ ...DEFAULT_CARE_SETTINGS, sedentaryEnabled: false, lateNightHour: 0, lateNightMinute: 30 });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 18, 14, 0) });
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 18, 23, 50) });
    expect(events).toHaveLength(0);
    timer.step(1, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 19, 0, 40) });
    expect(events).toHaveLength(1);
    expect(isLateNight(23 * 60, 23 * 60 + 30)).toBe(false);
    expect(isLateNight(2 * 60, 23 * 60 + 30)).toBe(true);
  });

  it('提醒的上限和默认标题只有一套：最长 12 小时，默认“该休息一下啦”', () => {
    const timer = new CompanionTimer({ onEvent: () => undefined });
    timer.addReminder('  ', 24 * 60);
    const [item] = timer.listReminders();
    expect(item.label).toBe(DEFAULT_REMINDER_LABEL);
    expect(item.remainingSec).toBe(REMINDER_MAX_MINUTES * 60);
    expect(normalizeReminderRequest({ label: '', minutes: 5 })?.label).toBe(DEFAULT_REMINDER_LABEL);
  });

  it('计时器说的话里不再有半角波浪号', () => {
    const events: CompanionTimerEvent[] = [];
    const timer = new CompanionTimer({ sedentaryIntervalSec: 60, onEvent: (e) => events.push(e) });
    timer.startPomodoro(1, 1);
    for (let i = 0; i < 3; i++) timer.step(60, { quiet: false, hidden: false, nowDate: new Date(2026, 11, 18, 12) });
    expect(events.length).toBeGreaterThan(2);
    for (const e of events) expect(e.message).not.toContain('~');
  });
});
