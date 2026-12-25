import React, { useEffect, useState } from 'react';
import { Check, MessageSquarePlus, Pencil, Search, Trash2, X } from 'lucide-react';
import type { Conversation } from '../chatTypes';
import { ModalSheet } from '../components/ApplePrimitives';
/* ------------------ 1. 对话历史抽屉 ------------------ */

interface HistoryDrawerProps {
  open: boolean;
  conversations: Conversation[];
  activeId: number | null;
  onClose: () => void;
  onNew: () => void;
  onSelect: (id: number) => void;
  onSearch?: (query: string) => void | Promise<void>;
  onRename?: (id: number, title: string) => Promise<void>;
  onDelete?: (id: number) => Promise<void>;
}

export const HistoryDrawer: React.FC<HistoryDrawerProps> = ({
  open,
  conversations,
  activeId,
  onClose,
  onNew,
  onSelect,
  onSearch,
  onRename,
  onDelete,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setConfirmDeleteId(null);
      setErrMsg('');
      // 关掉抽屉就把搜索清掉，下次打开看到的是全部对话，不会留着上次搜的字和半截列表
      // （这里读到的是关掉那一刻的搜索词；onSearch 每次渲染都是新函数，只在开关变化时清一次）
      if (searchQuery) {
        setSearchQuery('');
        void Promise.resolve(onSearch?.('')).catch(() => undefined);
      }
    }
  }, [open]);

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    void Promise.resolve(onSearch?.(value)).catch(() => undefined);
  };

  /** 取消改名后把焦点放回这一行的“重命名”按钮，键盘用户不会被甩回面板开头 */
  const cancelRename = (id: number) => {
    setEditingId(null);
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>(`[data-action="rename-conv-${id}"]`)?.focus();
    });
  };

  const commitRename = async (id: number) => {
    const trimmed = editTitle.trim();
    if (!trimmed || !onRename) {
      setEditingId(null);
      return;
    }
    setBusyId(id);
    setErrMsg('');
    try {
      await onRename(id, trimmed);
      setEditingId(null);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const commitDelete = async (id: number) => {
    if (!onDelete) return;
    setBusyId(id);
    setErrMsg('');
    try {
      await onDelete(id);
      setConfirmDeleteId(null);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      variant="drawer"
      panelName="history"
      title="对话历史"
      // 搜索时列表只剩搜到的，这里也跟着说“找到几条”，别让人以为总共就这么几条
      subtitle={
        searchQuery.trim()
          ? `找到 ${conversations.length} 条相关对话`
          : `共 ${conversations.length} 条聊天记录`
      }
    >
      <div className="flex flex-col gap-3">
        <button
          type="button"
          data-ui="new"
          onClick={onNew}
          className="apple-btn-primary inline-flex w-full items-center justify-center gap-2 rounded-[12px] px-3.5 py-2.5 text-[13px] font-medium"
        >
          <MessageSquarePlus className="h-4 w-4" />
          <span>新对话</span>
        </button>

        {onSearch && (
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5"
              style={{ color: 'var(--text-tertiary)' }}
            />
            <input
              type="search"
              data-ui="history-search"
              aria-label="搜索历史对话"
              placeholder="搜索历史消息或标题…"
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="apple-input w-full py-1.5 pl-8 pr-7 text-[13px]"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => handleSearchChange('')}
                className="absolute right-2 rounded-[8px] p-0.5 opacity-70 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {errMsg && (
          <p role="status" className="text-[12px]" style={{ color: 'var(--danger)' }}>
            {errMsg}
          </p>
        )}

        <nav data-ui="conversations" aria-label="对话历史" className="flex flex-col gap-1">
          {conversations.length === 0 ? (
            <p className="py-6 text-center text-[13px]" style={{ color: 'var(--text-tertiary)' }}>
              {searchQuery ? '没找到相关的对话，换个词试试' : '还没有对话，聊几句就会出现在这里'}
            </p>
          ) : (
            conversations.map((c) => {
              const current = c.id === activeId;
              const isEditing = editingId === c.id;
              const isConfirming = confirmDeleteId === c.id;
              return (
                <div
                  key={c.id}
                  className="group flex items-center gap-1 rounded-[12px] pr-1 transition-colors"
                  style={{
                    background: current ? 'var(--accent-soft)' : 'transparent',
                  }}
                >
                  {isEditing ? (
                    <form
                      className="flex flex-1 items-center gap-1 px-2 py-1"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void commitRename(c.id);
                      }}
                    >
                      <input
                        autoFocus
                        value={editTitle}
                        maxLength={64}
                        aria-label="新对话标题"
                        onChange={(e) => setEditTitle(e.target.value)}
                        onKeyDown={(e) => {
                          // 改名时按 Esc 只取消改名；不拦住的话会连整个历史抽屉一起关掉
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelRename(c.id);
                          }
                        }}
                        className="apple-input min-w-0 flex-1 px-2 py-1 text-[13px]"
                      />
                      <button
                        type="submit"
                        disabled={busyId === c.id}
                        aria-label="保存标题"
                        className="apple-btn-primary inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="取消重命名"
                        onClick={() => cancelRename(c.id)}
                        className="apple-btn-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-current={current ? 'true' : undefined}
                        onClick={() => onSelect(c.id)}
                        className="flex min-w-0 flex-1 items-center justify-between rounded-[12px] px-3 py-2 text-left text-[13px] transition-colors"
                        style={{
                          color: current ? 'var(--accent-text)' : 'var(--text-primary)',
                          fontWeight: current ? 600 : 400,
                        }}
                      >
                        <span className="truncate">{c.title || '未命名对话'}</span>
                      </button>
                      {(onRename || onDelete) && (
                        <div className="flex shrink-0 items-center gap-0.5 opacity-80 group-hover:opacity-100">
                          {isConfirming ? (
                            <button
                              type="button"
                              data-action={`confirm-delete-conv-${c.id}`}
                              disabled={busyId === c.id}
                              onClick={() => void commitDelete(c.id)}
                              className="rounded-[8px] px-2 py-1 text-[11px] font-medium"
                              // 当前对话那一行本来就有浅蓝底，再叠浅红会发脏、字也看不清，用实色底
                              style={{ background: 'var(--bg-card)', color: 'var(--danger)', boxShadow: 'var(--shadow-sm)' }}
                            >
                              确认删除
                            </button>
                          ) : (
                            <>
                              {onRename && (
                                <button
                                  type="button"
                                  data-action={`rename-conv-${c.id}`}
                                  aria-label={`重命名 ${c.title || '未命名对话'}`}
                                  title="重命名"
                                  onClick={() => {
                                    setConfirmDeleteId(null);
                                    setEditingId(c.id);
                                    setEditTitle(c.title || '');
                                  }}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-[8px] hover:bg-[var(--bg-subtle)]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                              )}
                              {onDelete && (
                                <button
                                  type="button"
                                  data-action={`delete-conv-${c.id}`}
                                  aria-label={`删除 ${c.title || '未命名对话'}`}
                                  title="删除对话"
                                  onClick={() => {
                                    setEditingId(null);
                                    setConfirmDeleteId(c.id);
                                  }}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-[8px] hover:bg-[var(--danger-soft)]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })
          )}
        </nav>
      </div>
    </ModalSheet>
  );
};
