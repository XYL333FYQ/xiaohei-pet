import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TTS_STORAGE_KEY,
  isTtsEnabled,
  isTtsSpeaking,
  sanitizeSpeechText,
  setTtsEnabled,
  speakWithLipSync,
  stopSpeechSynthesis,
} from '../src/scene/tts';

class FakeUtterance {
  text: string;
  lang = '';
  rate = 1;
  pitch = 1;
  voice: unknown = null;
  onboundary: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}

describe('optional local TTS (tts.ts)', () => {
  const storage = new Map<string, string>();
  let spoken: FakeUtterance[] = [];
  let cancelMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    storage.clear();
    spoken = [];
    cancelMock = vi.fn();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => [{ name: 'Microsoft Xiaoxiao Online', lang: 'zh-CN' }],
        speak: vi.fn((u: FakeUtterance) => {
          spoken.push(u);
        }),
        cancel: cancelMock,
      },
    });
  });

  afterEach(() => {
    stopSpeechSynthesis();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).speechSynthesis;
  });

  it('reports whether a line is still being read aloud', () => {
    expect(isTtsSpeaking()).toBe(false);
    speakWithLipSync('没开朗读时不算在说', () => {});
    expect(isTtsSpeaking()).toBe(false);
    setTtsEnabled(true);
    speakWithLipSync('今天也要加油', () => {});
    expect(isTtsSpeaking()).toBe(true);
    spoken[0].onend?.();
    expect(isTtsSpeaking()).toBe(false);
    const stop = speakWithLipSync('再说一句', () => {});
    expect(isTtsSpeaking()).toBe(true);
    stop();
    expect(isTtsSpeaking()).toBe(false);
  });

  it('does not read links, web addresses or emoji aloud', () => {
    expect(sanitizeSpeechText('看这个[教程](https://example.com/a?b=1)吧 😄👍')).toBe('看这个教程吧');
    expect(sanitizeSpeechText('地址是 https://example.com/x ，记得收藏 ✨')).toBe('地址是 ，记得收藏');
    expect(sanitizeSpeechText('好耶 🎉 明天见')).toBe('好耶 明天见');
  });

  it('stays disabled by default and releases external speech weight without speaking', () => {
    expect(isTtsEnabled()).toBe(false);
    const weights: Array<number | undefined> = [];
    const stop = speakWithLipSync('你好呀', (w) => weights.push(w));
    expect(spoken).toHaveLength(0);
    expect(weights).toEqual([undefined]);
    stop();
  });

  it('sanitizes markdown symbols and drives bounded lip weights [0, 0.85] until completion or cancel', () => {
    setTtsEnabled(true);
    expect(storage.get(TTS_STORAGE_KEY)).toBe('true');
    expect(isTtsEnabled()).toBe(true);
    expect(sanitizeSpeechText('**你好** `小黑` \n > 测试')).toBe('你好 小黑 测试');

    const weights: Array<number | undefined> = [];
    const stop = speakWithLipSync('**早安**，今天也要加油！', (w) => weights.push(w));

    expect(spoken).toHaveLength(1);
    expect(spoken[0].text).toBe('早安 ，今天也要加油！');
    expect(spoken[0].lang).toBe('zh-CN');

    spoken[0].onboundary?.();
    vi.advanceTimersByTime(170);

    const activeWeights = weights.filter((w): w is number => typeof w === 'number');
    expect(activeWeights.length).toBeGreaterThanOrEqual(2);
    for (const w of activeWeights) {
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(0.85);
    }

    spoken[0].onend?.();
    expect(weights.at(-1)).toBeUndefined();

    // 开启后再次播放并通过返回的 cancel 手动取消
    const weights2: Array<number | undefined> = [];
    const stop2 = speakWithLipSync('第二段', (w) => weights2.push(w));
    vi.advanceTimersByTime(60);
    stop2();
    expect(cancelMock).toHaveBeenCalled();
    expect(weights2.at(-1)).toBeUndefined();
    stop();
  });
});
