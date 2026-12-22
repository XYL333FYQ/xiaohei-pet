import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Eye, MessageSquare, Pause, Play, Square } from 'lucide-react';
import type { PresenceState, WatchTarget } from '../chatTypes';
import MENU_LABELS from '../../menuLabels.json';
import {
  AppleSelect,
  ModalSheet,
  SegmentedControl,
  StatusDot,
} from '../components/ApplePrimitives';
/* ------------------ 2. 桌面陪看弹层 ------------------ */

/** 陪看范围三个选项各自是什么意思，选中哪个就在下面写一句 */
export const SCOPE_NOTES: Record<'window' | 'app' | 'foreground', string> = {
  window: '只看你选的这一个窗口，切到别的窗口就不看。',
  app: '只看这个软件的窗口，换到别的软件就不看。',
  foreground: '看你当前在用的窗口，你切到哪个就看哪个。',
};

interface WatchSheetProps {
  open: boolean;
  presence: PresenceState;
  onClose: () => void;
  onPresenceUpdate: (state: PresenceState) => void;
  onContinueInChat?: (summary: string) => void;
  /** 有没有连好云端模型（填了 API Key）。没连好时不能开始陪看。 */
  cloudReady?: boolean;
  onOpenCloudSettings?: () => void;
}

export const WATCH_PRIVACY_NOTE =
  '开始后，小黑大约每 2 分钟截一张所选窗口的画面，发给你在设置里连接的云端模型，用来说一句评论。网银、支付、密码管理器这类页面会尽量跳过不截；浏览器的无痕窗口不一定认得出来，看隐私内容前请先暂停陪看。';

export const WatchSheet: React.FC<WatchSheetProps> = ({
  open,
  presence,
  onClose,
  onPresenceUpdate,
  onContinueInChat,
  cloudReady = true,
  onOpenCloudSettings,
}) => {
  const [scope, setScope] = useState<'window' | 'app' | 'foreground'>(presence.scope || 'window');
  const [targets, setTargets] = useState<WatchTarget[]>([]);
  const [targetId, setTargetId] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const targetVersionRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setStatusMsg('');
    setScope(presence.scope || 'window');
  }, [open, presence.scope]);

  useEffect(() => {
    if (!open || scope === 'foreground') return;
    const rev = ++targetVersionRef.current;
    // 换了范围先清空旧列表：不然新列表到之前，“这个软件”下面还挂着上一档的窗口（同一软件重复好几行）
    setTargets([]);
    void invoke<WatchTarget[]>('cmd_watch_targets')
      .then((list) => {
        if (rev !== targetVersionRef.current || !Array.isArray(list)) return;
        if (scope === 'app') {
          const seen = new Set<string>();
          const deduped: WatchTarget[] = [];
          for (const item of list) {
            if (seen.has(item.app)) continue;
            seen.add(item.app);
            deduped.push(item);
          }
          setTargets(deduped);
        } else {
          setTargets(list);
        }
      })
      .catch((err) => {
        if (rev === targetVersionRef.current) {
          setStatusMsg(err instanceof Error ? err.message : String(err));
        }
      });
  }, [open, scope]);

  const watchState = presence.watch ?? 'off';
  const stateLabel = { off: '未开启', active: '陪看中', paused: '陪看已暂停' }[watchState];
  const tone = watchState === 'active' ? 'success' : watchState === 'paused' ? 'warning' : 'neutral';

  const summary =
    watchState === 'off'
      ? '选择想和小黑一起看的窗口或应用。'
      : [stateLabel, presence.target, presence.reason].filter(Boolean).join(' · ');

  const handleWatch = async (action: 'start' | 'pause' | 'resume' | 'stop') => {
    setBusyAction(action);
    setStatusMsg('');
    try {
      const next = await invoke<PresenceState>('cmd_watch_control', {
        action,
        ...(action === 'start'
          ? { scope, ...(targetId && scope !== 'foreground' ? { targetId } : {}) }
          : {}),
      });
      onPresenceUpdate(next);
      if (action === 'start') {
        onClose();
      }
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      panelName="watch"
      title="桌面陪看"
      subtitle="小黑隔一会儿看一眼你的屏幕，说句话陪你"
    >
      <div className="flex flex-col gap-3.5">
        <div
          className="apple-card flex items-center gap-2.5 px-3.5 py-2.5"
        >
          <StatusDot tone={tone} pulse={watchState === 'active'} />
          <p data-field="watch-state" className="min-w-0 flex-1 text-[13px] font-medium">
            {summary}
          </p>
        </div>

        {watchState !== 'off' && presence.comment?.trim() && (
          <section
            data-field="watch-comment"
            className="rounded-[12px] border px-3.5 py-2.5"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--accent-soft)',
            }}
          >
            <h3 className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: 'var(--accent-text)' }}>
              <Eye className="h-3.5 w-3.5" />
              <span>最近的陪看回应</span>
            </h3>
            <p className="mt-1 text-[13px] leading-relaxed">{presence.comment}</p>
            {onContinueInChat && (
              <button
                type="button"
                data-action="watch-continue-chat"
                onClick={() => {
                  const target = presence.target ? `（${presence.target}）` : '';
                  onContinueInChat(`关于你刚才陪我看的画面${target}：「${presence.comment}」\n我想继续聊聊：`);
                  onClose();
                }}
                className="apple-btn-secondary mt-2 inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
              >
                <MessageSquare className="h-3 w-3" />
                <span>在对话中继续聊</span>
              </button>
            )}
          </section>
        )}

        <div className="flex flex-col gap-1.5 text-[13px] font-medium">
          <span style={{ color: 'var(--text-secondary)' }}>陪看范围</span>
          <SegmentedControl
            ariaLabel="陪看范围"
            dataPrefix="scope"
            disabled={watchState !== 'off'}
            value={scope}
            onChange={(nextScope) => {
              setScope(nextScope);
              setTargetId('');
              // 上一档拉列表失败的提示和新选的范围无关，换范围就清掉
              setStatusMsg('');
            }}
            options={[
              { value: 'window', label: '这一个窗口' },
              { value: 'app', label: '这个软件' },
              { value: 'foreground', label: '当前窗口' },
            ]}
          />
          <span data-field="scope-note" className="text-[12px] font-normal" style={{ color: 'var(--text-tertiary)' }}>
            {SCOPE_NOTES[scope]}
          </span>
        </div>

        {scope !== 'foreground' && (
          <div data-field="target-label" className="flex flex-col gap-1.5 text-[13px] font-medium">
            <span style={{ color: 'var(--text-secondary)' }}>选择目标</span>
            <AppleSelect
              ariaLabel="选择目标"
              dataField="target"
              disabled={watchState !== 'off'}
              value={targetId}
              onChange={setTargetId}
              options={[
                { value: '', label: scope === 'app' ? '最近使用的软件' : '最近使用的窗口' },
                ...targets.map((item) => ({
                  value: item.id,
                  label: scope === 'app' ? item.app || item.title : item.title || item.app,
                })),
              ]}
            />
          </div>
        )}

        {watchState === 'off' && (
          <p
            data-field="watch-privacy"
            className="rounded-[12px] px-3 py-2 text-[12px] leading-relaxed"
            style={{ background: 'var(--bg-card)', color: 'var(--text-secondary)' }}
          >
            {WATCH_PRIVACY_NOTE}
          </p>
        )}

        {watchState === 'off' && !cloudReady && (
          <div
            data-field="watch-needs-key"
            className="flex items-center gap-2 rounded-[12px] px-3 py-2 text-[13px]"
            style={{ background: 'var(--warning-soft)', color: 'var(--text-primary)' }}
          >
            <span className="min-w-0 flex-1">陪看要用模型看画面，先在「设置 → 模型」填好 API Key 才能开始。</span>
            {onOpenCloudSettings && (
              <button
                type="button"
                data-action="watch-connect-cloud"
                onClick={onOpenCloudSettings}
                className="apple-btn-secondary shrink-0 rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
              >
                去填写
              </button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {watchState === 'off' && (
            <button
              type="button"
              data-watch="start"
              disabled={busyAction !== null || !cloudReady}
              onClick={() => void handleWatch('start')}
              className="apple-btn-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[12px] px-3.5 py-2 text-[13px] font-medium"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{MENU_LABELS.watch_start}</span>
            </button>
          )}
          {watchState === 'active' && (
            <button
              type="button"
              data-watch="pause"
              disabled={busyAction !== null}
              onClick={() => void handleWatch('pause')}
              className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[12px] px-3.5 py-2 text-[13px] font-medium"
            >
              <Pause className="h-3.5 w-3.5" />
              <span>{MENU_LABELS.watch_pause}</span>
            </button>
          )}
          {watchState === 'paused' && (
            <button
              type="button"
              data-watch="resume"
              disabled={busyAction !== null}
              onClick={() => void handleWatch('resume')}
              className="apple-btn-primary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[12px] px-3.5 py-2 text-[13px] font-medium"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{MENU_LABELS.watch_resume}</span>
            </button>
          )}
          {watchState !== 'off' && (
            <button
              type="button"
              data-watch="stop"
              disabled={busyAction !== null}
              onClick={() => void handleWatch('stop')}
              className="inline-flex items-center justify-center gap-1.5 rounded-[12px] px-3.5 py-2 text-[13px] font-medium transition-colors"
              style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
            >
              <Square className="h-3.5 w-3.5" />
              <span>{MENU_LABELS.watch_stop}</span>
            </button>
          )}
        </div>

        {statusMsg && (
          <p role="status" className="text-[12px]" style={{ color: 'var(--danger)' }}>
            {statusMsg}
          </p>
        )}
      </div>
    </ModalSheet>
  );
};
