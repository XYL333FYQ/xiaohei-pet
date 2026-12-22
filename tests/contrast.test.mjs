import { describe, expect, it } from 'vitest';
import {
  auditOverlays,
  auditWindows,
  contrastOn,
  describeRow,
  discover,
  failures,
  over,
  parseColor,
  staleEvidence,
} from '../scripts/contrast-audit.mjs';

const list = (rows) => [...new Set(failures(rows).map(describeRow))];

describe('深浅色对比度', () => {
  it('算法本身：黑白是 21，半透明先叠到底色上再算', () => {
    expect(contrastOn(parseColor('#000000'), [parseColor('#ffffff')])).toBeCloseTo(21, 5);
    expect(over(parseColor('rgba(0, 0, 0, 0.5)'), parseColor('#ffffff')).map(Math.round)).toEqual([128, 128, 128, 1]);
    // 同样的蓝字，垫一层浅蓝底以后对比度会变低，不能只拿白底去算
    const blue = parseColor('#007aff');
    const plain = contrastOn(blue, [parseColor('#ffffff')]);
    expect(contrastOn(blue, [parseColor('#ffffff'), parseColor('rgba(0, 122, 255, 0.12)')])).toBeLessThan(plain);
  });

  it('能从 tsx 里找出写着的组合，三元的两个分支一一对应', () => {
    const found = discover(`<p style={{ background: on ? 'var(--a)' : 'var(--b)', color: on ? 'var(--c)' : 'var(--d)' }}>
      <Check className="h-3" style={{ color: 'var(--e)' }} />`);
    expect(found.map((f) => [f.fg, f.bg, f.icon])).toEqual([
      ['var(--c)', 'var(--a)', false],
      ['var(--d)', 'var(--b)', false],
      ['var(--e)', 'transparent', true],
    ]);
  });

  it('聊天、整理文件和各个面板：深色浅色下的字都到 4.5，图标都到 3', () => {
    const rows = auditWindows();
    expect(rows.length).toBeGreaterThan(500);
    expect(list(rows)).toEqual([]);
  });

  it('嵌套清单里的每一条都还能在源码里找到', () => {
    expect(staleEvidence()).toEqual([]);
  });

  it('桌宠上的菜单、气泡、胶囊：壁纸全白或全黑时字都看得清', () => {
    const rows = auditOverlays();
    expect(rows.length).toBeGreaterThan(30);
    expect(list(rows)).toEqual([]);
  });
});
