import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppleSelect,
  AppleSwitch,
  ModalSheet,
  SegmentedControl,
} from '../src/ui/components/ApplePrimitives';

let activeRoot: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: React.ReactElement): HTMLDivElement {
  container = document.body.appendChild(document.createElement('div'));
  activeRoot = createRoot(container);
  React.act(() => {
    activeRoot!.render(element);
  });
  return container;
}

afterEach(() => {
  if (activeRoot) {
    React.act(() => {
      activeRoot!.unmount();
    });
    activeRoot = null;
  }
  container?.remove();
  container = null;
  document.body.innerHTML = '';
});

describe('ApplePrimitives', () => {
  it('AppleSelect preserves hovered focus index across Enter selection and supports keyboard navigation', () => {
    const onChange = vi.fn();
    const options = [
      { value: 'a', label: '选项 A' },
      { value: 'b', label: '选项 B' },
      { value: 'c', label: '选项 C' },
    ] as const;

    const host = mount(
      React.createElement(AppleSelect<'a' | 'b' | 'c'>, {
        ariaLabel: '测试下拉',
        dataField: 'demo-select',
        options,
        value: 'a',
        onChange,
      }),
    );

    const trigger = host.querySelector<HTMLButtonElement>('button[data-field="demo-select"]')!;
    React.act(() => {
      trigger.click();
    });

    const optionNodes = host.querySelectorAll<HTMLLIElement>('li[role="option"]');
    expect(optionNodes).toHaveLength(3);

    // 悬停到第 3 项后按 Enter，校验 focusedIdxRef 同步生效
    React.act(() => {
      optionNodes[2].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      optionNodes[2].dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    });
    React.act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('c');
    expect(host.querySelector('ul[role="listbox"]')).toBeNull();

    // 重新打开，用 ArrowDown / Home / End / Escape 导航并关闭
    React.act(() => {
      trigger.click();
    });
    expect(host.querySelector('ul[role="listbox"]')).not.toBeNull();

    React.act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith('b');

    React.act(() => {
      trigger.click();
    });
    React.act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('ul[role="listbox"]')).toBeNull();

    // 点击外部应关闭下拉框
    React.act(() => {
      trigger.click();
    });
    expect(host.querySelector('ul[role="listbox"]')).not.toBeNull();
    React.act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(host.querySelector('ul[role="listbox"]')).toBeNull();
  });

  it('AppleSwitch toggles checked state unless disabled', () => {
    const onChange = vi.fn();
    const host = mount(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(AppleSwitch, {
          label: '轻音效',
          dataField: 'enabled-switch',
          checked: false,
          onChange,
        }),
        React.createElement(AppleSwitch, {
          label: '禁用项',
          dataField: 'disabled-switch',
          checked: true,
          disabled: true,
          onChange,
        }),
      ),
    );

    const activeInput = host.querySelector<HTMLInputElement>('input[data-field="enabled-switch"]')!;
    const disabledInput = host.querySelector<HTMLInputElement>('input[data-field="disabled-switch"]')!;
    expect(activeInput.getAttribute('role')).toBe('switch');
    expect(activeInput.checked).toBe(false);

    React.act(() => {
      activeInput.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);

    React.act(() => {
      disabledInput.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('SegmentedControl marks active tab with aria-selected and fires onChange', () => {
    const onChange = vi.fn();
    const host = mount(
      React.createElement(SegmentedControl<'window' | 'app'>,{
        ariaLabel: '模式切换',
        dataPrefix: 'mode',
        value: 'window',
        options: [
          { value: 'window', label: '窗口' },
          { value: 'app', label: '应用' },
        ],
        onChange,
      }),
    );

    const windowTab = host.querySelector<HTMLButtonElement>('[data-mode="window"]')!;
    const appTab = host.querySelector<HTMLButtonElement>('[data-mode="app"]')!;
    expect(windowTab.getAttribute('aria-selected')).toBe('true');
    expect(appTab.getAttribute('aria-selected')).toBe('false');

    React.act(() => {
      appTab.click();
    });
    expect(onChange).toHaveBeenCalledWith('app');
  });

  it('ModalSheet hides when closed and closes on Escape or backdrop click', () => {
    const onClose = vi.fn();
    const closedHost = mount(
      React.createElement(ModalSheet, {
        open: false,
        title: '隐藏弹层',
        onClose,
        children: React.createElement('p', null, 'body'),
      }),
    );
    expect(closedHost.querySelector('[role="dialog"]')).toBeNull();

    React.act(() => {
      activeRoot!.render(
        React.createElement(ModalSheet, {
          open: true,
          title: '可见弹层',
          panelName: 'demo-sheet',
          onClose,
          children: React.createElement('p', null, '内容'),
        }),
      );
    });
    const dialog = closedHost.querySelector<HTMLElement>('[data-panel="demo-sheet"]');
    expect(dialog).not.toBeNull();

    React.act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 点击遮罩层自身触发 onClose
    const backdrop = dialog!.parentElement!;
    React.act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
