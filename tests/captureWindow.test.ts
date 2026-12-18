import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/ui/CaptureWindow.css', () => ({}));

import { selectionToDesktopRegion } from '../src/ui/CaptureWindow';

describe('selectionToDesktopRegion', () => {
  it('maps a selection on a 150% screen to physical pixels', () => {
    const geometry = { x: 0, y: 0, width: 2880, height: 1620 };
    const region = selectionToDesktopRegion(
      { left: 100, top: 50, width: 200, height: 100 },
      geometry,
      { width: 1920, height: 1080 },
    );
    expect(region).toEqual({ x: 150, y: 75, width: 300, height: 150 });
  });

  it('keeps the negative origin when another monitor sits to the left or above', () => {
    // 左边一块 1920 宽的屏，上方错开 200：虚拟桌面从 (-1920, -200) 开始
    const geometry = { x: -1920, y: -200, width: 3840, height: 1280 };
    const region = selectionToDesktopRegion(
      { left: 10, top: 20, width: 100, height: 60 },
      geometry,
      { width: 3840, height: 1280 },
    );
    expect(region).toEqual({ x: -1910, y: -180, width: 100, height: 60 });
  });

  it('rounds outward so a fractional scale never cuts off the edge, and clamps to the desktop', () => {
    const geometry = { x: 0, y: 0, width: 1500, height: 1000 };
    const region = selectionToDesktopRegion(
      { left: 0.4, top: 0.4, width: 1199.9, height: 799.9 },
      geometry,
      { width: 1200, height: 800 },
    );
    expect(region.x).toBe(0);
    expect(region.y).toBe(0);
    expect(region.width).toBe(1500);
    expect(region.height).toBe(1000);
  });
});
