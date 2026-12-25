import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
  AlertCircle,
  ArrowUp,
  Briefcase,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderOpen,
  HelpCircle,
  MessageSquarePlus,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { AppleSwitch, SegmentedControl, StatusDot } from './components/ApplePrimitives';
import { MarkdownView } from './components/MarkdownView';
import { readLocal, writeLocal } from './localPreferences';
import { approvalDetails, isOutsideFolder, visibleText } from './office/approvalDetails';
import { explainOfficeProblem, isCancelText } from './office/problemText';
import { QuickToolsPanel, type BinaryStatus } from './office/QuickToolsPanel';
import './styles/apple-ui.css';

/** 办公窗口就绪且当前会话为空时展示的快捷任务模板（仅填充输入框，不自动发送）。 */
export const OFFICE_QUICK_TEMPLATES = [
  {
    label: '整理杂乱文件',
    prompt: '请先列出这个文件夹里有哪些文件，给出一个分类整理的方案；等我确认后再移动或重命名。',
  },
  {
    label: '总结文档要点',
    prompt: '请看看这个文件夹里主要的文档和笔记，把要点整理成一份清楚的摘要。',
  },
  {
    label: '起草一篇文档',
    prompt: '请帮我在这个文件夹里起草一份条理清楚的文档（Markdown 格式），主题是：',
  },
  {
    label: '找出大文件',
    prompt: '请找出这个文件夹里最大的 15 个文件或子文件夹，并标出哪些可能是能清理的临时文件或缓存。',
  },
] as const;

type Trust = 'plan' | 'ask' | 'full';
type ApprovalAction = 'allow' | 'allow_session' | 'deny';

interface Session {
  id: string;
  title: string;
}

interface OfficeMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  tools: string[];
}

interface PermissionRequest {
  id: string;
  tool_name: string;
  description?: string;
  action?: string;
  path?: string;
  params?: unknown;
  danger?: string;
}

interface QuestionChoice {
  id: string;
  label: string;
  description?: string;
}

interface QuestionItem {
  id: string;
  type: string;
  question: string;
  description?: string;
  choices?: QuestionChoice[];
}

interface QuestionRequest {
  id: string;
  questions: QuestionItem[];
  confirm_title?: string;
  confirm_description?: string;
}

interface Answer {
  request_id: string;
  selected_ids?: string[];
  fill_in_text?: string;
  yes?: boolean;
}

export interface OfficeView {
  path: string | null;
  connected: boolean;
  sessions: Session[];
  session: string | null;
  messages: OfficeMessage[];
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  trust: Trust;
  ambientAllowed: boolean;
  busy: boolean;
  problem: string | null;
  revision: number;
  workspaceConfigWarning?: boolean;
}

export interface ProviderView {
  shared: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
}

const INITIAL_VIEW: OfficeView = {
  path: null,
  connected: false,
  sessions: [],
  session: null,
  messages: [],
  permissions: [],
  questions: [],
  trust: 'ask',
  ambientAllowed: false,
  busy: false,
  problem: null,
  revision: 0,
  workspaceConfigWarning: false,
};

const TRUST_DESCRIPTIONS: Record<Trust, string> = {
  plan: '只帮你看、出主意，不动文件夹里的任何文件。',
  ask: '改文件或运行命令之前，先弹出卡片问你。',
  full: '小黑会直接改文件、运行命令，不再先问你。只在你放心的文件夹里打开。',
};

/**
 * 把从聊天带进来的任务放进输入框：输入框空着就直接放；已经写了字就接在后面，
 * 不冲掉用户写的东西；同一段已经在里面了就不重复接。
 */
export function mergeOfficePrompt(existing: string, incoming: string): string {
  const add = incoming.trim();
  if (!add) return existing;
  if (!existing.trim()) return incoming;
  if (existing.includes(add)) return existing;
  return `${existing.trimEnd()}\n\n${incoming}`;
}

function draftKey(path: string | null, session: string | null): string {
  return 'xiaohei.office.draft.' + JSON.stringify([path, session]);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isVerboseProcessOutput(msg: OfficeMessage): boolean {
  if (msg.role === 'tool') return true;
  if (msg.role !== 'assistant' || !msg.text) return false;
  const trimmed = msg.text.trim();
  if (trimmed.startsWith('<file>') || trimmed.includes('\n<file>')) return true;
  const numberedLines = trimmed.match(/^\s*\d+\|/gm);
  return Boolean(numberedLines && numberedLines.length >= 6);
}

/* ------------------ 可折叠过程与工具输出卡片 ------------------ */

const CollapsibleToolOutput: React.FC<{ msg: OfficeMessage }> = ({ msg }) => {
  const [expanded, setExpanded] = useState(false);
  const raw = msg.text || '';
  const lines = raw.split(/\r?\n/);
  const preview =
    lines.find((line) => line.trim() && line.trim() !== '<file>' && !/^\s*\d+\|---$/.test(line))?.trim() ||
    (msg.tools.length ? msg.tools.join(' · ') : '处理过程');
  const titleLabel =
    msg.role === 'tool'
      ? `运行结果${msg.tools.length ? ` · ${msg.tools.join(' · ')}` : ''}`
      : '小黑读到的文件内容';

  return (
    <div
      data-ui="collapsible-tool-output"
      className="w-full min-w-0 max-w-full overflow-hidden rounded-[12px] border"
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--bg-subtle)',
      }}
    >
      <button
        type="button"
        data-action="toggle-tool-output"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors hover:opacity-90"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
        )}
        <Terminal className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent-text)' }} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2 text-[12px] font-medium">
            <span className="truncate">{titleLabel}</span>
            <span className="shrink-0 tabular-nums text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              {expanded ? '收起' : `展开（${lines.length} 行）`}
            </span>
          </div>
          {!expanded && (
            <p className="mt-0.5 truncate text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>
              {preview}
            </p>
          )}
        </div>
      </button>
      {expanded && (
        <div
          className="apple-scroll max-h-72 overflow-y-auto border-t px-3 py-2.5 text-[12px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
        >
          {raw ? (
            msg.role === 'tool' ? (
              <pre className="m-0 max-w-full overflow-x-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed">
                {raw}
              </pre>
            ) : (
              <MarkdownView content={raw} />
            )
          ) : null}
          {msg.tools.length > 0 && (
            <div className="xoffice-tools mt-2 flex flex-wrap gap-1.5">
              {msg.tools.map((tool, i) => (
                <span
                  key={`${msg.id}-t-${i}`}
                  className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-mono"
                  style={{ background: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
                >
                  <Terminal className="h-3 w-3 shrink-0" />
                  <span className="min-w-0 truncate" title={tool}>{tool}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/* ------------------ 高辨识度工具审批卡片 ------------------ */

const DIFF_TONE = { '+': 'var(--success)', '-': 'var(--danger)', ' ': 'var(--text-secondary)' } as const;

const ApprovalCard: React.FC<{
  request: PermissionRequest;
  folder: string | null;
  disabled: boolean;
  /** 刚处理完上一张：先锁一小会儿“允许”，免得连点落到下一张上 */
  settling: boolean;
  onApprove: (id: string, action: ApprovalAction) => void;
}> = ({ request, folder, disabled, settling, onApprove }) => {
  const step = useMemo(() => approvalDetails(request), [request]);
  /** 要动的东西不在选好的文件夹里 */
  const outside = isOutsideFolder(step.file ?? request.path, folder);
  /** 删文件、跑命令这类工具 */
  const isRiskyTool = /\b(bash|shell|exec|cmd|powershell|delete|remove|rm|unlink|rmdir)\b/i.test(
    `${request.tool_name || ''} ${request.action || ''}`
  );
  /** 工具本身危险，或后端给了风险提示：都要展开详情、每次单独确认 */
  const hasDanger = Boolean(request.danger?.trim()) || isRiskyTool || outside;
  const structured = Boolean(step.command || step.url || step.diff);
  const [showParams, setShowParams] = useState(hasDanger && !structured);
  const titleId = `approval-${request.id}`;
  const title = step.kind
    ? step.file
      ? `${step.kind}：${step.file.split(/[\\/]/).pop()}`
      : step.kind
    : request.description || request.tool_name || '小黑想做的一步';
  const details = [
    // 认得出是哪类操作时标题已经说了，不再把英文工具名摆出来
    request.tool_name && !step.kind ? `工具：${request.tool_name}` : '',
    request.action && !step.kind ? `操作：${request.action}` : '',
    step.file || request.path ? `路径：${visibleText(step.file ?? request.path ?? '')}` : '',
    request.danger ? `提示：${request.danger}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <article
      tabIndex={-1}
      aria-labelledby={titleId}
      className="xoffice-review-card apple-animate-sheet flex min-w-0 max-w-full flex-col gap-2.5 overflow-hidden rounded-[16px] border p-3.5"
      style={{
        background: 'var(--bg-surface)',
        borderColor: hasDanger ? 'var(--danger)' : 'var(--warning)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <div
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
          style={{
            background: hasDanger ? 'var(--danger-soft)' : 'var(--warning-soft)',
            color: hasDanger ? 'var(--danger)' : 'var(--warning)',
          }}
        >
          <ShieldAlert className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-semibold" style={{ color: hasDanger ? 'var(--danger)' : 'var(--warning)' }}>
            小黑想做这一步，要你点头
          </div>
          <strong id={titleId} className="mt-0.5 block break-words [overflow-wrap:anywhere] text-[13px] font-semibold leading-snug">
            {title}
          </strong>
          {step.note && (
            <p className="mt-0.5 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--text-secondary)' }}>
              {step.note}
            </p>
          )}
        </div>
      </div>

      {outside && (
        <p data-ui="outside-folder" className="text-[12px] font-semibold" style={{ color: 'var(--danger)' }}>
          注意：这个位置不在你选的文件夹里面。
        </p>
      )}

      {(step.command || step.url) && (
        <pre
          data-ui="approval-command"
          className="apple-scroll m-0 max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-all rounded-[12px] border px-3 py-2 text-[12px] font-mono leading-relaxed"
          style={{ background: 'var(--code-bg)', borderColor: 'var(--border-subtle)' }}
        >
          {step.command ?? step.url}
        </pre>
      )}

      {step.diff && (
        <div
          data-ui="approval-diff"
          role="group"
          aria-label="会改成什么样"
          tabIndex={0}
          className="apple-scroll max-h-48 max-w-full overflow-auto rounded-[12px] border py-1.5 text-[12px] font-mono leading-relaxed"
          style={{ background: 'var(--code-bg)', borderColor: 'var(--border-subtle)' }}
        >
          {step.diff.map((line, i) => (
            <div key={i} className="whitespace-pre-wrap break-all px-3" style={{ color: DIFF_TONE[line.sign] }}>
              {line.sign} {line.text}
            </div>
          ))}
          {step.hiddenLines > 0 && (
            <div className="px-3 pt-1" style={{ color: 'var(--text-tertiary)' }}>
              还有 {step.hiddenLines} 行没显示{step.shortened ? '。' : '，点「查看详细内容」能看到全部。'}
            </div>
          )}
        </div>
      )}

      {step.shortened && (
        <p data-ui="shortened-note" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
          内容很长，这里只显示了一部分。
        </p>
      )}

      {details && (
        <pre
          className="apple-scroll max-w-full overflow-x-auto whitespace-pre-wrap break-all rounded-[12px] border px-3 py-2 text-[12px] font-mono leading-relaxed"
          style={{
            background: 'var(--bg-canvas)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
            margin: 0,
          }}
        >
          {details}
        </pre>
      )}

      {request.params != null && (
        <div className="min-w-0 max-w-full overflow-hidden rounded-[12px] border" style={{ borderColor: 'var(--border-subtle)' }}>
          <button
            type="button"
            aria-expanded={showParams}
            onClick={() => setShowParams((v) => !v)}
            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            {showParams ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>查看详细内容</span>
          </button>
          {showParams && (
            <pre
              className="apple-scroll max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-all border-t px-3 py-2 text-[12px] font-mono"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--code-bg)',
                margin: 0,
              }}
            >
              {JSON.stringify(request.params, null, 2)}
            </pre>
          )}
        </div>
      )}

      <div className="xoffice-actions flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          disabled={disabled || settling}
          onClick={(e) => {
            // 双击的第二下不算：第一下已经处理了上一张，这一下会落到用户还没看的这张上
            if (e.detail > 1) return;
            onApprove(request.id, 'allow');
          }}
          className="apple-btn-primary inline-flex items-center gap-1.5 rounded-[12px] px-3 py-1.5 text-[13px] font-medium"
        >
          <Check className="h-3.5 w-3.5" />
          <span>允许</span>
        </button>
        <button
          type="button"
          // 后端标了风险提示的也算高危：和删文件、跑命令一样，不能一次放行整个对话
          disabled={disabled || settling || hasDanger}
          title={hasDanger ? '这一步有风险，每次都要你单独确认' : undefined}
          onClick={(e) => {
            if (e.detail > 1) return;
            onApprove(request.id, 'allow_session');
          }}
          className="apple-btn-secondary rounded-[12px] px-3 py-1.5 text-[13px] font-medium disabled:opacity-40"
        >
          这次对话里都允许
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onApprove(request.id, 'deny')}
          className="ml-auto rounded-[12px] px-3 py-1.5 text-[13px] font-medium disabled:opacity-45"
          style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          拒绝
        </button>
      </div>
      {hasDanger && (
        <p data-ui="danger-note" className="text-[11px]" style={{ color: 'var(--danger)' }}>
          {isRiskyTool
            ? '删除文件或运行命令这类操作，每次都要你单独点“允许”。'
            : '这一步有风险，每次都要你单独点“允许”。'}
        </p>
      )}
    </article>
  );
};

/* ------------------ 高辨识度问题回答卡片 ------------------ */

const QuestionCard: React.FC<{
  question: QuestionRequest;
  disabled: boolean;
  onSubmit: (id: string, responses: Answer[] | null) => void;
}> = ({ question, disabled, onSubmit }) => {
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [textMap, setTextMap] = useState<Record<string, string>>({});

  const toggleChoice = (itemId: string, choiceId: string, multi: boolean) => {
    setSelectedMap((prev) => {
      const curr = prev[itemId] ?? [];
      if (!multi) {
        return { ...prev, [itemId]: [choiceId] };
      }
      return {
        ...prev,
        [itemId]: curr.includes(choiceId)
          ? curr.filter((x) => x !== choiceId)
          : [...curr, choiceId],
      };
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const responses: Answer[] = question.questions.map((item) => {
      if (item.type === 'yes_no') {
        const picked = selectedMap[item.id]?.[0];
        return { request_id: item.id, yes: picked === 'yes' };
      }
      if (item.type === 'single_choice' || item.type === 'multi_choice') {
        return { request_id: item.id, selected_ids: selectedMap[item.id] ?? [] };
      }
      return { request_id: item.id, fill_in_text: textMap[item.id] ?? '' };
    });
    onSubmit(question.id, responses);
  };

  return (
    <form
      onSubmit={handleSubmit}
      tabIndex={-1}
      aria-label={question.confirm_title || '小黑需要你补充信息'}
      className="xoffice-review-card apple-animate-sheet flex min-w-0 max-w-full flex-col gap-3 overflow-hidden rounded-[16px] border p-3.5"
      style={{
        background: 'var(--bg-surface)',
        borderColor: 'var(--accent)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <div
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
          style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
        >
          <HelpCircle className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <strong className="block break-words [overflow-wrap:anywhere] text-[14px] font-semibold">
            {question.confirm_title || '小黑需要你补充信息'}
          </strong>
          {question.confirm_description && (
            <p className="mt-0.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
              {question.confirm_description}
            </p>
          )}
        </div>
      </div>

      {question.questions.map((item, idx) => {
        const groupName = `${question.id}-${idx}`;
        const isChoice =
          item.type === 'yes_no' || item.type === 'single_choice' || item.type === 'multi_choice';
        const choices: QuestionChoice[] =
          item.type === 'yes_no'
            ? [
                { id: 'yes', label: '是' },
                { id: 'no', label: '否' },
              ]
            : item.choices ?? [];

        return (
          <fieldset
            key={item.id}
            className="apple-card flex flex-col gap-2 p-3"
          >
            <legend className="max-w-full px-1 text-[13px] font-medium [overflow-wrap:anywhere]">{item.question}</legend>
            {item.description && (
              <p className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {item.description}
              </p>
            )}
            {isChoice ? (
              <div className="flex flex-col gap-1.5">
                {choices.map((choice) => {
                  const multi = item.type === 'multi_choice';
                  const checked = (selectedMap[item.id] ?? []).includes(choice.id);
                  return (
                    <label
                      key={choice.id}
                      className="flex cursor-pointer items-center gap-2 rounded-[8px] border px-2.5 py-1.5 text-[13px]"
                      style={{
                        borderColor: checked ? 'var(--accent)' : 'var(--border-subtle)',
                        background: checked ? 'var(--accent-soft)' : 'var(--bg-surface)',
                      }}
                    >
                      <input
                        type={multi ? 'checkbox' : 'radio'}
                        name={groupName}
                        value={choice.id}
                        required={!multi}
                        checked={checked}
                        onChange={() => toggleChoice(item.id, choice.id, multi)}
                        className="shrink-0 accent-[var(--accent)]"
                      />
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {choice.label}
                        {choice.description && (
                          <span className="block text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                            {choice.description}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <textarea
                aria-label={item.question}
                rows={2}
                required
                value={textMap[item.id] ?? ''}
                onChange={(e) => setTextMap((prev) => ({ ...prev, [item.id]: e.target.value }))}
                className="apple-input resize-none px-2.5 py-2 text-[13px]"
              />
            )}
          </fieldset>
        );
      })}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSubmit(question.id, null)}
          className="apple-btn-secondary rounded-[12px] px-3 py-1.5 text-[13px] font-medium"
        >
          先不回答
        </button>
        <button
          type="submit"
          disabled={disabled}
          className="apple-btn-primary rounded-[12px] px-3.5 py-1.5 text-[13px] font-medium"
        >
          提交回答
        </button>
      </div>
    </form>
  );
};

/** 后端 office.rs 的 send() 收的单条任务上限：80 000 字节（UTF-8），不是字数。 */
export const OFFICE_PROMPT_MAX_BYTES = 80_000;

/** 按 UTF-8 算一段文字有多少字节；一个汉字通常占 3 个字节。 */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 任务写太长时，发送前就用大白话告诉用户；没超就返回 null。 */
export function officePromptTooLongHint(text: string): string | null {
  // 每个字最多 3 个字节（emoji 这类 4 字节的算两个字），字数乘 3 都没超就不用细算
  if (text.length * 3 <= OFFICE_PROMPT_MAX_BYTES) return null;
  const bytes = utf8ByteLength(text);
  if (bytes <= OFFICE_PROMPT_MAX_BYTES) return null;
  const over = Math.max(1, Math.ceil((bytes - OFFICE_PROMPT_MAX_BYTES) / 1000));
  return `写得太长了，小黑一次最多收 80 KB（大约 2.6 万个汉字），现在多了约 ${over} KB。删掉一些，或者分几次发吧。`;
}

/* ------------------ 主办公窗口组件 ------------------ */

const OfficeWindowApp: React.FC<{
  registerCleanup: (fn: () => void) => void;
}> = ({ registerCleanup }) => {
  const [view, setView] = useState<OfficeView>(INITIAL_VIEW);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** 用户点了“关掉”的那条后台问题；后台换了一条新问题会重新显示 */
  const [dismissedViewProblem, setDismissedViewProblem] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  /** 选「不用问我」前先让用户看清楚、再点一次确认；记下是哪个文件夹，换了文件夹就不算数 */
  const [confirmFullTrustFor, setConfirmFullTrustFor] = useState<string | null>(null);

  // 模型配置面板状态
  const [provider, setProvider] = useState<ProviderView>({
    shared: true,
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    hasKey: false,
  });
  const [modelOpen, setModelOpen] = useState(false);
  const [sourceShared, setSourceShared] = useState(true);
  const [endpointInput, setEndpointInput] = useState('https://api.deepseek.com/v1');
  const [modelInput, setModelInput] = useState('deepseek-flash');
  const [keyInput, setKeyInput] = useState('');
  const [providerNotice, setProviderNotice] = useState('');
  const [binaryStatus, setBinaryStatus] = useState<BinaryStatus | null>(null);

  /** 选了但没连上的文件夹：后台只记连上过的，这里不留着的话，填好 API Key 回来还得重选一遍 */
  const [failedFolder, setFailedFolder] = useState<string | null>(null);
  /** 刚点过审批，短时间内不接“允许” */
  const [settling, setSettling] = useState(false);
  /** 点过、后台也收下了的卡片：等推送来之前先收起来，免得再点一次报“已经确认过了” */
  const [handledIds, setHandledIds] = useState<ReadonlySet<string>>(() => new Set());
  /** 按了 Enter 却发不出去时说一句为什么 */
  const [sendHint, setSendHint] = useState('');
  /** 点了停止很久还没停下来 */
  const [stopStuck, setStopStuck] = useState(false);
  /** 灰字说明，不是出错 */
  const [notice, setNotice] = useState('');

  const closedRef = useRef(false);
  const failedFolderRef = useRef<string | null>(null);
  /** 最近交出去、还没做完的那句话。没做成时放回输入框，不用重新打一遍 */
  const sentRef = useRef<{ path: string | null; text: string; failed: boolean } | null>(null);
  /** 模型设置出过问题或在聊天窗口改过：办公那边还拿着旧的，下次发送前先换上新的 */
  const staleProviderRef = useRef(false);
  const providerRef = useRef<ProviderView | null>(null);
  const deniedRef = useRef<'deny' | 'skip' | null>(null);
  const stopTimerRef = useRef(0);
  /** 上一次看到的“有没有 API Key”，用来发现用户刚在聊天窗口填好 */
  const hasKeyRef = useRef(false);
  /** 整理文件的组件装好了没有（没查到时当作装好了，和打开窗口时的判断一致） */
  const binReadyRef = useRef(true);
  const pendingRef = useRef(false);
  const viewRef = useRef<OfficeView>(INITIAL_VIEW);
  const promptRef = useRef('');
  /** 从聊天带进来、还没记进某个对话草稿的任务 */
  const pendingPrefillRef = useRef('');
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const lastSessionRef = useRef<string | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const reviewRef = useRef<HTMLElement>(null);

  pendingRef.current = pending;
  promptRef.current = prompt;

  const storeDraftFor = useCallback((path: string | null, session: string | null, text: string) => {
    if (!path || !session) return;
    writeLocal(draftKey(path, session), text || null);
  }, []);

  const applyView = useCallback(
    (incoming: OfficeView, pushed = false) => {
      if (closedRef.current) return;
      const cur = viewRef.current;
      // 推送每条都有自己的编号：不比手上的新，就是迟到的（比如刚切了对话，旧对话的推送才到）
      if (pushed && incoming.revision <= cur.revision) return;
      // 用户自己点的停止，不当成出错
      const next =
        incoming.problem && isCancelText(incoming.problem) ? { ...incoming, problem: null } : incoming;
      if (cur.path === next.path && cur.connected === next.connected && next.revision < cur.revision) {
        return;
      }
      if (cur.path !== next.path) {
        // 换了文件夹，没回答的「不用问我」确认就作废：切回原来的文件夹时不该又自己弹出来
        setConfirmFullTrustFor(null);
      }
      if (cur.path !== next.path || cur.session !== next.session) {
        storeDraftFor(cur.path, cur.session, promptRef.current);
        let restored = next.path && next.session ? readLocal(draftKey(next.path, next.session)) || '' : '';
        // 同一个文件夹里，对话还没建好或正在重连：写了一半的字先留着，等对话有了再并进去
        if (cur.path === next.path) {
          if (!next.session) restored = promptRef.current;
          else if (!cur.session) restored = mergeOfficePrompt(restored, promptRef.current);
        }
        // 窗口刚打开时从聊天带进来的任务还没落到哪个对话里：以前这里读出空草稿把它冲掉了
        const prefill = pendingPrefillRef.current;
        if (prefill) {
          restored = mergeOfficePrompt(restored, prefill);
          if (next.path && next.session) {
            storeDraftFor(next.path, next.session, restored);
            pendingPrefillRef.current = '';
          }
        }
        promptRef.current = restored;
        setPrompt(restored);
      }
      if (cur.busy && !next.busy) {
        window.clearTimeout(stopTimerRef.current);
        setStopStuck(false);
        setSendHint('');
        const sent = sentRef.current;
        const sameTask = sent && sent.path === next.path;
        if (next.problem && sameTask) {
          sent.failed = true;
          if (!promptRef.current.trim()) {
            promptRef.current = sent.text;
            setPrompt(sent.text);
            storeDraftFor(next.path, next.session, sent.text);
          }
        } else {
          sentRef.current = null;
        }
        if (next.problem) {
          const { kind } = explainOfficeProblem(next.problem);
          if (kind === 'key' || kind === 'model') staleProviderRef.current = true;
        } else if (deniedRef.current && next.messages[next.messages.length - 1]?.role !== 'assistant') {
          setNotice(
            deniedRef.current === 'skip'
              ? '这个问题你先没回答，小黑就停在这里了。想接着做，直接告诉她怎么办。'
              : '你拒绝了这一步，小黑就停在这里了。想换个做法，直接告诉她。',
          );
        }
        deniedRef.current = null;
      } else if (!cur.busy && next.busy) {
        deniedRef.current = null;
        setNotice('');
      }
      viewRef.current = next;
      setView(next);
    },
    [storeDraftFor]
  );

  const applyProvider = useCallback((profile: ProviderView) => {
    hasKeyRef.current = profile.hasKey;
    providerRef.current = profile;
    setProvider(profile);
    setSourceShared(profile.shared);
    setEndpointInput(profile.baseUrl);
    setModelInput(profile.model);
    if (!profile.hasKey) {
      setModelOpen(true);
    }
  }, []);

  const runOperation = useCallback(async (op: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setProblem(null);
    try {
      await op();
    } catch (err) {
      setProblem(formatError(err));
    } finally {
      if (!closedRef.current) {
        pendingRef.current = false;
        setPending(false);
      }
    }
  }, []);

  const connectPath = useCallback(
    async (path: string) => {
      try {
        const latest = await invoke<OfficeView>('office_connect', { path });
        failedFolderRef.current = null;
        setFailedFolder(null);
        applyView(latest);
      } catch (err) {
        failedFolderRef.current = path;
        setFailedFolder(path);
        // 换文件夹换到一半失败时，原来那个已经断开了，照实显示，别还写着“可以开始了”
        const latest = await invoke<OfficeView>('office_status').catch(() => null);
        if (latest && typeof latest === 'object' && 'revision' in latest) applyView(latest);
        throw err;
      }
    },
    [applyView]
  );

  /** 整理文件那边启动时就拿定了 API Key 和模型。重存一次设置让它停下，再连上，新的才会生效。 */
  const reconnectWithFreshProvider = useCallback(
    async (path: string) => {
      const profile = providerRef.current ?? (await invoke<ProviderView>('office_get_provider'));
      await invoke<ProviderView>('office_save_provider', {
        shared: profile.shared,
        baseUrl: profile.baseUrl,
        model: profile.model,
        key: null,
      });
      await connectPath(path);
      staleProviderRef.current = false;
    },
    [connectPath]
  );

  useEffect(() => {
    registerCleanup(() => {
      closedRef.current = true;
      window.clearTimeout(stopTimerRef.current);
    });
  }, [registerCleanup]);

  useEffect(() => {
    let active = true;
    let stopUpdate: UnlistenFn | undefined;
    let stopPrefill: UnlistenFn | undefined;

    const initialPrefill = readLocal('xiaohei.office.prefill');
    if (initialPrefill?.trim()) {
      writeLocal('xiaohei.office.prefill', null);
      pendingPrefillRef.current = initialPrefill;
      promptRef.current = initialPrefill;
      setPrompt(initialPrefill);
    }

    const refreshOnFocus = () => {
      if (pendingRef.current || closedRef.current) return;
      void Promise.all([
        invoke<ProviderView>('office_get_provider').catch(() => undefined),
        invoke<OfficeView>('office_status').catch(() => undefined),
      ]).then(([latestProvider, latestView]) => {
        if (!active || closedRef.current || pendingRef.current) return;
        const keyJustAdded = Boolean(latestProvider?.hasKey) && !hasKeyRef.current;
        if (latestProvider) {
          const old = providerRef.current;
          if (old && (old.model !== latestProvider.model || old.baseUrl !== latestProvider.baseUrl)) {
            staleProviderRef.current = true;
          }
          hasKeyRef.current = latestProvider.hasKey;
          providerRef.current = latestProvider;
          setProvider(latestProvider);
        }
        if (latestView) applyView(latestView);
        // 刚去聊天窗口填好 API Key 回来：收掉“还没填 API Key”的旧提示，
        // 选好的文件夹也像刚打开窗口时那样自己连上，不用再去找「重新连接」
        if (keyJustAdded) {
          setProblem((old) => (problemNeedsKey(old) ? null : old));
          const path = failedFolderRef.current ?? latestView?.path;
          if (path && !latestView?.connected && binReadyRef.current) {
            void runOperation(() => connectPath(path));
          }
        }
      });
    };

    window.addEventListener('focus', refreshOnFocus);

    void runOperation(async () => {
      const [unlistenUpdate, unlistenPrefill] = await Promise.all([
        listen<OfficeView>('office-update', ({ payload }) => {
          if (active && !closedRef.current) applyView(payload, true);
        }),
        listen<{ prompt?: string }>('evt_office_prefill', ({ payload }) => {
          if (active && !closedRef.current && payload?.prompt?.trim()) {
            // 已经收到了，留在存储里的那份要删掉，不然下次打开窗口又冒出来一遍
            writeLocal('xiaohei.office.prefill', null);
            // 窗口开着时又带进来一条：接在已写的字后面，并记进当前对话的草稿
            const text = mergeOfficePrompt(promptRef.current, payload.prompt);
            promptRef.current = text;
            setPrompt(text);
            const cur = viewRef.current;
            if (cur.path && cur.session) storeDraftFor(cur.path, cur.session, text);
            else pendingPrefillRef.current = mergeOfficePrompt(pendingPrefillRef.current, payload.prompt);
          }
        }),
      ]);
      if (!active || closedRef.current) {
        unlistenUpdate();
        unlistenPrefill();
        return;
      }
      stopUpdate = unlistenUpdate;
      stopPrefill = unlistenPrefill;
      const [profile, latest, bin] = await Promise.all([
        invoke<ProviderView>('office_get_provider'),
        invoke<OfficeView>('office_status'),
        invoke<BinaryStatus>('office_check_binary_status').catch(() => null),
      ]);
      if (!active || closedRef.current) return;
      if (bin && typeof bin === 'object' && 'ready' in bin) {
        setBinaryStatus(bin);
        binReadyRef.current = Boolean(bin.ready);
      }
      applyProvider(profile);
      applyView(latest);
      if (profile.hasKey && latest.path && !latest.connected && (!bin || bin.ready)) {
        await connectPath(latest.path);
      }
    });

    return () => {
      active = false;
      closedRef.current = true;
      window.removeEventListener('focus', refreshOnFocus);
      stopUpdate?.();
      stopPrefill?.();
    };
  }, [applyProvider, applyView, connectPath, runOperation]);

  useEffect(() => {
    const el = historyRef.current;
    if (!el) return;
    const sessionSwitched = lastSessionRef.current !== view.session;
    lastSessionRef.current = view.session;
    const nearBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 60;
    if (sessionSwitched || nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [view.messages, view.session]);

  const permissions = view.permissions.filter((req) => !handledIds.has(req.id));
  const questions = view.questions.filter((q) => !handledIds.has(q.id));
  const reviewCount = permissions.length + questions.length;
  const working = view.busy || reviewCount > 0;
  const blocked = pending || working;
  // 只要已连接目录，即使暂未显式切换会话也可直接输入（发送时后端会自动补建默认会话）
  const promptDisabled = !view.connected;
  const promptTooLong = useMemo(() => officePromptTooLongHint(prompt), [prompt]);
  const sendDisabled = blocked || promptDisabled || !prompt.trim() || promptTooLong !== null;

  const statusText =
    reviewCount > 0
      ? '等待确认'
      : view.busy && !view.connected
        ? '断开了，正在重连'
        : view.busy
        ? '小黑正在处理'
        : pending
          ? '正在处理'
          : view.connected
            ? '可以开始了'
            : '离线小工具可用';
  const statusTone =
    reviewCount > 0
      ? 'warning'
      : view.busy
        ? 'success'
        : view.connected
          ? 'success'
          : 'neutral';
  const rawProblem =
    problem ?? (view.problem && view.problem !== dismissedViewProblem ? view.problem : null);
  const problemInfo = useMemo(
    () => (rawProblem ? explainOfficeProblem(rawProblem, provider.shared) : null),
    [rawProblem, provider.shared]
  );
  const displayedProblem = problemInfo?.text ?? null;
  const problemOpensSettings =
    problemNeedsKey(displayedProblem) || (problemInfo?.detail != null && ['key', 'model'].includes(problemInfo.kind));
  // 后台问题消失过一次，下次同样的问题再出现时要重新提示
  useEffect(() => {
    if (!view.problem) setDismissedViewProblem(null);
  }, [view.problem]);

  const handleSaveProvider = (e: React.FormEvent) => {
    e.preventDefault();
    // 上一次“测试连接”的结果说的是旧设置，保存时先清掉
    setProviderNotice('');
    void runOperation(async () => {
      const nextProfile = await invoke<ProviderView>('office_save_provider', {
        shared: sourceShared,
        baseUrl: endpointInput,
        model: modelInput.trim(),
        key: keyInput || null,
      });
      setKeyInput('');
      applyProvider(nextProfile);
      const latest = await invoke<OfficeView>('office_status');
      applyView(latest);
      const path = failedFolderRef.current ?? latest.path;
      if (nextProfile.hasKey && path && !latest.connected) {
        await connectPath(path);
      }
      staleProviderRef.current = false;
    });
  };

  /**
   * 处理完一张卡片：焦点还在卡片区里的话，移到下一张卡片本身（不是它的“允许”按钮，
   * 免得按住 Enter 一路放行）；都处理完了就回到输入框。
   */
  const settleReview = (id: string) => {
    setHandledIds((prev) => new Set(prev).add(id));
    setSettling(true);
    window.setTimeout(() => {
      if (!closedRef.current) setSettling(false);
    }, 450);
    window.requestAnimationFrame(() => {
      if (closedRef.current) return;
      const active = document.activeElement;
      if (active && active !== document.body && !reviewRef.current?.contains(active)) return;
      const next = reviewRef.current?.querySelector<HTMLElement>('.xoffice-review-card');
      (next ?? promptInputRef.current)?.focus();
    });
  };

  const respondReview = (id: string, op: () => Promise<unknown>) => {
    void runOperation(async () => {
      try {
        await op();
      } catch (err) {
        // 点慢了一步，那边已经收到过了：不算出错，收起来就好
        if (!/已经(确认|回答)过了/.test(formatError(err))) throw err;
      }
      settleReview(id);
    });
  };

  const handleSubmitPrompt = (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = prompt;
    if (!text.trim() || sendDisabled) return;
    setSendHint('');
    void runOperation(async () => {
      const path = viewRef.current.path;
      if (staleProviderRef.current && path) await reconnectWithFreshProvider(path);
      const sent = { path, text, failed: false };
      sentRef.current = sent;
      await invoke('office_send', { text });
      // 失败的消息有时比“已收到”先到：那就把原话留在输入框里
      if (promptRef.current === text && !sent.failed) {
        promptRef.current = '';
        setPrompt('');
        storeDraftFor(viewRef.current.path, viewRef.current.session, '');
      }
    });
  };

  return (
    <div className="apple-window xoffice flex h-screen flex-col overflow-hidden">
      {/* -------- 顶部磨砂顶栏 -------- */}
      <header
        className="apple-frosted xoffice-header flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-[8px]"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent-text)' }}
          >
            <Briefcase className="h-4 w-4" />
          </div>
          <h1 className="text-[14px] font-semibold tracking-[-0.01em]">整理文件</h1>
          <span
            role="status"
            className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-surface)',
              color: 'var(--text-secondary)',
            }}
          >
            <StatusDot tone={statusTone} pulse={view.busy || reviewCount > 0} />
            <span>{statusText}</span>
          </span>
        </div>

        {reviewCount > 0 && (
          <button
            type="button"
            onClick={() => {
              // 系统设了“减少动画”就直接跳过去，不滑动
              const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
              reviewRef.current?.scrollIntoView({ block: 'nearest', behavior: still ? 'auto' : 'smooth' });
              // 停在卡片上而不是“允许”按钮上：按着 Enter 过来时不会顺手放行
              reviewRef.current?.querySelector<HTMLElement>('.xoffice-review-card')?.focus();
            }}
            className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold"
            style={{ background: 'var(--warning-soft)', color: 'var(--warning)' }}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            <span>{`待处理 ${reviewCount}`}</span>
          </button>
        )}
      </header>

      {/* -------- 双栏主体 -------- */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
        {/*
          ---- 左侧边栏 ----
          窗口最窄能缩到 720px，断点要比它小，否则左栏会叠到上面、把右边的对话区整个挤出窗口。
          系统文字放大后更窄时才上下排，这时左栏最多占一小半，自己滚动。
        */}
        <aside
          className="apple-scroll xoffice-sidebar flex max-h-[42%] shrink-0 flex-col gap-3.5 overflow-y-auto border-b p-3.5 sm:max-h-none sm:w-[260px] sm:border-r sm:border-b-0 md:w-[276px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
        >
          {/* 工作目录 */}
          <section
            className="shrink-0 rounded-[12px] border p-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
          >
            <h2 className="text-[12px] font-semibold uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>
              文件夹
            </h2>
            <div
              title={view.path || ''}
              className="xoffice-path mt-1.5 truncate rounded-[8px] px-2.5 py-1.5 text-[12px] font-mono"
              style={{ background: 'var(--bg-canvas)', color: view.path ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
            >
              {view.path || '还没选文件夹'}
            </div>
            <div className="xoffice-actions mt-2.5 flex gap-2">
              <button
                type="button"
                disabled={blocked}
                onClick={() => {
                  void runOperation(async () => {
                    const folder = await invoke<string | null>('office_pick_folder');
                    if (folder) await connectPath(folder);
                  });
                }}
                className="apple-btn-secondary inline-flex flex-1 items-center justify-center gap-1.5 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>选文件夹</span>
              </button>
              {!view.connected && view.path && (
                <button
                  type="button"
                  disabled={blocked}
                  onClick={() => {
                    if (view.path) void runOperation(() => connectPath(view.path!));
                  }}
                  className="apple-btn-primary inline-flex items-center gap-1 rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>重新连接</span>
                </button>
              )}
            </div>
            {failedFolder && failedFolder !== view.path && (
              <div data-ui="failed-folder" className="mt-2 flex items-center gap-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                <span className="min-w-0 flex-1 truncate" title={failedFolder}>
                  还没连上：{failedFolder}
                </span>
                <button
                  type="button"
                  data-action="retry-folder"
                  disabled={blocked}
                  onClick={() => void runOperation(() => connectPath(failedFolder))}
                  className="shrink-0 font-medium hover:underline disabled:opacity-45"
                  style={{ color: 'var(--accent-text)' }}
                >
                  再连一次
                </button>
              </div>
            )}
          </section>

          {/* 信任档位 */}
          <section
            className="shrink-0 rounded-[12px] border p-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold">小黑动手前要不要问你</span>
            </div>
            <SegmentedControl
              ariaLabel="小黑动手前要不要问你"
              dataPrefix="trust"
              disabled={pending || !view.connected}
              value={view.trust}
              onChange={(nextTrust) => {
                if (nextTrust === view.trust) {
                  setConfirmFullTrustFor(null);
                  return;
                }
                // 「不用问我」会让小黑直接改文件，先确认一次；取消就保持原来的档位
                if (nextTrust === 'full') {
                  setConfirmFullTrustFor(view.path);
                  return;
                }
                setConfirmFullTrustFor(null);
                void runOperation(async () => {
                  applyView(await invoke<OfficeView>('office_set_trust', { trust: nextTrust }));
                });
              }}
              options={[
                // 正做着事时也能换「先问我」和「不用问我」：嫌一步步点太烦，不用先等它做完
                { value: 'plan', label: '只出主意', disabled: working && view.trust !== 'plan' },
                { value: 'ask', label: '先问我', disabled: working && view.trust === 'plan' },
                { value: 'full', label: '不用问我', disabled: working && view.trust === 'plan' },
              ]}
            />
            {confirmFullTrustFor !== null && confirmFullTrustFor === view.path && view.trust !== 'full' && view.connected ? (
              <div
                role="alertdialog"
                aria-label="确认改成不用问我"
                data-ui="full-trust-confirm"
                className="mt-2 rounded-[8px] border px-2.5 py-2 text-[12px] leading-snug"
                style={{ borderColor: 'var(--danger)', background: 'var(--bg-surface)', color: 'var(--text-primary)' }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setConfirmFullTrustFor(null);
                  }
                }}
              >
                <p className="font-semibold" style={{ color: 'var(--danger)' }}>
                  确定改成「不用问我」吗？
                </p>
                <p className="mt-1">
                  改了以后，小黑会直接新建、修改、删除文件，还可能运行一些命令，动手前不再先问你。这个文件夹外面的文件也拦不住。改错了不一定能撤回，只在你放心的时候这样用。
                </p>
                <p className="mt-1">
                  {permissions.length > 0 ? '现在等你点头的这一步也会直接做。' : ''}
                  这个文件夹以后都会这样，关掉小黑再打开也一样，想改随时能改回来。
                </p>
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    data-action="cancel-full-trust"
                    autoFocus
                    onClick={() => setConfirmFullTrustFor(null)}
                    className="apple-btn-secondary rounded-[8px] px-2.5 py-1 text-[12px] font-medium"
                  >
                    算了，不改
                  </button>
                  <button
                    type="button"
                    data-action="confirm-full-trust"
                    disabled={pending || (working && view.trust === 'plan')}
                    onClick={() => {
                      setConfirmFullTrustFor(null);
                      void runOperation(async () => {
                        applyView(await invoke<OfficeView>('office_set_trust', { trust: 'full' }));
                      });
                    }}
                    className="rounded-[8px] px-2.5 py-1 text-[12px] font-semibold disabled:opacity-50"
                    style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                  >
                    确定，不用问我
                  </button>
                </div>
              </div>
            ) : (
              <p className="mt-2 text-[12px] leading-snug" style={{ color: view.trust === 'full' ? 'var(--danger)' : 'var(--text-secondary)' }}>
                {TRUST_DESCRIPTIONS[view.trust]}
              </p>
            )}
            {/* 没连上时三个档都是灰的，告诉用户为什么点不了 */}
            {!view.connected && (
              <p data-ui="trust-locked-hint" className="mt-1 text-[11px] leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                {view.path ? '连上这个文件夹以后才能改。' : '先选好文件夹，连上以后才能改。'}
              </p>
            )}
            {view.trust === 'full' && (
              <div
                data-ui="full-trust-warning"
                className="mt-2 rounded-[8px] border px-2 py-1.5 text-[11px] font-medium"
                style={{
                  borderColor: 'var(--danger)',
                  background: 'var(--danger-soft)',
                  color: 'var(--danger)',
                }}
              >
                已选「不用问我」：小黑会直接改这个文件夹里的文件，外面的也拦不住。
              </div>
            )}
          </section>

          {view.workspaceConfigWarning && (
            <div
              data-ui="workspace-config-warning"
              className="shrink-0 rounded-[12px] border px-3 py-2 text-[12px] leading-snug"
              style={{
                borderColor: 'var(--warning)',
                background: 'var(--warning-soft)',
                color: 'var(--text-primary)',
              }}
            >
              ⚠️ 这个文件夹里有 <code className="font-mono">.crush.json</code> 或{' '}
              <code className="font-mono">.crushrc</code> 这类设置文件（能改变小黑在这里的做法），确认是你信得过的文件夹，再允许她动手。
            </div>
          )}

          <QuickToolsPanel workspacePath={view.path} binaryStatus={binaryStatus} />

          {/* 聊天转交开关 */}
          <div className="shrink-0">
            <AppleSwitch
              label="聊天里交代的事也交到这里"
              description="在聊天里让小黑整理文件时，她会在这个文件夹里做"
              checked={view.ambientAllowed}
              disabled={pending || !view.connected}
              dataField="office-ambient"
              onChange={(allowed) => {
                void runOperation(async () => {
                  applyView(await invoke<OfficeView>('office_set_ambient', { allowed }));
                });
              }}
            />
          </div>

          {/* 会话列表 */}
          <section
            className="shrink-0 rounded-[12px] border p-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
          >
            <div className="xoffice-session-heading mb-2 flex items-center justify-between">
              <h2 className="text-[12px] font-semibold">对话</h2>
              <button
                type="button"
                disabled={blocked || !view.connected}
                onClick={() => {
                  void runOperation(async () => {
                    applyView(await invoke<OfficeView>('office_create_session'));
                  });
                }}
                className="apple-btn-secondary inline-flex items-center gap-1 rounded-[8px] px-2 py-1 text-[12px] font-medium"
              >
                <MessageSquarePlus className="h-3 w-3" />
                <span>新对话</span>
              </button>
            </div>
            <nav aria-label="整理文件的对话" className="flex max-h-40 flex-col gap-1 overflow-y-auto apple-scroll">
              {view.sessions.length === 0 ? (
                <p className="py-2 text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
                  还没有对话
                </p>
              ) : (
                view.sessions.map((s) => {
                  const active = s.id === view.session;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={blocked || !view.connected}
                      aria-current={active ? 'true' : undefined}
                      title={s.title || '未命名对话'}
                      onClick={() => {
                        void runOperation(async () => {
                          applyView(await invoke<OfficeView>('office_view_session', { id: s.id }));
                        });
                      }}
                      className="w-full truncate rounded-[8px] px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:opacity-50"
                      style={{
                        background: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--accent-text)' : 'var(--text-primary)',
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      {s.title || '未命名对话'}
                    </button>
                  );
                })
              )}
            </nav>
          </section>

          {/* 办公模型配置 */}
          <section
            className="xoffice-model shrink-0 overflow-hidden rounded-[12px] border"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
          >
            <button
              type="button"
              data-action="toggle-office-model"
              aria-expanded={modelOpen}
              onClick={() => setModelOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2.5 text-[13px] font-semibold"
            >
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} />
                <span>整理文件用的模型</span>
              </span>
              {modelOpen ? (
                <ChevronDown className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
              ) : (
                <ChevronRight className="h-4 w-4" style={{ color: 'var(--text-secondary)' }} />
              )}
            </button>

            {modelOpen && (
              <form
                onSubmit={handleSaveProvider}
                className="flex flex-col gap-2.5 border-t p-3"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <SegmentedControl
                  ariaLabel="用哪套模型设置"
                  value={sourceShared ? 'shared' : 'separate'}
                  onChange={(v) => {
                    setSourceShared(v === 'shared');
                    setProviderNotice('');
                  }}
                  options={[
                    { value: 'shared', label: '沿用聊天' },
                    { value: 'separate', label: '单独设置' },
                  ]}
                />

                {!sourceShared && (
                  <div className="flex flex-col gap-2">
                    <label className="flex flex-col gap-1 text-[12px] font-medium">
                      <span style={{ color: 'var(--text-secondary)' }}>接口地址</span>
                      <input
                        type="url"
                        value={endpointInput}
                        onChange={(e) => {
                          setEndpointInput(e.target.value);
                          setProviderNotice('');
                        }}
                        placeholder="https://api.deepseek.com/v1"
                        className="apple-input px-2.5 py-1.5 text-[12px] font-mono"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[12px] font-medium">
                      <span style={{ color: 'var(--text-secondary)' }}>模型名称</span>
                      <input
                        type="text"
                        value={modelInput}
                        onChange={(e) => {
                          setModelInput(e.target.value);
                          setProviderNotice('');
                        }}
                        placeholder="deepseek-flash"
                        className="apple-input px-2.5 py-1.5 text-[12px] font-mono"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[12px] font-medium">
                      <span style={{ color: 'var(--text-secondary)' }}>API Key</span>
                      <input
                        type="password"
                        autoComplete="off"
                        value={keyInput}
                        onChange={(e) => {
                          setKeyInput(e.target.value);
                          setProviderNotice('');
                        }}
                        placeholder="不填就用已保存的 API Key"
                        className="apple-input px-2.5 py-1.5 text-[12px]"
                      />
                    </label>
                  </div>
                )}

                <p data-ui="office-key-state" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  {officeKeyState(provider.hasKey, sourceShared)}
                </p>
                {providerNotice && (
                  <p className="text-[12px]" style={{ color: 'var(--accent-text)' }}>
                    {providerNotice}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={blocked}
                    data-action="office-test-provider"
                    onClick={() => {
                      setProviderNotice('');
                      void runOperation(async () => {
                        const res = await invoke<string>('office_test_provider', {
                          shared: sourceShared,
                          baseUrl: endpointInput,
                          model: modelInput.trim(),
                          key: keyInput || null,
                        });
                        setProviderNotice(res || '连接测试通过');
                      });
                    }}
                    className="apple-btn-secondary whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
                  >
                    测试连接
                  </button>
                  {!sourceShared && provider.hasKey && (
                    <button
                      type="button"
                      disabled={blocked}
                      data-action="office-clear-key"
                      onClick={() => {
                        setProviderNotice('');
                        void runOperation(async () => {
                          const nextProfile = await invoke<ProviderView>('office_save_provider', {
                            shared: false,
                            baseUrl: endpointInput,
                            model: modelInput.trim(),
                            key: '',
                          });
                          setKeyInput('');
                          applyProvider(nextProfile);
                          // 清掉以后那边就断开了，窗口上也要跟着变
                          applyView(await invoke<OfficeView>('office_status'));
                          setProviderNotice('已清除这里单独填的 API Key。');
                        });
                      }}
                      className="whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
                      style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                    >
                      清除 API Key
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      void runOperation(async () => {
                        await invoke('cmd_open_preferences');
                      });
                    }}
                    className="apple-btn-secondary whitespace-nowrap rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium"
                  >
                    小黑设置
                  </button>
                  <button
                    type="submit"
                    disabled={blocked}
                    className="apple-btn-primary ml-auto whitespace-nowrap rounded-[8px] px-3 py-1.5 text-[12px] font-medium"
                  >
                    保存模型
                  </button>
                </div>
              </form>
            )}
          </section>
        </aside>

        {/* ---- 右侧主工作区 ---- */}
        <main className="xoffice-main flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            ref={historyRef}
            aria-label="对话记录"
            className="apple-scroll xoffice-history flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
          >
            {view.messages.length === 0 ? (
              <div className="xoffice-empty my-auto flex flex-col items-center gap-3 px-4 text-center">
                <p className="max-w-[360px] text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {officeEmptyHint(view.connected, Boolean(view.path))}
                </p>
                {view.connected && (
                  <div
                    data-ui="office-templates"
                    className="flex max-w-[460px] flex-wrap justify-center gap-2"
                  >
                    {OFFICE_QUICK_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.label}
                        type="button"
                        disabled={blocked}
                        data-office-template={tpl.label}
                        onClick={() => {
                          // 已经写了字就把模板接在后面，不冲掉用户自己写的内容
                          const text = mergeOfficePrompt(promptRef.current, tpl.prompt);
                          promptRef.current = text;
                          setPrompt(text);
                          storeDraftFor(viewRef.current.path, viewRef.current.session, text);
                          promptInputRef.current?.focus();
                        }}
                        className="rounded-full border px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors disabled:opacity-50"
                        style={{
                          background: 'var(--bg-elevated)',
                          borderColor: 'var(--border-subtle)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {tpl.label}
                      </button>
                    ))}
                  </div>
                )}
                {!view.path && (
                  <>
                    <button
                      type="button"
                      disabled={blocked}
                      data-action="empty-pick-folder"
                      onClick={() => {
                        void runOperation(async () => {
                          const folder = await invoke<string | null>('office_pick_folder');
                          if (folder) await connectPath(folder);
                        });
                      }}
                      className="apple-btn-primary inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[13px] font-medium"
                    >
                      <FolderOpen className="h-4 w-4" />
                      <span>选一个文件夹</span>
                    </button>
                    <p className="max-w-[360px] text-[12px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                      比如：整理下载文件夹、总结一份文档、帮你起草一篇稿子、找出占空间的大文件
                    </p>
                  </>
                )}
              </div>
            ) : (
              view.messages.map((msg) => {
                if (isVerboseProcessOutput(msg)) {
                  return (
                    <article
                      key={msg.id}
                      data-role={msg.role}
                      className="xoffice-message flex min-w-0 max-w-full flex-col items-start"
                    >
                      <CollapsibleToolOutput msg={msg} />
                    </article>
                  );
                }
                const isUser = msg.role === 'user';
                const roleLabel = isUser ? '你' : '小黑 · 整理文件';
                return (
                  <article
                    key={msg.id}
                    data-role={msg.role}
                    className={`xoffice-message flex min-w-0 max-w-full flex-col ${isUser ? 'items-end' : 'items-start'}`}
                  >
                    <small className="mb-1 px-1 text-[11px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
                      {roleLabel}
                    </small>
                    <div
                      className="max-w-[92%] min-w-0 break-words [overflow-wrap:anywhere] rounded-[16px] px-3.5 py-2.5"
                      style={{
                        background: isUser ? 'var(--user-bubble)' : 'var(--assistant-bubble)',
                        color: isUser ? 'var(--user-bubble-text)' : 'var(--text-primary)',
                        border: isUser ? 'none' : '1px solid var(--border-subtle)',
                        boxShadow: 'var(--shadow-sm)',
                      }}
                    >
                      {msg.text &&
                        (isUser ? (
                          <p className="whitespace-pre-wrap text-[14px] leading-relaxed">
                            {msg.text}
                          </p>
                        ) : (
                          <MarkdownView content={msg.text} />
                        ))}
                      {msg.tools.length > 0 && (
                        <div className="xoffice-tools mt-2 flex flex-wrap gap-1.5">
                          {msg.tools.map((tool, i) => (
                            <span
                              key={`${msg.id}-t-${i}`}
                              className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-mono"
                              style={{
                                background: isUser ? 'rgba(0,0,0,0.18)' : 'var(--bg-canvas)',
                                color: isUser ? '#fff' : 'var(--text-secondary)',
                              }}
                            >
                              <Terminal className="h-3 w-3 shrink-0" />
                              <span className="min-w-0 truncate" title={tool}>{tool}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>

          {reviewCount > 0 && (
            <section
              ref={reviewRef}
              aria-label="等待确认"
              className="apple-scroll xoffice-review flex max-h-[45%] shrink-0 flex-col gap-2.5 overflow-y-auto border-t px-4 py-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
            >
              {permissions.length > 0 && confirmFullTrustFor === null && (
                <p data-ui="skip-asking-hint" className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  不想一步步点？把左边的「小黑动手前要不要问你」改成「不用问我」，现在就能改。
                </p>
              )}
              {permissions.map((req) => (
                <ApprovalCard
                  key={req.id}
                  request={req}
                  folder={view.path}
                  disabled={pending}
                  settling={settling}
                  onApprove={(id, action) => {
                    respondReview(id, async () => {
                      // 拒绝后那边马上就停，“做完了”的推送可能比这条命令先回来
                      if (action === 'deny') deniedRef.current = 'deny';
                      await invoke('office_approve', { id, action });
                    });
                  }}
                />
              ))}
              {questions.map((q) => (
                <QuestionCard
                  key={q.id}
                  question={q}
                  disabled={pending}
                  onSubmit={(id, responses) => {
                    if (responses === null) deniedRef.current = 'skip';
                    respondReview(id, () => invoke('office_answer', { id, responses }));
                  }}
                />
              ))}
            </section>
          )}

          {displayedProblem && (
            <div
              role="alert"
              className="xoffice-error mx-4 mt-2 flex items-center gap-2 rounded-[12px] border px-3 py-2 text-[13px]"
              style={{
                background: 'var(--danger-soft)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
              }}
            >
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                {displayedProblem}
                {problemInfo?.detail && (
                  <details data-ui="problem-detail" className="mt-0.5 text-[11px]">
                    <summary className="cursor-pointer">看原文</summary>
                    <span className="block max-h-24 overflow-y-auto whitespace-pre-wrap font-mono">
                      {problemInfo.detail}
                    </span>
                  </details>
                )}
              </span>
              {/* 报错叫用户去「设置 → 模型」，可整理文件窗口里没有这个页：给一个直接过去的按钮 */}
              {problemOpensSettings && (
                <button
                  type="button"
                  data-action="problem-open-key"
                  onClick={() => {
                    if (!provider.shared) {
                      setModelOpen(true);
                      return;
                    }
                    void invoke('cmd_open_preferences').catch((err) => setProblem(formatError(err)));
                  }}
                  className="shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12px] font-medium"
                  style={{ background: 'var(--bg-surface)', color: 'var(--danger)' }}
                >
                  {problemInfo?.kind === 'model' ? '去检查模型' : problemInfo?.detail ? '去换 API Key' : '去填 API Key'}
                </button>
              )}
              <button
                type="button"
                data-action="dismiss-problem"
                aria-label="关掉这条提示"
                title="关掉这条提示"
                onClick={() => {
                  // 发送失败时，同一条错误既从命令返回、又从推送过来，关一次就都关掉
                  if (!problem || problem === view.problem) setDismissedViewProblem(view.problem);
                  setProblem(null);
                }}
                className="shrink-0 rounded-full p-0.5 transition-opacity hover:opacity-70"
                style={{ color: 'var(--danger)' }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {(stopStuck || notice) && (
            <p
              role="status"
              data-ui="office-notice"
              className="mx-4 mt-2 rounded-[12px] px-3 py-2 text-[12px]"
              style={{ background: 'var(--bg-subtle)', color: 'var(--text-secondary)' }}
            >
              {stopStuck
                ? '还没停下来，再等几秒。还是停不下来的话会自动断开，到时候点「重新连接」就能接着用。'
                : notice}
            </p>
          )}

          {/* 底部任务输入区 */}
          <form
            onSubmit={handleSubmitPrompt}
            className="xoffice-composer shrink-0 px-4 pb-3.5 pt-2"
          >
            <div
              className="rounded-[16px] border p-2.5"
              style={{
                background: 'var(--bg-surface)',
                borderColor: 'var(--border-subtle)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <textarea
                ref={promptInputRef}
                aria-label="要小黑做的事"
                placeholder={
                  promptDisabled
                    ? '先在左边选一个文件夹…'
                    : '想让小黑在这个文件夹里做什么？（Enter 发送，Shift+Enter 换行）'
                }
                rows={3}
                aria-invalid={promptTooLong ? true : undefined}
                aria-describedby={promptTooLong ? 'office-prompt-too-long' : undefined}
                disabled={promptDisabled}
                value={prompt}
                onChange={(e) => {
                  const val = e.target.value;
                  promptRef.current = val;
                  setPrompt(val);
                  storeDraftFor(viewRef.current.path, viewRef.current.session, val);
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    // 发不出去时也不能让 Enter 变成换行：连按两下 Enter，第二下会在刚发出的话后面
                    // 多出一个空行，输入框就清不掉了，看着像没发出去
                    e.preventDefault();
                    if (e.repeat) return;
                    if (blocked && prompt.trim() && !pending) {
                      setSendHint(
                        reviewCount > 0 ? '上面有一步在等你点头，处理完再发。' : '小黑还在做上一件事，做完再发。写的字会留着。'
                      );
                      return;
                    }
                    handleSubmitPrompt();
                  }
                }}
                className="apple-scroll w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-relaxed focus:outline-none disabled:opacity-50"
              />
              {promptTooLong && (
                <p
                  id="office-prompt-too-long"
                  role="status"
                  data-ui="office-prompt-too-long"
                  className="px-1.5 pt-1 text-[12px] leading-snug"
                  style={{ color: 'var(--danger)' }}
                >
                  {promptTooLong}
                </p>
              )}
              <div className="xoffice-actions mt-1.5 flex flex-wrap items-center justify-between gap-2">
                <span
                  role={sendHint ? 'status' : undefined}
                  className="xoffice-keyhint text-[12px]"
                  style={{ color: sendHint ? 'var(--warning)' : 'var(--text-tertiary)' }}
                >
                  {sendHint || 'Enter 发送 · Shift+Enter 换行'}
                </span>
                <div className="ml-auto flex items-center gap-2 whitespace-nowrap">
                  <button
                    type="button"
                    disabled={pending || !view.busy || !view.connected}
                    onClick={() => {
                      void runOperation(async () => {
                        await invoke('office_cancel');
                        window.clearTimeout(stopTimerRef.current);
                        if (!viewRef.current.busy) return;
                        stopTimerRef.current = window.setTimeout(() => setStopStuck(viewRef.current.busy), 8000);
                      });
                    }}
                    className="inline-flex h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-40"
                    style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
                  >
                    <Square className="h-3 w-3" />
                    <span>停止任务</span>
                  </button>
                  <button
                    type="submit"
                    disabled={sendDisabled}
                    className="apple-btn-primary inline-flex h-8 items-center gap-1 rounded-full px-3.5 text-[13px] font-medium"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                    <span>发送</span>
                  </button>
                </div>
              </div>
            </div>
          </form>
        </main>
      </div>
    </div>
  );
};

export function mountOfficeWindow(container: HTMLElement): () => void {
  const root = createRoot(container);
  let cleanup: () => void = () => {};

  root.render(
    <OfficeWindowApp
      registerCleanup={(fn) => {
        cleanup = fn;
      }}
    />
  );

  return () => {
    cleanup();
    root.unmount();
    container.replaceChildren();
  };
}

/** 办公窗口空白时的说明：第一次打开也能看懂这个窗口是做什么的。 */
export function officeEmptyHint(connected: boolean, hasFolder: boolean): string {
  if (connected) return '把要做的事写在下面，按 Enter 发给小黑；也可以点一个常用任务先填进去。';
  if (hasFolder) {
    return '文件夹选好了。左边的「离线小工具」现在就能用；想让小黑动手改文件，先在聊天窗口的「设置 → 模型」填好 API Key（左边「整理文件用的模型」里的「小黑设置」能直接打开），再点「重新连接」。';
  }
  return '小黑可以帮你整理、总结、改写一个文件夹里的文件。先选一个文件夹，她就在这个文件夹里干活，动手前会先问你。';
}

/**
 * 「整理文件用的模型」里那一行。选「沿用聊天」又没填 API Key 时，这里没有输入框，
 * 以前只说“还没填 API Key”，用户不知道去哪填。
 */
export function officeKeyState(hasKey: boolean, shared: boolean): string {
  if (hasKey) return 'API Key 已填好';
  return shared
    ? '还没填 API Key。点下面的「小黑设置」，在「模型」页填好；或者选「单独设置」在这里填。'
    : '还没填 API Key，填在上面的输入框里再点「保存模型」。';
}

/** 报错是不是在叫用户去填或检查 API Key */
export function problemNeedsKey(problem: string | null | undefined): boolean {
  return Boolean(problem && problem.includes('API Key') && problem.includes('设置 → 模型'));
}
