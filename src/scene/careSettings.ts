import { emit } from '@tauri-apps/api/event';

/**
 * 关怀提醒与番茄钟的个人设置（只存在本机）。
 * 设置窗口改了以后发 evt_care_settings 事件，桌宠窗口的计时器马上换成新值。
 */
export interface CareSettings {
  /** 久坐提醒：连续用电脑多久提醒一次 */
  sedentaryEnabled: boolean;
  sedentaryMinutes: number;
  /** 深夜提醒：每晚到点说一次 */
  lateNightEnabled: boolean;
  lateNightHour: number;
  lateNightMinute: number;
  /** 番茄钟时长 */
  focusMinutes: number;
  breakMinutes: number;
}

export const CARE_SETTINGS_KEY = 'xiaohei.care.v1';
export const CARE_SETTINGS_EVENT = 'evt_care_settings';

export const DEFAULT_CARE_SETTINGS: CareSettings = {
  sedentaryEnabled: true,
  sedentaryMinutes: 50,
  lateNightEnabled: true,
  lateNightHour: 23,
  lateNightMinute: 30,
  focusMinutes: 25,
  breakMinutes: 5,
};

/** 设置页下拉里能选的值 */
export const SEDENTARY_MINUTE_OPTIONS = [30, 45, 50, 60, 90] as const;
export const FOCUS_MINUTE_OPTIONS = [15, 25, 30, 45, 60] as const;
export const BREAK_MINUTE_OPTIONS = [3, 5, 10, 15] as const;
export const LATE_NIGHT_OPTIONS = ['22:00', '22:30', '23:00', '23:30', '00:00', '00:30', '01:00'] as const;

function intIn(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeCareSettings(value: unknown): CareSettings {
  const data = value && typeof value === 'object' ? (value as Partial<CareSettings>) : {};
  const d = DEFAULT_CARE_SETTINGS;
  return {
    sedentaryEnabled: typeof data.sedentaryEnabled === 'boolean' ? data.sedentaryEnabled : d.sedentaryEnabled,
    sedentaryMinutes: intIn(data.sedentaryMinutes, 10, 180, d.sedentaryMinutes),
    lateNightEnabled: typeof data.lateNightEnabled === 'boolean' ? data.lateNightEnabled : d.lateNightEnabled,
    lateNightHour: intIn(data.lateNightHour, 0, 23, d.lateNightHour),
    lateNightMinute: intIn(data.lateNightMinute, 0, 59, d.lateNightMinute),
    focusMinutes: intIn(data.focusMinutes, 5, 120, d.focusMinutes),
    breakMinutes: intIn(data.breakMinutes, 1, 60, d.breakMinutes),
  };
}

export function readCareSettings(): CareSettings {
  try {
    return normalizeCareSettings(JSON.parse(window.localStorage.getItem(CARE_SETTINGS_KEY) ?? 'null'));
  } catch {
    return normalizeCareSettings(undefined);
  }
}

export async function writeCareSettings(settings: CareSettings): Promise<CareSettings> {
  const value = normalizeCareSettings(settings);
  try {
    window.localStorage.setItem(CARE_SETTINGS_KEY, JSON.stringify(value));
  } catch {
    // 存不下也照样通知计时器，本次运行仍然生效
  }
  await emit(CARE_SETTINGS_EVENT, value).catch(() => undefined);
  return value;
}

/** "23:30" 这种写法，深夜提醒下拉用 */
export function formatClock(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function parseClock(text: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}
