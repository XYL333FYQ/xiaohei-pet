import React, { useEffect, useId, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { BellRing, X } from 'lucide-react';
import { ModalSheet } from '../components/ApplePrimitives';
import {
  formatReminderMinutes,
  normalizeReminderRequest,
  REMINDER_MAX_MINUTES,
  reminderMinutesError,
  type ReminderListItem,
} from '../../scene/companionTimer';
/* ------------------ 5. 自定义提醒弹层 ------------------ */

interface ReminderSheetProps {
  open: boolean;
  onClose: () => void;
}

const PRESETS = [5, 10, 25, 45, 60];
/** 面板开着时多久刷新一次剩余时间 */
const REFRESH_MS = 30_000;


/**
 * 计时在桌宠窗口里跑（小黑说提醒），这里只负责发“加一个 / 取消一个”的请求，
 * 并显示桌宠窗口回传的提醒列表。关掉小黑后提醒会清空。
 */
export const ReminderSheet: React.FC<ReminderSheetProps> = ({ open, onClose }) => {
  const [label, setLabel] = useState('');
  const [minutes, setMinutes] = useState('10');
  const [items, setItems] = useState<ReminderListItem[]>([]);
  const [statusMsg, setStatusMsg] = useState('');

  useEffect(() => {
    if (!open) return;
    setStatusMsg('');
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<ReminderListItem[]>('evt_reminders_changed', ({ payload }) => {
      if (Array.isArray(payload)) setItems(payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
      void emit('evt_reminders_request').catch(() => undefined);
    });
    // 小黑只在加、删、到点时才回传列表；面板开着时每半分钟再要一次，“还有几分钟”不会停在打开那一刻
    const refresh = window.setInterval(() => {
      void emit('evt_reminders_request').catch(() => undefined);
    }, REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(refresh);
      unlisten?.();
    };
  }, [open]);

  const request = normalizeReminderRequest({ label, minutes });
  const minutesError = request ? '' : reminderMinutesError(minutes);
  const minutesErrorId = useId();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!request) return;
    void emit('evt_reminder_add', request)
      .then(() => {
        setStatusMsg(`好的，${formatReminderMinutes(request.minutes)}后小黑提醒你“${request.label}”。`);
        setLabel('');
      })
      .catch((err) => setStatusMsg(err instanceof Error ? err.message : String(err)));
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      panelName="reminder"
      title="定个提醒"
      subtitle="到点了小黑会在头顶说一声"
    >
      <form className="flex flex-col gap-3.5" onSubmit={submit}>
        <label className="flex flex-col gap-1.5 text-[13px] font-medium">
          <span style={{ color: 'var(--text-secondary)' }}>提醒我做什么</span>
          <input
            data-field="reminder-label"
            type="text"
            value={label}
            maxLength={40}
            placeholder="比如：喝水、站起来活动一下"
            onChange={(e) => setLabel(e.target.value)}
            className="apple-input px-3 py-2 text-[13px]"
          />
        </label>

        <div className="flex flex-col gap-1.5 text-[13px] font-medium">
          <span style={{ color: 'var(--text-secondary)' }}>多久以后</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                data-preset={m}
                aria-pressed={minutes === String(m)}
                onClick={() => setMinutes(String(m))}
                className="rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors"
                style={
                  minutes === String(m)
                    ? { background: 'var(--accent-fill)', color: '#fff' }
                    : { background: 'var(--fill-control)', color: 'var(--text-primary)' }
                }
              >
                {formatReminderMinutes(m)}
              </button>
            ))}
            <span className="inline-flex items-center gap-1">
              <input
                data-field="reminder-minutes"
                type="number"
                inputMode="numeric"
                min={1}
                max={REMINDER_MAX_MINUTES}
                value={minutes}
                onChange={(e) => setMinutes(e.target.value)}
                className="apple-input w-[72px] px-2 py-1 text-[13px]"
                aria-label="分钟数"
                aria-invalid={minutesError ? true : undefined}
                aria-describedby={minutesError ? minutesErrorId : undefined}
              />
              <span style={{ color: 'var(--text-secondary)' }}>分钟</span>
            </span>
          </div>
          {minutesError && (
            <p
              id={minutesErrorId}
              data-field="reminder-minutes-error"
              className="text-[12px] font-normal"
              style={{ color: 'var(--danger)' }}
            >
              {minutesError}
            </p>
          )}
        </div>

        <button
          type="submit"
          data-action="reminder-add"
          disabled={!request}
          className="apple-btn-primary inline-flex items-center justify-center gap-1.5 rounded-[12px] px-3.5 py-2 text-[13px] font-medium"
        >
          <BellRing className="h-3.5 w-3.5" />
          <span>提醒我</span>
        </button>

        {statusMsg && (
          <p role="status" data-field="reminder-status" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
            {statusMsg}
          </p>
        )}

        <section className="flex flex-col gap-1.5">
          <h3 className="text-[13px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            {items.length ? '等着提醒的' : '现在没有等着的提醒'}
          </h3>
          {items.map((item) => (
            <div
              key={item.id}
              data-reminder={item.id}
              className="apple-card flex items-center gap-2 px-3 py-2 text-[13px]"
            >
              <span className="min-w-0 flex-1 truncate" title={item.label}>
                {item.label}
              </span>
              <span className="shrink-0 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {`还有 ${formatReminderMinutes(item.minutesLeft)}`}
              </span>
              <button
                type="button"
                data-action="reminder-cancel"
                aria-label={`取消提醒：${item.label}`}
                onClick={() => void emit('evt_reminder_cancel', { id: item.id }).catch(() => undefined)}
                className="shrink-0 rounded-full p-1"
                style={{ color: 'var(--text-secondary)' }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <p className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            退出小黑后，还没到点的提醒会清空。
          </p>
        </section>
      </form>
    </ModalSheet>
  );
};
