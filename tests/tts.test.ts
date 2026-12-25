import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TTS_STORAGE_KEY,
  followTtsSetting,
  isTtsEnabled,
  isTtsSpeaking,
  lacksChineseVoice,
  pickChineseVoice,
  sanitizeSpeechText,
  setTtsEnabled,
  speakWithLipSync,
  splitSpeech,
  stopSpeechSynthesis,
} from '../src/scene/tts';

class FakeUtterance {
  text: string;
  lang = '';
  rate = 1;
  pitch = 1;
  voice: unknown = null;
  onboundary: (() => void) | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event?: { error: string }) => void) | null = null;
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

/** 按 Chromium / WebView2 的脾气做的假语音引擎。 */
class FakeEngine {
  voices: Array<{ name: string; lang: string; localService?: boolean }> = [
    { name: 'Microsoft Huihui', lang: 'zh-CN', localService: true },
  ];
  paused = false;
  queue: FakeUtterance[] = [];
  heard: string[] = [];
  /** 开口后多久念完；Infinity 表示 onend 永远不来 */
  msPerChar = 200;
  /** 引擎根本不出声 */
  mute = false;
  canceledAt = Number.NEGATIVE_INFINITY;
  private listeners = new Set<() => void>();
  get speaking() {
    return this.queue.length > 0;
  }
  get pending() {
    return this.queue.length > 1;
  }
  getVoices = () => this.voices;
  addEventListener = (_: string, fn: () => void) => void this.listeners.add(fn);
  removeEventListener = (_: string, fn: () => void) => void this.listeners.delete(fn);
  get listenerCount() {
    return this.listeners.size;
  }
  loadVoices(voices: FakeEngine['voices']) {
    this.voices = voices;
    for (const fn of [...this.listeners]) fn();
  }
  resume = vi.fn(() => {
    this.paused = false;
  });
  cancel = vi.fn(() => {
    if (this.speaking) this.canceledAt = Date.now();
    const dropped = this.queue.splice(0);
    setTimeout(() => dropped.forEach((u) => u.onerror?.({ error: 'canceled' })), 0);
  });
  speak = vi.fn((u: FakeUtterance) => {
    this.queue.push(u);
    // 刚取消完马上念，会被上一次取消带走
    if (Date.now() - this.canceledAt < 50) {
      setTimeout(() => {
        this.queue = this.queue.filter((x) => x !== u);
        u.onerror?.({ error: 'canceled' });
      }, 0);
      return;
    }
    if (this.mute || this.paused) return;
    setTimeout(() => {
      if (!this.queue.includes(u)) return;
      this.heard.push(u.text);
      u.onstart?.();
      if (!Number.isFinite(this.msPerChar)) return;
      setTimeout(() => {
        if (!this.queue.includes(u)) return;
        this.queue = this.queue.filter((x) => x !== u);
        u.onend?.();
      }, u.text.length * this.msPerChar);
    }, 30);
  });
}

describe('朗读在真实语音引擎的各种毛病下也收得住', () => {
  const storage = new Map<string, string>();
  let engine: FakeEngine;
  let weights: Array<number | undefined>;
  const say = (text: string) => speakWithLipSync(text, (w) => weights.push(w));
  const mouthMoving = () => {
    const from = weights.length;
    vi.advanceTimersByTime(200);
    return weights.slice(from).some((w) => typeof w === 'number' && w > 0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    storage.clear();
    storage.set(TTS_STORAGE_KEY, 'true');
    weights = [];
    engine = new FakeEngine();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: engine });
  });

  afterEach(() => {
    stopSpeechSynthesis();
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (window as unknown as Record<string, unknown>).speechSynthesis;
  });

  it('挑普通话：不被“Natural”粤语、台湾和方言语音抢走，本机语音优先', () => {
    const v = (name: string, lang: string, localService = true) => ({ name, lang, localService });
    const canto = v('Microsoft HiuGaai Online (Natural) - Chinese (Cantonese Traditional)', 'zh-HK', false);
    const taiwan = v('Microsoft Hanhan - Chinese (Taiwan)', 'zh-TW');
    const dialect = v('Microsoft Xiaobei Online (Natural)', 'zh-CN-liaoning', false);
    const huihui = v('Microsoft Huihui - Chinese (PRC)', 'zh-CN');
    const online = v('Microsoft Xiaoxiao Online (Natural)', 'zh-CN', false);
    const english = v('Microsoft David', 'en-US');
    expect(pickChineseVoice([canto, taiwan, dialect, online, huihui, english])).toBe(huihui);
    expect(pickChineseVoice([canto, taiwan, dialect, online])).toBe(online);
    expect(pickChineseVoice([canto, taiwan, english])).toBe(taiwan);
    expect(pickChineseVoice([english, canto])).toBe(canto);
    expect(pickChineseVoice([english])).toBeNull();
    expect(pickChineseVoice([v('x', 'zh_CN'), taiwan])).toMatchObject({ lang: 'zh_CN' });
  });

  it('第一次语音列表是空的：等加载好再念，用上中文语音；一直不来也照样念', () => {
    const huihui = engine.voices[0];
    engine.voices = [];
    say('早上好');
    expect(engine.speak).not.toHaveBeenCalled();
    expect(isTtsSpeaking()).toBe(true);
    vi.advanceTimersByTime(300);
    engine.loadVoices([{ name: 'Microsoft David', lang: 'en-US' }, huihui]);
    expect(engine.speak).toHaveBeenCalledTimes(1);
    expect((engine.speak.mock.calls[0][0] as FakeUtterance).voice).toBe(huihui);
    expect(engine.listenerCount).toBe(0);
    vi.advanceTimersByTime(3_000);
    expect(isTtsSpeaking()).toBe(false);
    expect(engine.speak).toHaveBeenCalledTimes(1);

    engine.voices = [];
    say('再来一句');
    vi.advanceTimersByTime(1_300);
    expect(engine.speak).toHaveBeenCalledTimes(2);
    expect(engine.listenerCount).toBe(0);
  });

  it('等语音列表时被打断，列表来了也不会再突然出声', () => {
    engine.voices = [];
    say('早上好')();
    engine.loadVoices([{ name: 'Microsoft Huihui', lang: 'zh-CN' }]);
    vi.advanceTimersByTime(3_000);
    expect(engine.speak).not.toHaveBeenCalled();
    expect(weights.at(-1)).toBeUndefined();
  });

  it('没装中文语音：不用英文语音硬念，嘴型交还给气泡', () => {
    expect(lacksChineseVoice()).toBe(false);
    engine.voices = [{ name: 'Microsoft David', lang: 'en-US' }];
    expect(lacksChineseVoice()).toBe(true);
    say('你好');
    expect(engine.speak).not.toHaveBeenCalled();
    expect(isTtsSpeaking()).toBe(false);
    expect(weights.at(-1)).toBeUndefined();
    engine.voices = [];
    expect(lacksChineseVoice()).toBe(false);
  });

  it('上一句没念完就换下一句：下一句不会被上一次取消带走', () => {
    say('第一句话比较长一点');
    vi.advanceTimersByTime(300);
    say('第二句');
    vi.advanceTimersByTime(2_000);
    expect(engine.heard).toEqual(['第一句话比较长一点', '第二句']);
    expect(isTtsSpeaking()).toBe(false);
    expect(weights.at(-1)).toBeUndefined();
  });

  it('长回复按句子分段念，全部念完才算结束', () => {
    const text = '今天我们来聊聊窗台上的猫。它每天早上都会准时出现，晒一会儿太阳，然后伸个懒腰。'.repeat(4);
    expect(Array.from(text).length).toBeGreaterThan(150);
    const parts = splitSpeech(sanitizeSpeechText(text));
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) expect(Array.from(part).length).toBeLessThanOrEqual(48);
    say(text);
    vi.advanceTimersByTime(25_000);
    expect(isTtsSpeaking()).toBe(true);
    vi.advanceTimersByTime(20_000);
    expect(engine.heard).toEqual(parts);
    expect(isTtsSpeaking()).toBe(false);
    // 超长时停在一句话的结尾
    expect(sanitizeSpeechText(text)).toMatch(/。$/);
    // 只有标点和颜文字的不念
    expect(splitSpeech('……！？')).toEqual([]);
    expect(splitSpeech('一'.repeat(100)).map((p) => p.length)).toEqual([48, 48, 4]);
  });

  it('onend 永远不来：到点自己收，嘴不会一直动', () => {
    engine.msPerChar = Infinity;
    say('今天也要加油');
    vi.advanceTimersByTime(1_000);
    expect(mouthMoving()).toBe(true);
    vi.advanceTimersByTime(8_000);
    expect(isTtsSpeaking()).toBe(false);
    expect(weights.at(-1)).toBeUndefined();
    expect(engine.cancel).toHaveBeenCalled();
    expect(mouthMoving()).toBe(false);
  });

  it('引擎一直不出声：嘴不动，几秒后放弃', () => {
    engine.mute = true;
    engine.speak.mockImplementation((u: FakeUtterance) => {
      engine.queue.push(u, u);
    });
    say('有人吗');
    expect(mouthMoving()).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(isTtsSpeaking()).toBe(false);
  });

  it('引擎停在暂停状态时先恢复再念', () => {
    engine.paused = true;
    say('醒醒');
    vi.advanceTimersByTime(2_000);
    expect(engine.resume).toHaveBeenCalledTimes(1);
    expect(engine.heard).toEqual(['醒醒']);
  });

  it('在聊天窗口关掉朗读：桌宠窗口正在念的话马上停', () => {
    const ac = new AbortController();
    followTtsSetting(ac.signal);
    engine.msPerChar = 1_000;
    say('这句话很长很长很长');
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new StorageEvent('storage', { key: 'other' }));
    expect(isTtsSpeaking()).toBe(true);
    storage.set(TTS_STORAGE_KEY, 'false');
    window.dispatchEvent(new StorageEvent('storage', { key: TTS_STORAGE_KEY, newValue: 'false' }));
    expect(isTtsSpeaking()).toBe(false);
    expect(engine.speaking).toBe(false);
    expect(weights.at(-1)).toBeUndefined();
    ac.abort();
  });
});
