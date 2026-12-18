import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  FolderSearch,
  FolderTree,
  HardDrive,
  Search,
  Sparkles,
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
}

interface OrganizeApplyResult {
  moved: number;
  skipped: string[];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const QuickToolsPanel: React.FC<{
  workspacePath: string | null;
  binaryStatus: BinaryStatus | null;
}> = ({ workspacePath, binaryStatus }) => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'overview' | 'search' | 'organize'>('overview');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const [overview, setOverview] = useState<WorkspaceOverview | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [extFilter, setExtFilter] = useState('');
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [organizePlan, setOrganizePlan] = useState<OrganizeMove[] | null>(null);

  const runLocal = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const revealItem = (relPath: string) => {
    void invoke('office_open_workspace_item', {
      workspacePath,
      relPath,
    }).catch((err) => setMsg(err instanceof Error ? err.message : String(err)));
  };

  return (
    <section
      data-ui="quick-tools"
      className="shrink-0 rounded-[13px] border"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
    >
      <button
        type="button"
        data-action="toggle-quick-tools"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-2.5 text-[12.5px] font-semibold"
      >
        <span className="inline-flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />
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
              className="rounded-[9px] border px-2.5 py-2 text-[11.5px] leading-snug"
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
                ['overview', '目录概览'],
                ['search', '文本查找'],
                ['organize', '顶层归档'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-tool-tab={key}
                onClick={() => setTab(key)}
                className="flex-1 rounded-[8px] px-2 py-1 text-[11.5px] font-medium transition-colors"
                style={{
                  background: tab === key ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  color: tab === key ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {!workspacePath && (
            <p className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
              请先在上方选择一个工作目录，即可直接执行离线整理、检索与统计。
            </p>
          )}

          {tab === 'overview' && (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                data-action="local-overview"
                disabled={busy || !workspacePath}
                onClick={() =>
                  void runLocal(async () => {
                    const data = await invoke<WorkspaceOverview>('office_local_overview', {
                      workspacePath,
                    });
                    setOverview(data);
                  })
                }
                className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-45"
              >
                <HardDrive className="h-3.5 w-3.5" />
                <span>分析目录结构</span>
              </button>
              {overview && (
                <div className="flex flex-col gap-1.5 rounded-[9px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}>
                  <div className="font-medium">
                    共 {overview.totalFiles} 个文件 · {formatBytes(overview.totalBytes)}
                    {overview.truncated ? '（仅统计前 10,000 项）' : ''}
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
                        近期修改（点击定位）：
                      </span>
                      {overview.recentFiles.slice(0, 4).map((f) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => revealItem(f.relPath)}
                          className="truncate text-left text-[11px] font-mono underline-offset-2 hover:underline"
                          style={{ color: 'var(--accent)' }}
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
                void runLocal(async () => {
                  const res = await invoke<SearchMatch[]>('office_local_search', {
                    workspacePath,
                    query: searchQuery,
                    extFilter: extFilter.trim() || null,
                  });
                  setMatches(res);
                  if (!res.length) setMsg('没有找到匹配内容。');
                });
              }}
            >
              <input
                type="text"
                data-field="local-search-query"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="输入关键词…"
                className="apple-input px-2.5 py-1.5 text-[12px]"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={extFilter}
                  onChange={(e) => setExtFilter(e.target.value)}
                  placeholder="扩展名(如 md)"
                  className="apple-input w-24 px-2 py-1 text-[11.5px] font-mono"
                />
                <button
                  type="submit"
                  data-action="local-search-run"
                  disabled={busy || !workspacePath || !searchQuery.trim()}
                  className="apple-btn-primary inline-flex flex-1 items-center justify-center gap-1 rounded-[9px] px-2.5 py-1 text-[12px] font-medium disabled:opacity-45"
                >
                  <Search className="h-3.5 w-3.5" />
                  <span>查找</span>
                </button>
              </div>
              {matches.length > 0 && (
                <div className="apple-scroll flex max-h-36 flex-col gap-1 overflow-y-auto rounded-[9px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}>
                  {matches.map((m, idx) => (
                    <button
                      key={`${m.relPath}-${m.line}-${idx}`}
                      type="button"
                      onClick={() => revealItem(m.relPath)}
                      className="flex flex-col rounded px-1.5 py-1 text-left hover:bg-[var(--bg-surface)]"
                    >
                      <span className="truncate text-[11px] font-mono" style={{ color: 'var(--accent)' }}>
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
                onClick={() =>
                  void runLocal(async () => {
                    const plan = await invoke<OrganizeMove[]>('office_local_organize_preview', {
                      workspacePath,
                    });
                    setOrganizePlan(plan);
                    if (!plan.length) {
                      setMsg('顶层目录已经很整洁，暂无可归档的非代码文件。');
                    }
                  })
                }
                className="apple-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-45"
              >
                <FolderTree className="h-3.5 w-3.5" />
                <span>生成整理预览（不修改文件）</span>
              </button>

              {organizePlan && organizePlan.length > 0 && (
                <div className="flex flex-col gap-2 rounded-[9px] border p-2" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}>
                  <div className="apple-scroll flex max-h-32 flex-col gap-1 overflow-y-auto text-[11px] font-mono">
                    {organizePlan.map((m) => (
                      <div key={m.fromRel} className="truncate">
                        {m.fromRel} → {m.toRel}
                      </div>
                    ))}
                  </div>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      data-action="local-organize-apply"
                      disabled={busy}
                      onClick={() =>
                        void runLocal(async () => {
                          const res = await invoke<OrganizeApplyResult>('office_local_organize_apply', {
                            workspacePath,
                            moves: organizePlan,
                          });
                          setOrganizePlan(null);
                          setMsg(
                            `已归档 ${res.moved} 个文件${res.skipped.length ? `，跳过 ${res.skipped.length} 项` : ''}。`
                          );
                        })
                      }
                      className="apple-btn-primary flex-1 rounded-[8px] px-2.5 py-1 text-[11.5px] font-medium"
                    >
                      确认执行 ({organizePlan.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setOrganizePlan(null)}
                      className="apple-btn-secondary rounded-[8px] px-2.5 py-1 text-[11.5px]"
                    >
                      取消
                    </button>
                  </div>
                </div>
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
              <span>在资源管理器中打开目录</span>
            </button>
          )}

          {msg && (
            <p role="status" className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              {msg}
            </p>
          )}
        </div>
      )}
    </section>
  );
};
