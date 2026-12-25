import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  FolderSearch,
  FolderTree,
  HardDrive,
  Search,
  Sparkles,
  Undo2,
} from 'lucide-react';

export interface BinaryStatus {
  ready: boolean;
  version: string;
  pathHint: string;
  guide: string;
}

interface CategoryStat {
  category: string;
  count: number;
  bytes: number;
}

interface LocalFileItem {
  relPath: string;
  bytes: number;
  modifiedEpoch: number;
}

interface WorkspaceOverview {
  root: string;
  totalFiles: number;
  totalBytes: number;
  truncated: boolean;
  byCategory: CategoryStat[];
  largestFiles: LocalFileItem[];
  recentFiles: LocalFileItem[];
}

interface SearchMatch {
  relPath: string;
  line: number;
  snippet: string;
}

interface OrganizeMove {
  fromRel: string;
  toRel: string;
  category: string;
  /** 对整个文件夹的提醒（像代码项目、像软件），只会挂在第一条上 */
  warning?: string;
}

interface UndoInfo {
  count: number;
  atEpoch: number;
}

interface OrganizeApplyResult {
  moved: number;
  skipped: string[];
  undo?: UndoInfo;
}

interface OrganizeUndoResult {
  restored: number;
  skipped: string[];
  undo?: UndoInfo;
}

/** 后端一次最多搬 200 个；多了就分几批，用户只点一次确认。 */
const ORGANIZE_BATCH = 200;
/** 方案太长时只列前面这些，几千行一起画会卡 */
const PLAN_ROWS = 200;
/** 后端一次最多给这么多条 */
const MAX_MATCHES = 100;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatWhen(epoch: number): string {
  return new Date(epoch * 1000).toLocaleString('zh-CN', {
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const QuickToolsPanel: React.FC<{
  workspacePath: string | null;
  binaryStatus: BinaryStatus | null;
}> = ({ workspacePath, binaryStatus }) => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'overview' | 'search' | 'organize'>('overview');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  /** 出错时用红字，和“没找到”“已归类”这类普通说明区分开 */
  const [msgIsError, setMsgIsError] = useState(false);
  const showError = (err: unknown) => {
    setMsgIsError(true);
    setMsg(err instanceof Error ? err.message : String(err));
  };

  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [extFilter, setExtFilter] = useState('');
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [organizePlan, setOrganizePlan] = useState<OrganizeMove[] | null>(null);
  /** 归类时没动的文件和原因 */
  const [skipped, setSkipped] = useState<string[]>([]);
  /** 能撤销的那次归类。justNow：刚在这里归类的；否则是以前的，按钮上要写明是哪天的 */
  const [undo, setUndo] = useState<(UndoInfo & { justNow: boolean }) | null>(null);

  // 换了文件夹：上一个文件夹的结果（尤其是归类方案）全部作废，免得把 A 文件夹的方案用到 B 文件夹上
  const pathRef = useRef(workspacePath);
  pathRef.current = workspacePath;
  useEffect(() => {
    setOverview(null);
    setMatches([]);
    setOrganizePlan(null);
    setSkipped([]);
    setUndo(null);
    setMsg('');
  }, [workspacePath]);

  // 重启小黑、换回这个文件夹以后，上次的归类也还能撤销
  const organizeShown = open && tab === 'organize';
  useEffect(() => {
    if (!organizeShown || !workspacePath) return;
    let stale = false;
    void (async () => {
      try {
        const info = await invoke<UndoInfo | null>('office_local_organize_undo_info', { workspacePath });
        // 查的时候用户可能已经又归类了一次，那次的结果更新，别盖掉
        if (!stale && info?.count) setUndo((now) => now ?? { ...info, justNow: false });
      } catch {
        // 查不到就不显示撤销按钮；文件夹打不开这类问题，点别的按钮时会说
      }
    })();
    return () => {
      stale = true;
    };
  }, [organizeShown, workspacePath]);

  /** fn 收到 isCurrent：请求回来时文件夹已经换了，就丢掉结果 */
  const runLocal = async (fn: (isCurrent: () => boolean) => Promise<void>) => {
    const requestPath = workspacePath;
    const isCurrent = () => pathRef.current === requestPath;
    setBusy(true);
    setMsg('');
    setMsgIsError(false);
    try {
      await fn(isCurrent);
    } catch (err) {
      if (isCurrent()) showError(err);
    } finally {
      setBusy(false);
    }
  };

  const applyPlan = (plan: OrganizeMove[]) =>
    runLocal(async (isCurrent) => {
      let moved = 0;
      const left: string[] = [];
      let failure: unknown = null;
      // 分几批搬的，撤销时要算成同一次
      const runId = `${Date.now()}-${Math.random()}`;
      for (let i = 0; i < plan.length && !failure; i += ORGANIZE_BATCH) {
        // 中途换了文件夹就停：没搬的留在原处
        if (!isCurrent()) return;
        try {
          const res = await invoke<OrganizeApplyResult>('office_local_organize_apply', {
            workspacePath,
            moves: plan.slice(i, i + ORGANIZE_BATCH),
            runId,
          });
          moved += res.moved;
          // 每批都更新：后面的批次出错时，已经搬走的照样能撤销
          if (isCurrent()) setUndo(res.undo ? { ...res.undo, justNow: moved > 0 } : null);
          left.push(...res.skipped);
        } catch (err) {
          failure = err;
        }
      }
      if (!isCurrent()) return;
      setOrganizePlan(null);
      setOverview(null);
      setSkipped(left);
      if (failure) {
        const reason = failure instanceof Error ? failure.message : String(failure);
        showError(
          moved
            ? `只归类了 ${moved} 个文件就停了，剩下的都还在原处。${reason}`
            : `一个文件都没动。${reason}`
        );
        return;
      }
      setMsg(`已归类 ${moved} 个文件${left.length ? `，有 ${left.length} 个没动，还在原处：` : ''}${left.length ? '' : '。'}`);
    });

  const undoOrganize = () => {
    setSkipped([]);
    void runLocal(async (isCurrent) => {
      const res = await invoke<OrganizeUndoResult>('office_local_organize_undo', { workspacePath });
      if (!isCurrent()) return;
      setOverview(null);
      setSkipped(res.skipped);
      setUndo((now) => (res.undo ? { ...res.undo, justNow: now?.justNow ?? false } : null));
      if (res.skipped.length) {
        setMsg(`${res.restored ? `已把 ${res.restored} 个文件放回原处` : '没有文件放回去'}，有 ${res.skipped.length} 个没放回去：`);
      } else {
        setMsg(res.restored ? `已把 ${res.restored} 个文件放回原处。` : '这些文件本来就都在原处。');
      }
    });
  };

  const revealItem = (relPath: string) => {
    void invoke('office_open_workspace_item', {
      workspacePath,
      relPath,
    }).catch(showError);
  };

  return (
    <section
      data-ui="quick-tools"
      className="shrink-0 rounded-[12px] border"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
    >
      <button
        type="button"
        data-action="toggle-quick-tools"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2.5 text-[13px] font-semibold"
      >
        <span className="inline-flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent-text)' }} />
          <span>离线小工具（不用联网）</span>
        </span>
        {open ? (
          <ChevronDown className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
        ) : (
          <ChevronRight className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
        )}
      </button>

      {open && (
        <div
          className="flex flex-col gap-2.5 border-t p-3 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          {binaryStatus && !binaryStatus.ready && (
            <p
              data-ui="binary-guide"
              className="rounded-[8px] border px-2.5 py-2 text-[12px] leading-snug"
              style={{
                borderColor: 'var(--warning)',
                background: 'var(--warning-soft)',
                color: 'var(--text-primary)',
              }}
            >
              {binaryStatus.guide}
            </p>
          )}

          <div className="flex gap-1">
            {(
              [
                ['overview', '看看有什么'],
                ['search', '找文字'],
                ['organize', '按类型归类'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-tool-tab={key}
                aria-pressed={tab === key}
                onClick={() => {
                  setTab(key);
                  setMsg('');
                  setSkipped([]);
                }}
                className="flex-1 rounded-[8px] px-2 py-1 text-[12px] font-medium transition-colors"
                style={{
                  background: tab === key ? 'var(--accent-soft)' : 'var(--fill-control)',
                  color: tab === key ? 'var(--accent-text)' : 'var(--text-secondary)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {!workspacePath && (
            <p className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
              先在上面选一个文件夹，就能在这里查看、查找和归类文件。
            </p>
          )}

          {tab === 'overview' && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                data-action="local-overview"
                disabled={busy || !workspacePath}
                onClick={() =>
                  void runLocal(async (isCurrent) => {
                    const data = await invoke<WorkspaceOverview>('office_local_overview', {
                      workspacePath,
                    });
                    if (!isCurrent()) return;
                    setOverview(data);
                  })
                }
                className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-45"
              >
                <HardDrive className="h-3.5 w-3.5" />
                <span>看看文件夹里有什么</span>
              </button>
              {overview && (
                <div className="flex flex-col gap-1.5 rounded-[8px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                  <div className="font-medium">
                    共 {overview.totalFiles} 个文件 · {formatBytes(overview.totalBytes)}
                    {overview.truncated ? '（文件太多，只数了前 1 万个）' : ''}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {overview.byCategory.map((c) => (
                      <span
                        key={c.category}
                        className="rounded-full px-2 py-0.5 text-[11px]"
                        style={{ background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                      >
                        {c.category} {c.count}
                      </span>
                    ))}
                  </div>
                  {overview.recentFiles.length > 0 && (
                    <div className="mt-1 flex flex-col gap-1">
                      <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                        最近改过的（点一下打开所在位置）：
                      </span>
                      {overview.recentFiles.slice(0, 4).map((f) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => revealItem(f.relPath)}
                          className="truncate text-left text-[11px] font-mono underline-offset-2 hover:underline"
                          style={{ color: 'var(--accent-text)' }}
                        >
                          {f.relPath} ({formatBytes(f.bytes)})
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'search' && (
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                // 输入框里按 Enter 也会走到这里，不看按钮灰没灰
                if (busy || !workspacePath || !searchQuery.trim()) return;
                setMatches([]);
                void runLocal(async (isCurrent) => {
                  const res = await invoke<SearchMatch[]>('office_local_search', {
                    workspacePath,
                    query: searchQuery,
                    extFilter: extFilter.trim() || null,
                  });
                  if (!isCurrent()) return;
                  setMatches(res);
                  if (!res.length) {
                    setMsg('没找到包含这段文字的文件。只会找文本文件里的字，Word、Excel、PDF、图片和超过 1 MB 的文件不会翻。');
                  } else if (res.length >= MAX_MATCHES) {
                    setMsg(`找到的太多了，只列出前 ${MAX_MATCHES} 处。把要找的字写长一点会更准。`);
                  }
                });
              }}
            >
              <input
                type="text"
                data-field="local-search-query"
                aria-label="要找的文字"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="输入关键词…"
                className="apple-input px-2.5 py-1.5 text-[12px]"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  data-field="local-search-ext"
                  aria-label="只找这种扩展名的文件（可不填）"
                  value={extFilter}
                  onChange={(e) => setExtFilter(e.target.value)}
                  placeholder="扩展名（如 md）"
                  className="apple-input w-24 px-2 py-1 text-[12px] font-mono"
                />
                <button
                  type="submit"
                  data-action="local-search-run"
                  disabled={busy || !workspacePath || !searchQuery.trim()}
                  className="apple-btn-primary inline-flex flex-1 items-center justify-center gap-1 rounded-[8px] px-2.5 py-1 text-[12px] font-medium disabled:opacity-45"
                >
                  <Search className="h-3.5 w-3.5" />
                  <span>查找</span>
                </button>
              </div>
              {matches.length > 0 && (
                <div className="apple-scroll flex max-h-36 flex-col gap-1 overflow-y-auto rounded-[8px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                  {matches.map((m, idx) => (
                    <button
                      key={`${m.relPath}-${m.line}-${idx}`}
                      type="button"
                      onClick={() => revealItem(m.relPath)}
                      className="flex flex-col rounded-[8px] px-1.5 py-1 text-left hover:bg-[var(--bg-surface)]"
                    >
                      <span className="truncate text-[11px] font-mono" style={{ color: 'var(--accent-text)' }}>
                        {m.relPath}:{m.line}
                      </span>
                      <span className="truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        {m.snippet}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </form>
          )}

          {tab === 'organize' && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                data-action="local-organize-preview"
                disabled={busy || !workspacePath}
                onClick={() => {
                  setSkipped([]);
                  void runLocal(async (isCurrent) => {
                    const plan = await invoke<OrganizeMove[]>('office_local_organize_preview', {
                      workspacePath,
                    });
                    if (!isCurrent()) return;
                    setOrganizePlan(plan);
                    if (!plan.length) {
                      setMsg('文件夹第一层已经很整齐，没有需要归类的文件。');
                    }
                  });
                }}
                className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-45"
              >
                <FolderTree className="h-3.5 w-3.5" />
                <span>先看看会怎么归类（不会动文件）</span>
              </button>

              {organizePlan && organizePlan.length > 0 && (
                <div className="flex flex-col gap-2 rounded-[8px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-card)' }}>
                  {organizePlan[0].warning && (
                    <p
                      data-ui="organize-warning"
                      className="m-0 rounded-[8px] border px-2.5 py-2 text-[12px] leading-snug"
                      style={{
                        borderColor: 'var(--warning)',
                        background: 'var(--warning-soft)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {organizePlan[0].warning}
                    </p>
                  )}
                  <div className="apple-scroll flex max-h-32 flex-col gap-1 overflow-y-auto text-[11px] font-mono">
                    {organizePlan.slice(0, PLAN_ROWS).map((m) => (
                      <div key={m.fromRel} className="truncate" title={`${m.fromRel} → ${m.toRel}`}>
                        {m.fromRel} → {m.toRel}
                      </div>
                    ))}
                    {organizePlan.length > PLAN_ROWS && (
                      <div style={{ color: 'var(--text-tertiary)' }}>
                        后面还有 {organizePlan.length - PLAN_ROWS} 个，也是按类型放进这些「整理归档」文件夹
                      </div>
                    )}
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      data-action="local-organize-apply"
                      disabled={busy}
                      onClick={() => void applyPlan(organizePlan)}
                      className="apple-btn-primary flex-1 rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
                    >
                      确认归类（{organizePlan.length} 个文件）
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setOrganizePlan(null)}
                      className="apple-btn-secondary rounded-[8px] px-2.5 py-1 text-[12px]"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              {undo && !organizePlan?.length && (
                <button
                  type="button"
                  data-action="local-organize-undo"
                  disabled={busy}
                  onClick={undoOrganize}
                  className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-45"
                >
                  <Undo2 className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {undo.justNow
                      ? `撤销这次归类（${undo.count} 个文件）`
                      : `撤销${formatWhen(undo.atEpoch)}的归类（${undo.count} 个文件）`}
                  </span>
                </button>
              )}
            </div>
          )}

          {workspacePath && (
            <button
              type="button"
              onClick={() => revealItem('.')}
              className="inline-flex items-center justify-center gap-1 text-[11px] hover:underline"
              style={{ color: 'var(--text-secondary)' }}
            >
              <FolderSearch className="h-3 w-3" />
              <span>在文件资源管理器里打开</span>
            </button>
          )}

          {msg && (
            <p
              role={msgIsError ? 'alert' : 'status'}
              data-field="quick-tools-msg"
              className="break-words text-[12px] [overflow-wrap:anywhere]"
              style={{ color: msgIsError ? 'var(--danger)' : 'var(--text-secondary)' }}
            >
              {msg}
            </p>
          )}
          {skipped.length > 0 && (
            <ul
              data-ui="organize-skipped"
              className="apple-scroll m-0 flex max-h-28 list-none flex-col gap-0.5 overflow-y-auto p-0 text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {skipped.slice(0, PLAN_ROWS).map((line, i) => (
                <li key={i} className="[overflow-wrap:anywhere]">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
};
