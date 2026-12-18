import { afterEach, describe, expect, it, vi } from 'vitest';
import { PetContextMenu } from '../src/ui/petContextMenu';
import { PetEmoteOverlay } from '../src/ui/petEmoteOverlay';
import { PetStatusCapsule } from '../src/ui/petStatusCapsule';

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('Pass A desktop overlay components', () => {
  it('keeps the dizzy stars still when the system asks for reduced motion', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const show = (reduce: boolean) => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduced-motion'), media: query }));
      const overlay = new PetEmoteOverlay(root);
      overlay.setEmotion('dizzy');
      const count = root.querySelectorAll('animateMotion').length;
      overlay.dispose();
      root.replaceChildren();
      return count;
    };
    expect(show(false)).toBe(3);
    expect(show(true)).toBe(0);
    vi.unstubAllGlobals();
  });

  it('stops looping emote and menu motion when the system asks for reduced motion', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const menu = new PetContextMenu({ root, onAction: vi.fn() });
    const emote = new PetEmoteOverlay(root);
    const css = Array.from(document.head.querySelectorAll('style'))
      .map((el) => el.textContent || '')
      .join('\n');
    const reduced = css.split('@media (prefers-reduced-motion: reduce)').slice(1).join('\n');
    expect(reduced).toContain('.xh-emote-twinkle');
    expect(reduced).toContain('.xh-emote-zzz-3');
    expect(reduced).toContain('.xh-apple-menu');
    expect(reduced).toContain('animation: none');
    menu.dispose();
    emote.dispose();
  });

  it('lets the keyboard walk PetContextMenu items with arrows, Home and End', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const menu = new PetContextMenu({ root, onAction: vi.fn() });
    menu.open(20, 20, { variant: 'black', resting: false, quiet: false, watch: 'off', bossHidden: false });
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThan(3);
    const press = (key: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));

    press('ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    press('ArrowUp');
    press('ArrowUp');
    expect(document.activeElement).toBe(items[items.length - 1]);
    press('Home');
    expect(document.activeElement).toBe(items[0]);
    press('End');
    expect(document.activeElement).toBe(items[items.length - 1]);

    menu.close();
    expect(items).not.toContain(document.activeElement);
    items[0].focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    menu.dispose();
  });

  it('opens Apple frosted PetContextMenu, clamps within 360x440 viewport, reports hitbox, and dispatches actions', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 440 });

    const root = document.body.appendChild(document.createElement('div'));
    const onAction = vi.fn();
    const onHitboxChange = vi.fn();

    const menu = new PetContextMenu({ root, onAction, onHitboxChange });
    expect(menu.isOpen()).toBe(false);
    expect(menu.hitbox()).toBeNull();

    // 在右下边缘点击弹出，坐标应自动向窗口内部避让，不裁切
    menu.open(350, 430, {
      variant: 'black',
      resting: false,
      quiet: true,
      watch: 'active',
      bossHidden: false,
    });

    expect(menu.isOpen()).toBe(true);
    expect(onHitboxChange).toHaveBeenCalledTimes(1);
    const box = menu.hitbox();
    expect(box).not.toBeNull();
    expect(box!.id).toBe('pet-context-menu');
    expect(box!.x).toBeGreaterThanOrEqual(8);
    expect(box!.y).toBeGreaterThanOrEqual(8);
    expect(box!.x + box!.w).toBeLessThanOrEqual(360);
    expect(box!.y + box!.h).toBeLessThanOrEqual(440);

    // 菜单文本应准确反映当前状态；不常用的收在“更多”里，默认收起
    const menuText = root.textContent || '';
    expect(menuText).toContain('和小黑聊天');
    expect(menuText).toContain('换成白发小黑');
    expect(root.querySelector<HTMLElement>('.xh-apple-menu-more')!.hidden).toBe(true);
    expect(menuText).toContain('退出专注');
    expect(menuText).toContain('暂停陪看');
    expect(root.querySelector('[data-action="tray_reminder"]')?.textContent).toContain('定个提醒');
    // 在左下/右下极靠边点击时应向上翻转进窗口边界，绝不出界
    expect(parseFloat(root.querySelector<HTMLElement>('.xh-apple-menu')!.style.top)).toBeLessThanOrEqual(440 - box!.h);

    // 点击菜单项后关闭并触发回调
    const chatItem = root.querySelector<HTMLButtonElement>('[data-action="tray_chat"]')!;
    chatItem.click();
    expect(onAction).toHaveBeenCalledWith('tray_chat');
    expect(menu.isOpen()).toBe(false);
    expect(menu.hitbox()).toBeNull();
    expect(onHitboxChange).toHaveBeenCalledTimes(2);

    // 重新打开后按 Esc 关闭
    menu.open(40, 40, {
      variant: 'white',
      resting: true,
      quiet: false,
      watch: 'off',
      bossHidden: false,
    });
    expect(root.textContent).toContain('换成黑发小黑');
    expect(root.textContent).toContain('起来走走');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(menu.isOpen()).toBe(false);

    menu.dispose();
  });

  it('does not bounce the status capsule when the system asks for reduced motion', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
    const reflow = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get');
    const root = document.body.appendChild(document.createElement('div'));
    const capsule = new PetStatusCapsule(root);

    capsule.setText('音量 46%');
    capsule.setText('音量 48%');

    const el = root.querySelector<HTMLElement>('.xh-status-capsule')!;
    expect(el.style.display).toBe('inline-flex');
    expect(el.textContent).toContain('音量 48%');
    // 不强制重排重播动画
    expect(reflow).not.toHaveBeenCalled();
    const css = document.getElementById('xiaohei-status-capsule-styles')?.textContent ?? '';
    expect(css).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\.xh-status-capsule\s*\{\s*animation: none/);
    capsule.dispose();
  });

  it('shows PetStatusCapsule cleanly and dodges overhead long speech bubble', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const capsule = new PetStatusCapsule(root);

    capsule.setText('思考中…');
    expect(capsule.getText()).toBe('思考中…');
    const el = root.querySelector<HTMLElement>('.xh-status-capsule')!;
    expect(el.style.display).toBe('inline-flex');
    expect(el.textContent).toContain('思考中…');

    capsule.updatePosition(
      { id: 'pet', x: 110, y: 120, w: 140, h: 240 },
      { id: 'pet-bubble', x: 30, y: 12, w: 300, h: 128 },
    );
    // 长气泡底部为 140px + 8px = 148px，胶囊必须下移避让（不与长气泡重叠）
    expect(el.style.transform).toContain('148px');

    capsule.setText(undefined);
    expect(el.style.display).toBe('none');
    capsule.dispose();
  });

  it('renders anime manga emotion SVG overlays for non-normal EyeStyleTypes', () => {
    const root = document.body.appendChild(document.createElement('div'));
    const overlay = new PetEmoteOverlay(root);
    const el = root.querySelector<HTMLElement>('.xh-emote-overlay')!;

    expect(el.style.display).toBe('none');

    for (const emotion of ['star', 'happy_squint', 'shock', 'dizzy', 'sleepy', 'half_lidded'] as const) {
      overlay.setEmotion(emotion);
      expect(overlay.getEmotion()).toBe(emotion);
      expect(el.style.display).toBe('block');
      expect(el.querySelector('svg')).not.toBeNull();
      // 必须是真正的 SVG 元素，不然浏览器里什么都不显示
      expect(el.querySelector('svg')!.namespaceURI).toBe('http://www.w3.org/2000/svg');
      overlay.updateAnchor({ id: 'pet', x: 100, y: 120, w: 140, h: 240 });
      expect(el.style.transform).toContain('translate3d(');
    }

    overlay.setEmotion('normal');
    expect(el.style.display).toBe('none');
    expect(el.querySelector('svg')).toBeNull();

    overlay.dispose();
  });
});
