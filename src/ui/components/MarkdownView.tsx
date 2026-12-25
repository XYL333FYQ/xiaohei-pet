import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertCircle, Check, Copy } from 'lucide-react';
import { marked, type Token, type Tokens } from 'marked';
import { protectKaomojiAsterisks } from '../../scene/plainText';
import { isTauriRuntime } from '../../bridge/tauriBridge';

interface MarkdownViewProps {
  content: string;
  className?: string;
}

const SAFE_URL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

function openExternalLink(e: React.MouseEvent<HTMLAnchorElement>, href: string): void {
  if (!isTauriRuntime()) return;
  try {
    const parsed = new URL(href);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      e.preventDefault();
      void invoke('cmd_open_external_url', { url: parsed.href }).catch(() => undefined);
    }
  } catch {
    e.preventDefault();
  }
}

function sanitizeUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return SAFE_URL_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/** 先用系统剪贴板，权限不够时退回选中复制；返回到底复制上没有。 */
export async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 剪贴板权限受限时退回 textarea 选中复制
    }
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', 'true');
    el.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body.appendChild(el);
    el.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    el.remove();
    return ok;
  } catch {
    return false;
  }
}

const CodeBlock: React.FC<{ code: string; lang?: string }> = ({ code, lang }) => {
  // 复制结果：成功显示“已复制”，失败也要告诉用户，不能点了没反应
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = window.setTimeout(() => setCopyState('idle'), copyState === 'failed' ? 2600 : 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const label = lang?.trim() || 'code';
  const copied = copyState === 'copied';
  const failed = copyState === 'failed';

  return (
    <div
      className="my-2.5 overflow-hidden rounded-[12px] border"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--code-bg)' }}
    >
      <div
        className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--code-header)',
          color: 'var(--text-secondary)',
        }}
      >
        <span className="min-w-0 truncate font-mono tracking-wide">{label}</span>
        <button
          type="button"
          data-action="copy-code"
          data-copy-state={copyState}
          onClick={() => {
            void copyTextSafe(code).then((ok) => {
              if (mountedRef.current) setCopyState(ok ? 'copied' : 'failed');
            });
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-[8px] px-2 py-0.5 text-[11px] font-medium transition-colors"
          style={{
            color: copied ? 'var(--success)' : failed ? 'var(--danger)' : 'var(--text-primary)',
            background: copied ? 'var(--success-soft)' : failed ? 'var(--danger-soft)' : 'transparent',
          }}
          aria-label={copied ? '已复制代码' : failed ? '没复制上，可以选中代码后按 Ctrl+C 复制' : '复制代码'}
          title={failed ? '没复制上，可以选中代码后按 Ctrl+C 复制' : undefined}
        >
          {copied ? (
            <Check className="h-3 w-3" />
          ) : failed ? (
            <AlertCircle className="h-3 w-3" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          <span>{copied ? '已复制' : failed ? '没复制上' : '复制'}</span>
        </button>
      </div>
      <pre className="apple-scroll overflow-x-auto px-3 py-2.5 text-[13px] leading-[1.55] font-mono" style={{ margin: 0 }}>
        <code>{code}</code>
      </pre>
    </div>
  );
};

function renderInlineTokens(tokens: Token[] | undefined, keyPrefix: string): React.ReactNode {
  if (!tokens?.length) return null;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'text': {
        const textToken = token as Tokens.Text;
        if (textToken.tokens?.length) {
          return <React.Fragment key={key}>{renderInlineTokens(textToken.tokens, key)}</React.Fragment>;
        }
        return <React.Fragment key={key}>{textToken.text}</React.Fragment>;
      }
      case 'escape':
        return <React.Fragment key={key}>{(token as Tokens.Escape).text}</React.Fragment>;
      case 'br':
        return <br key={key} />;
      case 'strong':
        return <strong key={key}>{renderInlineTokens((token as Tokens.Strong).tokens, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInlineTokens((token as Tokens.Em).tokens, key)}</em>;
      case 'del':
        return <del key={key}>{renderInlineTokens((token as Tokens.Del).tokens, key)}</del>;
      case 'codespan':
        return (
          <code key={key} className="apple-inline-code">
            {(token as Tokens.Codespan).text}
          </code>
        );
      case 'link': {
        const link = token as Tokens.Link;
        const safeHref = sanitizeUrl(link.href);
        const label = link.tokens?.length ? renderInlineTokens(link.tokens, key) : link.text;
        if (!safeHref) {
          return <span key={key}>{label}</span>;
        }
        return (
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            title={link.title ?? undefined}
            onClick={(e) => openExternalLink(e, safeHref)}
          >
            {label}
          </a>
        );
      }
      case 'image': {
        const image = token as Tokens.Image;
        const alt = image.text || image.title || '图片';
        const safeSrc = sanitizeUrl(image.href);
        if (!safeSrc) {
          return <span key={key}>{`[${alt}]`}</span>;
        }
        return (
          <a
            key={key}
            href={safeSrc}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => openExternalLink(e, safeSrc)}
          >
            {`[${alt}]`}
          </a>
        );
      }
      case 'html':
      default:
        // 安全红线：任何原始 HTML/Tag 统一按纯文本展示，杜绝 XSS 注入
        return <React.Fragment key={key}>{token.raw}</React.Fragment>;
    }
  });
}

function renderListItem(item: Tokens.ListItem, key: string): React.ReactNode {
  const inlineOnly =
    item.tokens.length === 1 &&
    (item.tokens[0].type === 'text' || item.tokens[0].type === 'paragraph');
  return (
    <li key={key} className={item.task ? 'list-none -ml-4 flex items-start gap-2' : undefined}>
      {item.task && (
        <input
          type="checkbox"
          checked={Boolean(item.checked)}
          readOnly
          aria-label="任务状态"
          className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
        />
      )}
      <div className="min-w-0 flex-1">
        {inlineOnly
          ? renderInlineTokens(
              (item.tokens[0] as Tokens.Paragraph | Tokens.Text).tokens ?? [item.tokens[0]],
              key
            )
          : renderBlockTokens(item.tokens, key)}
      </div>
    </li>
  );
}

function renderBlockTokens(tokens: Token[], keyPrefix: string): React.ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case 'space':
        return null;
      case 'heading': {
        const h = token as Tokens.Heading;
        const children = renderInlineTokens(h.tokens, key);
        const level = Math.min(6, Math.max(1, h.depth));
        return React.createElement(`h${level}`, { key }, children);
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        return <p key={key}>{renderInlineTokens(p.tokens, key)}</p>;
      }
      case 'text': {
        const t = token as Tokens.Text;
        return (
          <p key={key}>
            {t.tokens?.length ? renderInlineTokens(t.tokens, key) : t.text}
          </p>
        );
      }
      case 'code': {
        const code = token as Tokens.Code;
        return <CodeBlock key={key} code={code.text} lang={code.lang} />;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        return <blockquote key={key}>{renderBlockTokens(bq.tokens, key)}</blockquote>;
      }
      case 'list': {
        const list = token as Tokens.List;
        const children = list.items.map((item, i) => renderListItem(item, `${key}-li-${i}`));
        if (list.ordered) {
          return (
            <ol key={key} start={typeof list.start === 'number' ? list.start : undefined}>
              {children}
            </ol>
          );
        }
        return <ul key={key}>{children}</ul>;
      }
      case 'table': {
        const table = token as Tokens.Table;
        return (
          <div key={key} className="apple-scroll my-2 overflow-x-auto rounded-[12px]">
            <table>
              <thead>
                <tr>
                  {table.header.map((cell, ci) => (
                    <th key={`${key}-h-${ci}`} style={{ textAlign: cell.align ?? 'left' }}>
                      {renderInlineTokens(cell.tokens, `${key}-h-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td key={`${key}-r-${ri}-c-${ci}`} style={{ textAlign: cell.align ?? 'left' }}>
                        {renderInlineTokens(cell.tokens, `${key}-r-${ri}-c-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'hr':
        return <hr key={key} />;
      case 'html':
      default:
        // 安全红线：阻断块级原始 HTML 注入，按纯文本回显
        return (
          <p key={key} className="whitespace-pre-wrap">
            {token.raw}
          </p>
        );
    }
  });
}

/**
 * 基于 marked AST 的零 dangerouslySetInnerHTML 安全 Markdown 渲染组件（含词法与节点树记忆化缓存）。
 */
export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(({ content, className = '' }) => {
  const rendered = useMemo(() => {
    if (!content) return null;
    try {
      const tokens = marked.lexer(protectKaomojiAsterisks(content), { gfm: true, breaks: true });
      return renderBlockTokens(tokens, 'md');
    } catch {
      return undefined;
    }
  }, [content]);

  if (!content) {
    return null;
  }

  if (rendered === undefined) {
    return <p className={`apple-prose whitespace-pre-wrap ${className}`}>{content}</p>;
  }

  return <div className={`apple-prose ${className}`}>{rendered}</div>;
});
