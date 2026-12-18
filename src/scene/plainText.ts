const PUNCT_OR_SYMBOL = /[\p{P}\p{S}]/u;
const KAOMOJI_STAR = '\u0000';

function isKaomojiSide(ch: string | undefined): boolean {
  return ch !== undefined && ch !== '*' && PUNCT_OR_SYMBOL.test(ch);
}

/**
 * 颜文字里的星号，比如 (*^▽^*)、(ˊᗜˋ*)：星号两边都是符号，不是“*重点*”这种强调。
 * 把这种星号换成 replacement（聊天窗口换成 \*，让 Markdown 不当成斜体；头顶气泡先占位再还原）。
 * 代码块和行内代码里的不动。
 */
export function protectKaomojiAsterisks(text: string, replacement = '\\*'): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      const chars = Array.from(part);
      return chars
        .map((ch, i) => (ch === '*' && isKaomojiSide(chars[i - 1]) && isKaomojiSide(chars[i + 1]) ? replacement : ch))
        .join('');
    })
    .join('');
}

/** 聊天回复是 Markdown，头顶气泡只要文字：去掉粗体、行内代码、标题、列表符号，链接只留文字。颜文字里的星号保留。 */
export function plainBubbleText(raw: string): string {
  return protectKaomojiAsterisks(raw, KAOMOJI_STAR)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\w)/g, '$1$2')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\u0000/g, '*');
}
