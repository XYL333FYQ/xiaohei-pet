import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';

interface ModalSheetProps {
  open: boolean;
  title: string;
  subtitle?: string;
  panelName?: string;
  variant?: 'modal' | 'drawer';
  wide?: boolean;
  onClose: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}


const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]',
  '[contenteditable="true"]',
].join(',');

/** 面板里按 Tab 能停到的元素，顺序就是 Tab 的顺序（不处理正数 tabindex，本项目没用到）。 */
export function tabbableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    return true;
  });
}

/**
 * 面板打开时把 Tab / Shift+Tab 留在面板里：到了最后一个再按 Tab 回到第一个，
 * 反过来也一样；焦点意外跑到面板外时，下一次 Tab 把它拉回面板。
 */
export function trapTabWithin(root: HTMLElement, e: KeyboardEvent): void {
  const items = tabbableWithin(root);
  if (items.length === 0) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement as HTMLElement | null;
  const inside = !!active && root.contains(active);
  if (e.shiftKey) {
    if (!inside || active === first || active === root) {
      e.preventDefault();
      last.focus();
    }
  } else if (!inside || active === last) {
    e.preventDefault();
    first.focus();
  }
}

export const ModalSheet: React.FC<ModalSheetProps> = ({
  open,
  title,
  subtitle,
  panelName,
  variant = 'modal',
  wide = false,
  onClose,
  footer,
  children,
}) => {
  const titleId = useId();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  // onClose 常是每次渲染新建的箭头函数。放进 ref，避免父组件一重渲染（切页签、收到新消息）
  // 就把下面的副作用拆了重装：那样会先把焦点还给面板外的按钮，再跳回关闭按钮。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const raf = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      const section = sectionRef.current;
      if (e.key === 'Escape') {
        // 面板里的下拉菜单开着时，Esc 只关下拉菜单（由 AppleSelect 自己处理），不关整个面板
        if (section?.querySelector('[aria-haspopup="listbox"][aria-expanded="true"]')) return;
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && section) {
        trapTabWithin(section, e);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKeyDown);
      previousFocusRef.current?.focus?.();
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const isDrawer = variant === 'drawer';

  return (
    <div
      className={`fixed inset-0 z-40 flex ${
        isDrawer ? 'items-stretch justify-start' : 'items-center justify-center p-3.5 sm:p-5'
      } bg-black/30 backdrop-blur-[3px] apple-animate-fade`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        ref={sectionRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-panel={panelName}
        className={`flex flex-col border ${
          isDrawer
            ? 'apple-animate-drawer h-full w-[min(320px,86vw)] rounded-r-[16px]'
            : `apple-animate-sheet max-h-[min(86vh,680px)] w-full ${
                wide ? 'max-w-[540px]' : 'max-w-[460px]'
              } rounded-[16px]`
        } overflow-hidden`}
        style={{
          background: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        <header
          className="apple-frosted flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-[14.5px] font-semibold tracking-[-0.01em]">
              {title}
            </h2>
            {subtitle && (
              <p className="truncate text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                {subtitle}
              </p>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            data-close
            onClick={onClose}
            aria-label="关闭"
            className="apple-btn-secondary inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </header>

        <div className="apple-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3.5">{children}</div>

        {footer && (
          <footer
            className="shrink-0 border-t px-4 py-2.5"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
          >
            {footer}
          </footer>
        )}
      </section>
    </div>
  );
};

interface AppleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
  description?: string;
  dataField?: string;
}

export const AppleSwitch: React.FC<AppleSwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  label,
  description,
  dataField,
}) => {
  return (
    <label
      className={`flex items-center justify-between gap-3 rounded-[12px] border px-3 py-2.5 transition-colors ${
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      }`}
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-snug">{label}</div>
        {description && (
          <div className="mt-0.5 text-[11.5px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
            {description}
          </div>
        )}
      </div>
      <span className="relative inline-flex h-[22px] w-[38px] shrink-0 items-center">
        <input
          type="checkbox"
          role="switch"
          data-field={dataField}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          className="h-full w-full rounded-full transition-colors duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--accent)]"
          style={{
            background: checked ? 'var(--accent)' : 'var(--border-strong)',
          }}
        />
        <span
          className={`pointer-events-none absolute left-[2px] h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform duration-150 ${
            checked ? 'translate-x-[16px]' : 'translate-x-0'
          }`}
        />
      </span>
    </label>
  );
};

interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  dataPrefix?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  dataPrefix,
}: SegmentedControlProps<T>): React.ReactElement {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = options.findIndex((opt) => opt.value === value);
  // 只有选中的那一项进 Tab 顺序（没有选中项时用第一项），其余用方向键切换
  const tabStop = activeIndex >= 0 ? activeIndex : 0;

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const current = buttonRefs.current.findIndex((btn) => btn === document.activeElement);
    const from = current >= 0 ? current : tabStop;
    let next: number;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (from + 1) % options.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (from - 1 + options.length) % options.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = options.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    buttonRefs.current[next]?.focus();
    if (options[next].value !== value) onChange(options[next].value);
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className="grid gap-1 rounded-[10px] p-1"
      style={{
        gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))`,
        background: 'var(--bg-subtle)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-pressed={active}
            tabIndex={idx === tabStop ? 0 : -1}
            disabled={disabled}
            {...(dataPrefix ? { [`data-${dataPrefix}`]: opt.value } : {})}
            onClick={() => onChange(opt.value)}
            className="whitespace-nowrap rounded-[8px] px-2 py-1.5 text-[12px] font-medium transition-all duration-150 disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              background: active ? 'var(--bg-surface)' : 'transparent',
              color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
              boxShadow: active ? 'var(--shadow-sm)' : 'none',
            }}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export const StatusDot: React.FC<{
  tone: 'neutral' | 'success' | 'warning' | 'danger';
  pulse?: boolean;
}> = ({ tone, pulse = false }) => {
  const colorMap = {
    neutral: 'var(--text-tertiary)',
    success: 'var(--success)',
    warning: 'var(--warning)',
    danger: 'var(--danger)',
  };
  return (
    <span className="relative inline-flex h-2 w-2 shrink-0 items-center justify-center">
      {pulse && (
        <span
          className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60"
          style={{ background: colorMap[tone] }}
        />
      )}
      <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: colorMap[tone] }} />
    </span>
  );
};

export interface AppleSelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
}

interface AppleSelectProps<T extends string = string> {
  options: readonly AppleSelectOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  dataField?: string;
  placeholder?: string;
}

/**
 * Apple 风格自定义磨砂下拉菜单，替代原生 HTML select，支持键盘上下选择、Esc 与点击外部关闭。
 */
export function AppleSelect<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  dataField,
  placeholder = '请选择',
}: AppleSelectProps<T>): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [focusedIdx, setFocusedIdx] = useState(0);
  const focusedIdxRef = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const selectedIndex = Math.max(
    0,
    options.findIndex((opt) => opt.value === value)
  );
  const selectedOption = options.find((opt) => opt.value === value) ?? options[0];

  const updateFocusedIdx = (next: number | ((prev: number) => number)): void => {
    const resolved = typeof next === 'function' ? next(focusedIdxRef.current) : next;
    focusedIdxRef.current = resolved;
    setFocusedIdx(resolved);
  };

  useEffect(() => {
    if (!open) return;
    focusedIdxRef.current = selectedIndex;
    setFocusedIdx(selectedIndex);
  }, [open, selectedIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        updateFocusedIdx((prev) => (options.length ? (prev + 1) % options.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        updateFocusedIdx((prev) =>
          options.length ? (prev - 1 + options.length) % options.length : 0
        );
      } else if (e.key === 'Home') {
        e.preventDefault();
        updateFocusedIdx(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        updateFocusedIdx(Math.max(0, options.length - 1));
      } else if (e.key === 'Enter' || e.key === ' ') {
        const picked = options[focusedIdxRef.current];
        if (picked) {
          e.preventDefault();
          onChange(picked.value);
          setOpen(false);
        }
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, options, onChange]);

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-field={dataField}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((prev) => !prev);
        }}
        className="apple-input flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[13px] disabled:cursor-not-allowed disabled:opacity-55"
      >
        <span className="min-w-0 truncate">
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          style={{ color: 'var(--text-secondary)' }}
        />
      </button>

      {open && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className="apple-frosted apple-animate-sheet apple-scroll absolute right-0 left-0 z-30 mt-1.5 flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-[12px] border p-1"
          style={{
            borderColor: 'var(--border-subtle)',
            boxShadow: 'var(--shadow-lg)',
          }}
        >
          {options.map((opt, idx) => {
            const active = opt.value === value;
            const highlighted = idx === focusedIdx;
            return (
              <li
                key={`${opt.value}-${idx}`}
                role="option"
                aria-selected={active}
                onMouseEnter={() => updateFocusedIdx(idx)}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className="flex cursor-pointer items-center justify-between gap-2 rounded-[9px] px-2.5 py-1.5 text-[12.5px] transition-colors"
                style={{
                  background: active
                    ? 'var(--accent-soft)'
                    : highlighted
                      ? 'var(--bg-subtle)'
                      : 'transparent',
                  color: active ? 'var(--accent)' : 'var(--text-primary)',
                  fontWeight: active ? 600 : 400,
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{opt.label}</div>
                  {opt.description && (
                    <div
                      className="truncate text-[11px]"
                      style={{ color: 'var(--text-secondary)', fontWeight: 400 }}
                    >
                      {opt.description}
                    </div>
                  )}
                </div>
                {active && <Check className="h-3.5 w-3.5 shrink-0" />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
